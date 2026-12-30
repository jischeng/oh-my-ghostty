//! An ACP connection is a pair of pipes, never a terminal. Keep the process
//! scoped to a verified local pane. The JS client owns the protocol, including
//! session ids, permissions and cancellation. No terminal bytes cross here.
use crate::store;
use nex_core::proto::{ConnectionState, PaneLocation};
use nsh_core::{JsonValue, prelude::*};
use serde::Deserialize;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    env,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, SyncSender},
    thread,
};
use tokio::sync::mpsc::{Receiver, Sender, channel};

const LINE_LIMIT: usize = 2 * 1024 * 1024;
const MAX_AGENTS: usize = 8;
const STALE: &str = "The local pane or working directory changed. Open a new session.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    pane: u64,
    cwd: String,
    location: PaneLocation,
    generation: String,
    server_generation: u32,
}

impl Target {
    fn current(&self) -> bool {
        if self.location != PaneLocation::Local
            || self.generation.is_empty()
            || !Path::new(&self.cwd).is_absolute()
        {
            return false;
        }
        let mut valid = false;
        store::store_if_ready(|s| {
            valid = s.connected()
                && s.generation() == self.server_generation
                && s.raw.borrow().panes.iter().any(|p| {
                    p.id == self.pane
                        && p.exited.is_none()
                        && p.context.is_local()
                        && p.context.state == ConnectionState::Ready
                        && p.context.generation == self.generation
                        && p.cwd == self.cwd
                });
        });
        valid
    }
}

type Output = Result<String, String>;

struct Connection {
    target: Target,
    input: SyncSender<String>,
    output: Option<Receiver<Output>>,
    failure: Option<String>,
    stop: mpsc::Sender<()>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        // Independent of both pipe workers: a stalled child cannot block close.
        let _ = self.stop.send(());
    }
}

thread_local! {
    static CONNECTIONS: RefCell<HashMap<String, Connection>> = RefCell::new(HashMap::new());
    static NEXT: Cell<u64> = const { Cell::new(1) };
}

/// Local stdio transport for the built-in Agent Sessions extension.
#[module]
pub struct Acp;

#[module]
impl Acp {
    /// Returns an opaque connection key. No subprocess runs until user action.
    pub async fn open(target: JsonValue, command: String) -> Result<String, String> {
        let target: Target = serde_json::from_value(target).map_err(|_| STALE)?;
        if !target.current() {
            return Err(STALE.into());
        }
        if CONNECTIONS.with_borrow(|all| all.len() >= MAX_AGENTS) {
            return Err("Close another agent session first (limit 8).".into());
        }
        let key = NEXT.with(|n| n.replace(n.get() + 1)).to_string();
        let conn = launch(target, command)?;
        CONNECTIONS.with_borrow_mut(|all| all.insert(key.clone(), conn));
        Ok(key)
    }

    /// A bounded batch, sleeping until the first complete JSON line arrives.
    pub async fn read(key: String) -> Result<Vec<String>, String> {
        let mut rx = CONNECTIONS.with_borrow_mut(|all| {
            let conn = all.get_mut(&key).ok_or(STALE)?;
            if let Some(reason) = conn.failure.take() {
                return Err(reason);
            }
            conn.output
                .take()
                .ok_or_else(|| "Another read is pending".to_string())
        })?;
        let mut failure = None;
        let first = rx
            .recv()
            .await
            .ok_or("Agent exited. Check the ACP command and sign-in.")??;
        let mut bytes = first.len();
        let mut lines = vec![first];
        while lines.len() < 64 && bytes < 128 * 1024 {
            match rx.try_recv() {
                Ok(Ok(s)) => {
                    bytes += s.len();
                    lines.push(s);
                }
                // Report a terminal error on the next read after valid output.
                Ok(Err(reason)) => {
                    failure = Some(reason);
                    break;
                }
                Err(_) => break,
            }
        }
        CONNECTIONS.with_borrow_mut(|all| {
            let conn = all.get_mut(&key).ok_or(STALE)?;
            if !conn.target.current() {
                return Err(STALE.into());
            }
            conn.output = Some(rx);
            conn.failure = failure;
            Ok(lines)
        })
    }

