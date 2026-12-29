//! OMG's private inline viewer handoff. The server picks the destination,
//! runtime, PTY UUID and socket. Only the viewer updates the active record.
//! OSC 7/3008, the terminal title and all other PTY bytes are untrusted.
use crate::proto::{ConnectionState, PaneLocation};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use tempfile::TempDir;

#[derive(Clone, Debug, Default)]
pub struct Config {
    /// Server configuration only. Neither path may come from a client request.
    pub bundle: Option<PathBuf>,
    pub ssh_config: Option<PathBuf>,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            bundle: env::var_os("OMG_RUNTIME_DIR").map(PathBuf::from),
            ssh_config: env::var_os("OMG_SSH_CONFIG").map(PathBuf::from),
        }
    }

    fn runtime(&self) -> io::Result<PathBuf> {
        let root = if let Some(dir) = &self.bundle {
            dir.clone()
        } else {
            env::current_exe()?
                .parent()
                .and_then(Path::parent)
                .ok_or_else(|| io::Error::other("missing server bundle directory"))?
                .join("Resources/session-runtime")
        };
        if !root.is_absolute() || !root.join("omgd").is_file() {
            return Err(io::Error::other(
                "Build omgd or set OMG_RUNTIME_DIR to an absolute session-runtime bundle path",
            ));
        }
        fs::canonicalize(root)
    }
}

pub(crate) fn destination(text: &str) -> bool {
    let mut parts = text.split('@');
    let name = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    text.len() <= 255
        && name(parts.next().unwrap_or_default())
        && parts.next().is_none_or(name)
        && parts.next().is_none()
}

pub(crate) fn valid_cwd(path: &str) -> bool {
    path.starts_with('/') && path.len() <= 4096 && !path.contains('\0')
}

fn write_private(path: &Path, object: Value) -> io::Result<()> {
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(&serde_json::to_vec(&object)?)
}

fn read_private(path: &Path) -> io::Result<Value> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.mode() & 0o077 != 0
        || meta.len() > 65536
    {
        return Err(io::Error::other("invalid private OMG record"));
    }
    let mut data = Vec::new();
    file.take(65537).read_to_end(&mut data)?;
    if data.len() > 65536 {
        return Err(io::Error::other("oversized OMG record"));
    }
    Ok(serde_json::from_slice(&data)?)
}

/// This is private to the server, never part of the serialized pane model.
pub(crate) struct Viewer {
    dir: TempDir,
    token: String,
    host: String,
    session: String,
    pub(crate) restored_ready: Option<Arc<AtomicBool>>,
    cwd: Option<String>,
    helper: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct View {
    pub state: ConnectionState,
    pub attachment: Option<u64>,
    pub cwd: String,
    pub password_input: Option<bool>,
}

impl Viewer {
    pub fn new(
        config: &Config,
        host: String,
        cwd: Option<String>,
        local: &Path,
    ) -> io::Result<Self> {
        Self::prepare(config, host, cwd, local, None)
    }

    /// A missing old PTY must never turn into a fresh shell.
    pub(crate) fn attach(
        config: &Config,
        host: String,
        session: String,
        local: &Path,
    ) -> io::Result<Self> {
        Self::prepare(config, host, None, local, Some(session))
    }

