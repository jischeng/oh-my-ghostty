//! Run the existing omgd inline viewer as a normal Nex pane command.
//! The user chooses one host here. No terminal output can select a host,
//! change SSH options or request another executable.
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, IsTerminal, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command},
    time::{Duration, Instant},
};

fn destination(text: &str) -> bool {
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

fn runtime() -> io::Result<PathBuf> {
    let root = if let Some(dir) = env::var_os("OMG_RUNTIME_DIR") {
        PathBuf::from(dir)
    } else {
        env::current_exe()?
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| io::Error::other("missing server bundle directory"))?
            .join("Resources/session-runtime")
    };
    if !root.is_absolute() || !root.join("omgd").is_file() {
        return Err(io::Error::other(
            "set OMG_RUNTIME_DIR to the absolute path of an OMG session-runtime bundle",
        ));
    }
    fs::canonicalize(root)
}

fn write_private(path: &Path, object: Value) -> io::Result<()> {
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(&serde_json::to_vec(&object)?)
}

fn accept(
    child: &mut Child,
    directory: &Path,
    bundle: &Path,
    host: &str,
    token: &str,
    revision: &str,
) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let (request, nonce) = loop {
        if child.try_wait()?.is_some() || Instant::now() >= deadline {
            return Err(io::Error::other("omgd did not complete the handoff"));
        }
        // The helper writes the request in place. A short read may be partial.
        let mut found = None;
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let nonce = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            let meta = fs::symlink_metadata(&path)?;
            if !meta.is_file() || meta.len() > 65536 || meta.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::other("invalid handoff file"));
            }
            if let Ok(value) = serde_json::from_slice::<Value>(&fs::read(&path)?) {
                found = Some((value, nonce.to_string()));
                break;
            }
        }
        if let Some(pair) = found {
            break pair;
        }
        std::thread::sleep(Duration::from_millis(15));
    };
    if request["pid"] != child.id()
        || request["token"] != token
        || request["ssh"] != "/usr/bin/ssh"
        || request["args"] != json!([host])
        || request["viewer"] != "inline/1"
        || !request["remote_cwd"].is_null()
    {
        return Err(io::Error::other("omgd handoff identity mismatch"));
    }
    // Only the remote PTY has a runtime UUID. Nex owns all UI identities.
    let id = format!(
        "{}-{}-{}-{}-{}",
        &nonce[..8],
        &nonce[8..12],
        &nonce[12..16],
        &nonce[16..20],
        &nonce[20..]
    );
    let cwd = env::current_dir()?;
    let config = directory.join("connection.json");
    // A missing or different remote revision must never cause deployment.
    write_private(
        &config,
        json!({
            "transport": "ssh", "executable": "/usr/bin/ssh",
            "arguments": ["-T", "-o", "BatchMode=no", host],
            "cwd": cwd, "bundle": bundle, "policy": {}, "revision": revision,
            "auto_install": false, "tty_authentication": true
        }),
    )?;
    let pending = directory.join("approval.tmp");
    write_private(
        &pending,
        json!({
            "helper": bundle.join("omgd"), "configuration": config,
            "socket": directory.join("relay.sock"),
            "open": {"id": id, "policy": {}, "create": true, "inline_viewer": true},
            "context": {"connection_id": format!("omg-ssh-inline-{nonce}"),
                        "target": host, "local_cwd": cwd}
        }),
    )?;
    fs::rename(pending, directory.join(format!("{nonce}.accepted")))
}

pub fn run(args: &[String]) -> io::Result<i32> {
    let [host] = args else {
        return Err(io::Error::other("usage: nexd omg-ssh [user@]host"));
    };
    if !destination(host) || !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(io::Error::other(
            "expected one SSH alias in an interactive pane",
        ));
    }
    let bundle = runtime()?;
    let version = fs::read_to_string(bundle.join("revision"))?;
    let revision = version.trim();
    if revision.is_empty()
        || revision.len() > 128
        || !revision.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(io::Error::other("invalid OMG runtime revision"));
    }
    // Short path for macOS Unix sockets. Each invocation has a fresh private
    // directory, outside the legacy GUI's headless auto-install hierarchy.
    let dir = tempfile::Builder::new()
        .prefix("omg-nex-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")?;
    let token = format!("{:032x}", rand::random::<u128>());
    let mut child = Command::new(bundle.join("omgd"))
        .args(["handoff", "/usr/bin/ssh", host])
        .env("OMG_SSH_HANDOFF_DIRECTORY", dir.path())
        .env("OMG_SSH_HANDOFF_TOKEN", &token)
        .spawn()?;
    if let Err(e) = accept(&mut child, dir.path(), &bundle, host, &token, revision) {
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
}
