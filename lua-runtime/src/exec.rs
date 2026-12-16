use std::collections::HashMap;
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;

pub const DEFAULT_EXEC_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 1024 * 1024; // 1 MiB
pub const HARD_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const SIGTERM_GRACE_PERIOD: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub cwd: Option<String>,
    pub env: HashMap<String, String>,
    pub stdin: Option<String>,
    pub timeout: Duration,
    pub max_output_bytes: usize,
    pub detach: bool,
}

impl Default for ExecOptions {
    fn default() -> Self {
        Self {
            cwd: None,
            env: HashMap::new(),
            stdin: None,
            timeout: DEFAULT_EXEC_TIMEOUT,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            detach: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExecOutput {
    pub ok: bool,
    pub code: i32,
    pub signal: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub timed_out: bool,
}

pub struct SpawnedProcess {
    pub pid: u32,
    pub pgid: i32,
    pub detach: bool,
    child: Child,
    max_output_bytes: usize,
    timeout: Duration,
}

impl SpawnedProcess {
    pub fn spawn(argv: &[String], opts: ExecOptions) -> Result<Self, String> {
        if argv.is_empty() || argv[0].is_empty() {
            return Err("omg.exec requires a non-empty argv array".to_owned());
        }

        let max_output_bytes = opts.max_output_bytes.min(HARD_MAX_OUTPUT_BYTES);

        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]);
        if let Some(cwd) = &opts.cwd {
            cmd.current_dir(cwd);
        }
        if !opts.env.is_empty() {
            cmd.envs(&opts.env);
        }
        if opts.stdin.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        // Put child in its own process group so SIGTERM/SIGKILL hits all descendants.
        // SAFETY: `setpgid(0, 0)` is async-signal-safe and runs in the child before exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn `{}`: {e}", argv[0]))?;

        let pid = child
            .id()
            .ok_or_else(|| "spawned child has no PID".to_owned())?;
        let pgid = pid as i32;

        if let Some(stdin_data) = opts.stdin {
            if let Some(mut stdin) = child.stdin.take() {
                tokio::task::spawn_local(async move {
                    let _ = stdin.write_all(stdin_data.as_bytes()).await;
                    let _ = stdin.shutdown().await;
                });
            }
        }

        Ok(Self {
            pid,
            pgid,
            detach: opts.detach,
            child,
            max_output_bytes,
            timeout: opts.timeout,
        })
    }

    pub async fn wait_with_cancel(
        mut self,
        cancel_rx: Option<oneshot::Receiver<()>>,
    ) -> Result<ExecOutput, String> {
        let stdout_pipe = self.child.stdout.take();
        let stderr_pipe = self.child.stderr.take();
        let cap = self.max_output_bytes;

        let stdout_task = tokio::task::spawn_local(async move {
            match stdout_pipe {
                Some(pipe) => read_bounded(pipe, cap).await,
                None => (Vec::new(), false),
            }
        });
        let stderr_task = tokio::task::spawn_local(async move {
            match stderr_pipe {
                Some(pipe) => read_bounded(pipe, cap).await,
                None => (Vec::new(), false),
            }
        });

        let mut timed_out = false;
        let mut cancelled = false;

        let status = match cancel_rx {
            Some(cancel_rx) => {
                tokio::select! {
                    res = self.child.wait() => res.map_err(|e| format!("wait failed: {e}"))?,
                    _ = tokio::time::sleep(self.timeout) => {
                        timed_out = true;
                        if !self.detach {
                            kill_process_group_graceful(self.pgid, &mut self.child, SIGTERM_GRACE_PERIOD).await
                        } else {
                            let _ = self.child.start_kill();
                            self.child.wait().await.map_err(|e| format!("wait failed: {e}"))?
                        }
                    }
                    _ = cancel_rx => {
                        cancelled = true;
                        if !self.detach {
                            kill_process_group_graceful(self.pgid, &mut self.child, SIGTERM_GRACE_PERIOD).await
                        } else {
                            return Err("cancelled".to_owned());
                        }
                    }
                }
            }
            None => {
                tokio::select! {
                    res = self.child.wait() => res.map_err(|e| format!("wait failed: {e}"))?,
                    _ = tokio::time::sleep(self.timeout) => {
                        timed_out = true;
                        if !self.detach {
                            kill_process_group_graceful(self.pgid, &mut self.child, SIGTERM_GRACE_PERIOD).await
                        } else {
                            let _ = self.child.start_kill();
                            self.child.wait().await.map_err(|e| format!("wait failed: {e}"))?
                        }
                    }
                }
            }
        };

        if cancelled {
            stdout_task.abort();
            stderr_task.abort();
            return Err("cancelled".to_owned());
        }

        let (stdout_bytes, out_trunc) = stdout_task.await.unwrap_or_default();
        let (stderr_bytes, err_trunc) = stderr_task.await.unwrap_or_default();

        let code = status.code().unwrap_or(-1);
        let signal = status.signal();
        let ok = !timed_out && status.success();

        Ok(ExecOutput {
            ok,
            code,
            signal,
            stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
            truncated: out_trunc || err_trunc,
            timed_out,
        })
    }

    pub fn kill_group_now(&self) {
        send_signal_to_group(self.pgid, libc::SIGTERM);
    }
}

pub fn send_signal_to_group(pgid: i32, sig: i32) {
    if pgid > 1 {
        // SAFETY: sending a signal to a dedicated child process group created with setpgid(0, 0).
        unsafe {
            libc::kill(-pgid, sig);
        }
    }
}

pub fn spawn_kill_group_graceful(pgid: i32) {
    if pgid <= 1 {
        return;
    }
    send_signal_to_group(pgid, libc::SIGTERM);
    tokio::task::spawn_local(async move {
        tokio::time::sleep(SIGTERM_GRACE_PERIOD).await;
        // If any process in the group is still alive, escalate to SIGKILL.
        // SAFETY: `kill(-pgid, 0)` checks group liveness.
        let alive = unsafe { libc::kill(-pgid, 0) == 0 };
        if alive {
            send_signal_to_group(pgid, libc::SIGKILL);
        }
    });
}

async fn kill_process_group_graceful(
    pgid: i32,
    child: &mut Child,
    grace: Duration,
) -> std::process::ExitStatus {
    send_signal_to_group(pgid, libc::SIGTERM);
    match tokio::time::timeout(grace, child.wait()).await {
        Ok(Ok(status)) => {
            // Ensure no straggler grandchildren remain in the group.
            send_signal_to_group(pgid, libc::SIGKILL);
            status
        }
        _ => {
            send_signal_to_group(pgid, libc::SIGKILL);
            child
                .wait()
                .await
                .unwrap_or_else(|_| std::process::ExitStatus::from_raw(libc::SIGKILL))
        }
    }
}

async fn read_bounded<R: AsyncRead + Unpin>(mut reader: R, max_bytes: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];

    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let remaining = max_bytes - out.len();
                    let take = remaining.min(n);
                    out.extend_from_slice(&buf[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }

    (out, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exec_captures_output_and_truncates() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let proc = SpawnedProcess::spawn(
                    &[
                        "/bin/sh".to_owned(),
                        "-c".to_owned(),
                        "printf 'hello world 1234567890'".to_owned(),
                    ],
                    ExecOptions {
                        max_output_bytes: 5,
                        ..Default::default()
                    },
                )
                .unwrap();
                let res = proc.wait_with_cancel(None).await.unwrap();
                assert!(res.ok);
                assert_eq!(res.stdout, "hello");
                assert!(res.truncated);
            })
            .await;
    }

    #[tokio::test]
    async fn exec_timeout_kills_process_group_including_grandchildren() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let marker = std::env::temp_dir()
                    .join(format!("omg-lua-pgid-test-{}.pid", std::process::id()));
                let _ = std::fs::remove_file(&marker);

                // Spawn a shell that spawns a background sleep grandchild and records its PID.
                let script = format!("sleep 60 & echo $! > {}; wait", marker.display());
                let proc = SpawnedProcess::spawn(
                    &["/bin/sh".to_owned(), "-c".to_owned(), script],
                    ExecOptions {
                        timeout: Duration::from_millis(250),
                        ..Default::default()
                    },
                )
                .unwrap();

                let res = proc.wait_with_cancel(None).await.unwrap();
                assert!(res.timed_out);
                assert!(!res.ok);

                // Give OS a tiny moment to reap grandchild
                tokio::time::sleep(Duration::from_millis(50)).await;
                if let Ok(pid_str) = std::fs::read_to_string(&marker) {
                    if let Ok(grandchild_pid) = pid_str.trim().parse::<i32>() {
                        let alive = unsafe { libc::kill(grandchild_pid, 0) == 0 };
                        assert!(
                            !alive,
                            "grandchild pid {grandchild_pid} should have been killed with process group"
                        );
                    }
                }
                let _ = std::fs::remove_file(&marker);
            })
            .await;
    }
}