    fn prepare(
        config: &Config,
        host: String,
        cwd: Option<String>,
        local: &Path,
        existing: Option<String>,
    ) -> io::Result<Self> {
        let attach_only = existing.is_some();
        if !destination(&host) || cwd.as_deref().is_some_and(|p| !valid_cwd(p)) {
            return Err(io::Error::other("invalid OMG SSH target"));
        }
        let bundle = config.runtime()?;
        let version = fs::read_to_string(bundle.join("revision"))?;
        let revision = version.trim();
        if revision.is_empty()
            || revision.len() > 128
            || !revision.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(io::Error::other("invalid OMG runtime revision"));
        }
        let batch = if attach_only { "BatchMode=yes" } else { "BatchMode=no" };
        let mut args = vec!["-T".to_owned(), "-o".to_owned(), batch.to_owned()];
        if let Some(path) = &config.ssh_config {
            if !path.is_absolute() || !path.is_file() {
                return Err(io::Error::other(
                    "OMG_SSH_CONFIG must be an absolute file path",
                ));
            }
            args.extend([
                "-F".to_owned(),
                path.to_str()
                    .ok_or_else(|| io::Error::other("invalid SSH config path"))?
                    .to_owned(),
            ]);
        }
        args.push(host.clone());
        // Short enough for macOS Unix sockets. Never use the legacy GUI's
        // headless auto-install hierarchy.
        let dir = tempfile::Builder::new()
            .prefix("omg-nex-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        write_private(
            &dir.path().join("connection.json"),
            json!({
                "transport": "ssh", "executable": "/usr/bin/ssh", "arguments": args,
                "cwd": local, "bundle": bundle, "policy": {}, "revision": revision,
                "auto_install": false, "tty_authentication": true
            }),
        )?;
        let viewer = Self {
            dir,
            token: crate::server::random_token(),
            host,
            session: existing.unwrap_or_else(crate::server::random_uuid),
            restored_ready: attach_only.then(|| Arc::new(AtomicBool::new(false))),
            cwd,
            helper: bundle.join("omgd"),
        };
        write_private(
            &viewer.record(),
            json!({
                "connectionID": viewer.connection_id(), "phase": "connecting",
            }),
        )?;
        Ok(viewer)
    }

    pub fn location(&self) -> PaneLocation {
        PaneLocation::Ssh {
            host: self.host.clone(),
            session: self.session.clone(),
        }
    }

    fn connection_id(&self) -> String {
        format!("omg-ssh-inline-{}", self.session.replace('-', ""))
    }

    fn record(&self) -> PathBuf {
        self.dir.path().join("active.json")
    }

    fn socket(&self) -> PathBuf {
        self.dir.path().join("relay.sock")
    }

    pub fn command(&self) -> io::Result<Vec<String>> {
        let helper = self
            .helper
            .to_str()
            .ok_or_else(|| io::Error::other("invalid omgd path"))?;
        let mut command = vec![helper.to_owned()];
        if let Some(cwd) = &self.cwd {
            command.extend(["handoff-cwd".into(), "/usr/bin/ssh".into(), cwd.clone()]);
        } else {
            command.extend(["handoff".into(), "/usr/bin/ssh".into()]);
        }
        command.push(self.host.clone());
        Ok(command)
    }