    /// Queue one JSON-RPC frame. Never wait on a child's stdin on the UI thread.
    pub fn write(key: String, line: String) -> bool {
        if line.len() > LINE_LIMIT || line.contains(['\r', '\n']) {
            return false;
        }
        CONNECTIONS.with_borrow(|all| {
            all.get(&key)
                .is_some_and(|c| c.target.current() && c.input.try_send(line).is_ok())
        })
    }

    /// End the process even if one of its pipes is stalled.
    pub fn close(key: String) {
        CONNECTIONS.with_borrow_mut(|all| all.remove(&key));
    }
}

fn launch(target: Target, command: String) -> Result<Connection, String> {
    let argv = nex_core::shells::split_command_line(&command);
    if command.len() > 8192
        || command.contains(['\0', '\r', '\n'])
        || argv
            .first()
            .is_none_or(|exe| exe.is_empty() || exe.starts_with('-'))
    {
        return Err("Set a valid ACP command in Agent Sessions settings.".into());
    }
    let (input, writes) = mpsc::sync_channel::<String>(32);
    let (stop, stopped) = mpsc::channel();
    let (tx, output) = channel(16);
    let finished = stop.clone();
    let cwd = target.cwd.clone();
    thread::Builder::new()
        .name("acp".into())
        .spawn(move || {
            if stopped.try_recv().is_ok() {
                return;
            }
            let mut child = match start(&argv, &cwd) {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    return;
                }
            };
            let mut stdin = child.stdin.take().unwrap();
            let stdout = child.stdout.take().unwrap();
            let done = finished.clone();
            let reader = thread::Builder::new()
                .name("acp-read".into())
                .spawn(move || {
                    read_frames(stdout, tx);
                    let _ = done.send(());
                });
            let writer = thread::Builder::new()
                .name("acp-write".into())
                .spawn(move || {
                    while let Ok(line) = writes.recv() {
                        if writeln!(stdin, "{line}").is_err() || stdin.flush().is_err() {
                            break;
                        }
                    }
                    let _ = finished.send(());
                });
            if reader.is_ok() && writer.is_ok() {
                let _ = stopped.recv();
            }
            terminate(&mut child);
        })
        .map_err(|e| e.to_string())?;
    Ok(Connection {
        target,
        input,
        output: Some(output),
        failure: None,
        stop,
    })
}

fn read_frames(stdout: impl Read, send: Sender<Output>) {
    let mut reader = BufReader::new(stdout);
    loop {
        let mut line = String::new();
        let result = (&mut reader)
            .take((LINE_LIMIT + 1) as u64)
            .read_line(&mut line);
        match result {
            Ok(0) => break,
            Ok(n) if n > LINE_LIMIT || !line.ends_with('\n') => {
                let _ = send.blocking_send(Err("Oversized or incomplete ACP frame.".into()));
                break;
            }
            Ok(_) if line.trim().is_empty() => continue,
            Ok(_) if send.blocking_send(Ok(line)).is_err() => break,
            Ok(_) => (),
            Err(_) => {
                let _ = send.blocking_send(Err("Cannot read UTF-8 from the ACP adapter.".into()));
                break;
            }
        }
    }
}

// Finder launches have a short PATH. Never search relative directories or
// resolve the executable against the workspace the agent is about to inspect.
fn start(argv: &[String], cwd: &str) -> Result<Child, String> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    #[cfg(unix)]
    {
        if let Some(home) = env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|d| d.is_absolute())
        {
            dirs.extend([
                home.join(".local/bin"),
                home.join(".bun/bin"),
                home.join(".opencode/bin"),
            ]);
        }
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    let file = Path::new(&argv[0]);
    let exe = if file.is_absolute() {
        file.to_owned()
    } else if file.components().count() == 1 && file.file_name().is_some() {
        let path = dirs
            .iter()
            .map(|dir| dir.join(file))
            .map(|p| {
                if cfg!(windows) && p.extension().is_none() {
                    p.with_extension("exe")
                } else {
                    p
                }
            })
            .find(|p| p.is_file());
        path.ok_or(
            "Adapter not found. Install it or set its absolute path in Agent Sessions settings.",
        )?
    } else {
        return Err("Use a command name or an absolute executable path.".into());
    };
    #[cfg(windows)]
    if exe
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
    {
        return Err("Use the ACP executable directly, not a Windows shell script.".into());
    }
    let mut cmd = Command::new(exe);
    cmd.args(&argv[1..])
        .current_dir(cwd)
        .env("PATH", env::join_paths(dirs).map_err(|e| e.to_string())?)
        .env("PWD", cwd)
        .env_remove("REX_BLOCK")
        .env_remove("REX_SERVER")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
        .map_err(|e| format!("Cannot start ACP adapter: {e}"))
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        // The unreaped leader reserves this private process group id.
        // SAFETY: process_group(0) above made this child the group leader.
        let group = child.id() as i32;
        // Give the adapter time to flush its history and stop its own workers.
        unsafe {
            libc::killpg(group, libc::SIGTERM);
        }
        thread::sleep(std::time::Duration::from_millis(250));
        // SAFETY: the leader remains unreaped until child.wait() below.
        unsafe {
            libc::killpg(group, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local() -> Target {
        Target {
            pane: 1,
            generation: "test".into(),
            cwd: env::temp_dir().to_string_lossy().into_owned(),
            location: PaneLocation::Local,
            server_generation: 1,
        }
    }

    #[test]
    fn a_directory_is_never_proof_of_location() {
        let mut target = local();
        target.location = PaneLocation::Ssh {
            host: "omg-ssh-test".into(),
            session: "1".into(),
        };
        assert!(!target.current());
        target.location = PaneLocation::Unknown;
        assert!(!target.current());
        target.location = PaneLocation::Local;
        target.generation.clear();
        assert!(!target.current());
    }

    #[test]
    fn a_workspace_cannot_supply_a_relative_executable() {
        assert!(
            start(&["./agent".into()], ".")
                .unwrap_err()
                .contains("absolute")
        );
        assert!(
            start(&["../agent".into()], ".")
                .unwrap_err()
                .contains("absolute")
        );
        for bad in ["", "-arg", "a\nb", "a\0b"] {
            assert!(launch(local(), bad.to_owned()).is_err());
        }
    }

    #[test]
    fn individual_lines_are_bounded_and_never_lossy() {
        let (tx, mut rx) = channel(4);
        read_frames("\n{\"msg\":\"你好\"}\n{}\ntruncated".as_bytes(), tx);
        assert_eq!(rx.try_recv().unwrap().unwrap(), "{\"msg\":\"你好\"}\n");
        assert_eq!(rx.try_recv().unwrap().unwrap(), "{}\n");
        assert!(rx.try_recv().unwrap().is_err());
        let (tx, mut rx) = channel(4);
        read_frames(&b"\xff\n"[..], tx);
        assert!(rx.try_recv().unwrap().is_err());
        let (tx, mut rx) = channel(4);
        read_frames(std::io::repeat(b'a').take(LINE_LIMIT as u64 + 1), tx);
        assert!(rx.try_recv().unwrap().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn ansi_and_shell_metacharacters_stay_in_the_pipe() {
        let mut conn = launch(local(), "/bin/cat".into()).unwrap();
        let mut rx = conn.output.take().unwrap();
        let line = r#"{"prompt":"$(echo HI) | cat >file ; \u001b[31m 终端"}"#;
        conn.input.send(line.into()).unwrap();
        let (tx, done) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(rx.blocking_recv().unwrap().unwrap());
            let _ = tx.send(if rx.blocking_recv().is_none() {
                "closed".into()
            } else {
                "open".into()
            });
        });
        let limit = std::time::Duration::from_secs(5);
        assert_eq!(done.recv_timeout(limit).unwrap(), format!("{line}\n"));
        drop(conn);
        assert_eq!(done.recv_timeout(limit).unwrap(), "closed");
    }
}