    pub fn environment(&self) -> [(&'static str, &str); 2] {
        [
            (
                "OMG_SSH_HANDOFF_DIRECTORY",
                self.dir.path().to_str().expect("ASCII temp path"),
            ),
            ("OMG_SSH_HANDOFF_TOKEN", &self.token),
        ]
    }

    pub fn accept(
        &self,
        pid: u32,
        local: &Path,
        mut stopped: impl FnMut() -> bool,
    ) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let dir = self.dir.path();
        let (request, nonce) = loop {
            if stopped() || Instant::now() >= deadline {
                return Err(io::Error::other("omgd did not complete the handoff"));
            }
            // The helper writes the request in place. A short read may be partial.
            let mut found = None;
            for entry in fs::read_dir(dir)? {
                let path = entry?.path();
                let nonce = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                if path.extension().and_then(|s| s.to_str()) == Some("json")
                    && nonce.len() == 32
                    && nonce.bytes().all(|b| b.is_ascii_hexdigit())
                    && let Ok(value) = read_private(&path)
                {
                    found = Some((value, nonce.to_string()));
                    break;
                }
            }
            if let Some(pair) = found {
                break pair;
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        if request["pid"] != pid
            || request["token"] != self.token
            || request["ssh"] != "/usr/bin/ssh"
            || request["args"] != json!([self.host])
            || request["viewer"] != "inline/1"
            || request["remote_cwd"] != json!(self.cwd)
        {
            return Err(io::Error::other("omgd handoff identity mismatch"));
        }
        let pending = dir.join("approval.tmp");
        write_private(
            &pending,
            json!({
                "helper": self.helper, "configuration": dir.join("connection.json"),
                "socket": self.socket(),
                "open": {"id": self.session, "policy": {}, "create": self.restored_ready.is_none(), "inline_viewer": true, "cwd": self.cwd},
                "context": {"connection_id": self.connection_id(), "target": self.host, "local_cwd": local,
                            "active_record": self.record()}
            }),
        )?;
        fs::rename(pending, dir.join(format!("{nonce}.accepted")))
    }

    pub fn poll(&self, stamp: &mut Option<(u64, i64, i64)>) -> Option<View> {
        let next = fs::symlink_metadata(self.record())
            .ok()
            .map(|m| (m.ino(), m.ctime(), m.ctime_nsec()));
        if next.is_some() && *stamp == next {
            return None;
        }
        *stamp = next;
        let view = self.view();
        if let Some(ready) = &self.restored_ready {
            ready.store(view.state == ConnectionState::Ready, Ordering::Release);
        }
        Some(view)
    }

    pub fn view(&self) -> View {
        let record = read_private(&self.record()).unwrap_or(Value::Null);
        let attachment = record["attachmentGeneration"].as_u64();
        let state = if record["connectionID"] != self.connection_id() {
            ConnectionState::Disconnected
        } else {
            match record["phase"].as_str() {
                Some("ready") if attachment.is_some() => ConnectionState::Ready,
                Some("connecting") => ConnectionState::Connecting,
                Some("reconnecting") => ConnectionState::Reconnecting,
                Some("attention") => ConnectionState::Attention,
                Some("session_gone") => ConnectionState::SessionGone,
                _ => ConnectionState::Unknown,
            }
        };
        let cwd = record["workingDirectory"]
            .as_str()
            .filter(|s| state == ConnectionState::Ready && valid_cwd(s))
            .unwrap_or_default()
            .to_owned();
        // The local viewer is in raw mode. Only omgd can report echo at
        // the remote PTY. Never infer this flag from terminal output.
        let password_input = record["passwordInput"]
            .as_bool()
            .filter(|_| state == ConnectionState::Ready);
        View { state, attachment, cwd, password_input }
    }

    pub fn retry(&self, interactive: bool) -> Command {
        let mut cmd = Command::new(&self.helper);
        cmd.arg("retry-local").arg(self.socket());
        if interactive {
            cmd.arg("--interactive");
        }
        cmd
    }

    pub fn exec(&self, cwd: &str, argv: &[String], limit: usize) -> Command {
        // The omgd exec/1 protocol takes one POSIX shell string. Everything
        // supplied by the caller (including cwd) is quoted as a literal word.
        let mut cmd = Command::new(&self.helper);
        cmd.arg("exec-local")
            .arg(self.socket())
            .arg(limit.to_string())
            .arg(shell_command(cwd, argv));
        cmd
    }
}

fn shell_command(cwd: &str, argv: &[String]) -> String {
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let words: Vec<_> = argv.iter().map(|s| quote(s)).collect();
    format!("CDPATH=; cd {} && exec {}", quote(cwd), words.join(" "))
}

/// Compatibility entry point for an interactive standalone nexd omg-ssh.
pub fn run(args: &[String]) -> io::Result<i32> {
    let [host] = args else {
        return Err(io::Error::other("usage: nexd omg-ssh [user@]host"));
    };
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(io::Error::other("expected an interactive pane"));
    }
    let local = env::current_dir()?;
    let viewer = Viewer::new(&Config::from_env(), host.clone(), None, &local)?;
    let argv = viewer.command()?;
    let mut child = Command::new(&argv[0])
        .args(&argv[1..])
        .envs(viewer.environment())
        .spawn()?;
    if let Err(e) = viewer.accept(child.id(), &local, || {
        child.try_wait().is_ok_and(|s| s.is_some())
    }) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    Ok(child.wait()?.code().unwrap_or(255))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_one_destination() {
        for host in ["cloud", "alice@build-01.internal", "127.0.0.1"] {
            assert!(destination(host));
        }
        for arg in [
            "",
            "-o",
            "-V",
            "alice@-V",
            "@host",
            "x@",
            "a@b@c",
            "a b",
            "host;id",
            "a\nb",
            "ssh://host",
        ] {
            assert!(!destination(arg), "{arg:?}");
        }
    }

    fn fixture() -> (TempDir, Viewer) {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("omgd"), []).unwrap();
        fs::write(root.path().join("revision"), "123abc").unwrap();
        let cfg = Config {
            bundle: Some(root.path().into()),
            ssh_config: None,
        };
        let viewer = Viewer::new(&cfg, "alias".into(), Some("/work".into()), root.path()).unwrap();
        (root, viewer)
    }

    #[test]
    fn control_record_is_private_and_bound_to_this_viewer() {
        let (_bundle, v) = fixture();
        assert_eq!(v.view().state, ConnectionState::Connecting);
        let path = v.record();
        let put = |id: &str, phase: &str, cwd: &str, generation: Value| {
            fs::write(
                &path,
                json!({
                    "connectionID": id, "phase": phase, "workingDirectory": cwd,
                    "attachmentGeneration": generation
                })
                .to_string(),
            )
            .unwrap();
        };
        let id = v.connection_id();
        put(&id, "ready", "/work", json!(u64::MAX));
        assert_eq!(
            v.view(),
            View {
                state: ConnectionState::Ready,
                attachment: Some(u64::MAX),
                cwd: "/work".into(),
                password_input: None,
            }
        );
        for password in [json!(false), json!(true), json!("false"), Value::Null] {
            let mut record = read_private(&path).unwrap();
            record["passwordInput"] = password.clone();
            fs::write(&path, record.to_string()).unwrap();
            assert_eq!(v.view().password_input, password.as_bool());
        }
        for phase in [
            "connecting",
            "reconnecting",
            "attention",
            "session_gone",
            "offline",
        ] {
            put(&id, phase, "/work", json!(1));
            assert_ne!(v.view().state, ConnectionState::Ready);
            assert_eq!(v.view().cwd, "");
        }
        for bad in ["", "relative", "/bad\0name", &"/".repeat(4097)] {
            put(&id, "ready", bad, json!(1));
            assert_eq!(v.view().cwd, "");
        }
        put("other", "ready", "/work", json!(1));
        assert_eq!(v.view().state, ConnectionState::Disconnected);
        put(&id, "ready", "/work", Value::Null);
        assert_ne!(v.view().state, ConnectionState::Ready);
        put(&id, "ready", "/work", json!(1));
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(v.view().state, ConnectionState::Disconnected);
        fs::remove_file(&path).unwrap();
        assert_eq!(v.view().state, ConnectionState::Disconnected);
        std::os::unix::fs::symlink(v.dir.path().join("connection.json"), path).unwrap();
        assert!(read_private(&v.record()).is_err());
    }

    #[test]
    fn handoff_never_approves_different_argv_pid_or_directory() {
        let (root, v) = fixture();
        let nonce = "0123456789abcdef0123456789abcdef";
        let request = v.dir.path().join(format!("{nonce}.json"));
        let approval = v.dir.path().join(format!("{nonce}.accepted"));
        let value = json!({
            "token": v.token, "pid": 23, "viewer": "inline/1", "ssh": "/usr/bin/ssh",
            "args": ["alias"], "remote_cwd": "/work",
        });
        for (key, bad) in [
            ("token", json!("other")),
            ("pid", json!(25)),
            ("viewer", json!("other")),
            ("ssh", json!("/bin/sh")),
            ("args", json!(["-o", "other"])),
            ("remote_cwd", json!("/tmp")),
        ] {
            let mut modified = value.clone();
            modified[key] = bad;
            write_private(&request, modified).unwrap();
            assert!(v.accept(23, root.path(), || false).is_err());
            assert!(!approval.exists());
            fs::remove_file(&request).unwrap();
        }
        write_private(&request, value).unwrap();
        v.accept(23, root.path(), || false).unwrap();
        let approved = read_private(&approval).unwrap();
        assert_eq!(approved["open"]["cwd"], "/work");
        assert_eq!(approved["context"]["target"], "alias");
        let cfg = read_private(&v.dir.path().join("connection.json")).unwrap();
        assert_eq!(cfg["auto_install"], false);
        assert_eq!(
            cfg["arguments"],
            json!(["-T", "-o", "BatchMode=no", "alias"])
        );
        let public = serde_json::to_string(&v.location()).unwrap();
        assert!(!public.contains(&v.token));
        assert!(!public.contains("relay.sock"));
        assert!(!public.contains(root.path().to_str().unwrap()));
    }
}
