//! User-facing management uses the existing host catalogue/close protocol.
//! It never opens a PTY or deploys a remote runtime.
use omg_session_runtime::{client::RelayTransport, deploy, record::SessionSummary, Frame};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs, io,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

const HELP: &str = "\
Usage: omg +sessions [list | close --all --yes] [options]

  list                 Show all saved local and SSH session endpoints
  close --all --yes    End the running sessions found by a fresh inventory
  --local              Include only this Mac
  --host DESTINATION   Include one saved SSH destination
  --json               Print structured sessions, endpoint errors and close count
  --app-support PATH   Override this app channel's Application Support directory

Examples:
  omg +sessions list
  omg +sessions list --local --json
  omg +sessions close --all --yes

Release and Dev are isolated. Close requires --yes, aborts before any close if
inventory is incomplete, and does not delete saved layouts or kill omgd by PID.
";

#[derive(Deserialize)]
struct Archive {
    version: u32,
    endpoints: Vec<Endpoint>,
}
#[derive(Deserialize)]
struct Endpoint {
    descriptor: Descriptor,
}
#[derive(Deserialize)]
struct Descriptor {
    connection: Option<Ssh>,
    revision: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ssh {
    destination: String,
    options: Vec<String>,
    #[serde(rename = "workspaceID")]
    workspace_id: String,
    executable_path: String,
    local_working_directory: String,
}
#[derive(Serialize)]
pub struct Entry {
    endpoint_id: String,
    host: String,
    revision: String,
    #[serde(flatten)]
    session: SessionSummary,
}
#[derive(Serialize)]
struct Failure {
    host: String,
    message: String,
}
#[derive(Default, Serialize)]
struct Inventory {
    sessions: Vec<Entry>,
    errors: Vec<Failure>,
    closed: usize,
}

fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
pub(crate) use omg_session_runtime::{
    canonical_snapshot_revision, current_snapshot_revision, valid_revision,
};
fn resolve_omgd_executable() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let resolved = fs::canonicalize(&exe).unwrap_or(exe);
    if resolved.file_name().and_then(|n| n.to_str()) == Some("omgd") {
        return Some(resolved);
    }
    if let Some(dir) = resolved.parent() {
        let same_dir = dir.join("omgd");
        if same_dir.is_file() {
            return Some(same_dir);
        }
        if let Some(resources) = dir.parent() {
            let bundled = resources.join("session-runtime/omgd");
            if bundled.is_file() {
                return Some(bundled);
            }
        }
    }
    Some(resolved)
}

pub(crate) fn current_revision() -> String {
    if let Some(exe) = resolve_omgd_executable() {
        if let Some(dir) = exe.parent() {
            for name in ["revision", "verified"] {
                if let Ok(text) = fs::read_to_string(dir.join(name)) {
                    let trimmed = text.trim();
                    if valid_revision(trimmed) {
                        return trimmed.to_owned();
                    }
                }
            }
        }
    }
    env!("CARGO_PKG_VERSION").to_owned()
}
pub(crate) fn default_support() -> io::Result<PathBuf> {
    let executable = env::current_exe()?;
    if let Some(inferred) = omg_session_runtime::registry::infer_support_root_from_exe(&executable)
    {
        return Ok(omg_session_runtime::registry::prefer_logical_home_path(
            &inferred,
        ));
    }
    let contents = executable
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or_else(|| io::Error::other("Use --app-support outside an OMG app bundle"))?;
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw"])
        .arg(contents.join("Info.plist"))
        .output()?;
    let name = match String::from_utf8_lossy(&output.stdout).trim() {
        "com.jischeng.omg" => "OMG",
        "com.jischeng.omg.debug" => "OMG Dev",
        "com.jischeng.omg.debug.pty" => "OMG Dev PTY",
        "com.jischeng.omg.debug.workspace" => "OMG Dev Workspace",
        _ => {
            return Err(io::Error::other(
                "Unknown app channel; supply --app-support",
            ))
        }
    };
    Ok(omg_session_runtime::registry::normalize_support_path(
        &home()?.join("Library/Application Support").join(name),
    ))
}
pub(crate) fn default_mobile_support() -> io::Result<PathBuf> {
    if let Ok(support) = default_support() {
        return Ok(omg_session_runtime::registry::normalize_support_path(
            &support,
        ));
    }
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let omg_dir = home()?.join(".omg");
    if !omg_dir.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&omg_dir)?;
    }
    let mobile_dir = omg_session_runtime::registry::normalize_support_path(&omg_dir.join("mobile"));
    if !mobile_dir.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&mobile_dir)?;
    }
    fs::set_permissions(&mobile_dir, fs::Permissions::from_mode(0o700))?;
    let meta = fs::symlink_metadata(&mobile_dir)?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other(
            "Mobile state directory must be private and owned by the current user",
        ));
    }
    Ok(mobile_dir)
}

fn validate_runtime_root_dir(root: &Path) -> io::Result<bool> {
    if !root.exists() {
        return Ok(false);
    }
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::symlink_metadata(root)?;
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::Error::other(
            "Runtime directory must be private and owned by the current user",
        ));
    }
    Ok(true)
}

fn runtime_root_has_recoverable_sessions(root: &Path, expected_snapshot: Option<&str>) -> bool {
    use std::os::unix::fs::MetadataExt;
    let sessions_dir = root.join("sessions");
    let Ok(meta) = fs::symlink_metadata(&sessions_dir) else {
        return false;
    };
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
        return false;
    }
    let Ok(entries) = fs::read_dir(&sessions_dir) else {
        return false;
    };
    for entry in entries.take(2048).flatten() {
        let path = entry.path();
        if !path.extension().is_some_and(|ext| ext == "json") {
            continue;
        }
        let Ok(record) = omg_session_runtime::record::Record::load(&path) else {
            continue;
        };
        if !omg_session_runtime::host::valid_id(&record.id)
            || omg_session_runtime::registry::is_local_session_closed(&sessions_dir, &record.id)
            || !(record.ended.is_none()
                || record.ended == Some(omg_session_runtime::lifecycle::EndReason::Lost))
        {
            continue;
        }
        if let (Some(expected), Some(actual)) =
            (expected_snapshot, record.snapshot_revision.as_deref())
        {
            if !actual.trim().is_empty() && canonical_snapshot_revision(actual) != expected {
                continue;
            }
        }
        return true;
    }
    false
}

fn resolve_local_broker_binary(
    support: &Path,
    rev: Option<&str>,
    allow_current_fallback: bool,
) -> Option<PathBuf> {
    if let Some(rev) = rev {
        let pinned = support
            .join("session-runtime/versions")
            .join(rev)
            .join("omgd");
        if pinned.is_file() {
            return Some(pinned);
        }
    }
    if allow_current_fallback {
        let current = current_revision();
        let current_installed = support
            .join("session-runtime/versions")
            .join(&current)
            .join("omgd");
        if current_installed.is_file() {
            return Some(current_installed);
        }
        if let Some(exe) = resolve_omgd_executable() {
            return Some(exe);
        }
    }
    None
}

fn resolve_local_run_dir(run_root: &Path, support: &Path, revision: &str) -> PathBuf {
    let channel_dir = run_root.join(omg_session_runtime::registry::local_channel_run_dir_key(
        support,
    ));
    if channel_dir.exists() {
        return channel_dir;
    }
    let legacy_dir = run_root.join(omg_session_runtime::registry::legacy_local_run_dir_key(
        support, revision,
    ));
    if legacy_dir.exists() {
        return legacy_dir;
    }
    channel_dir
}

fn ensure_runtime_root_socket(
    support: &Path,
    rev: Option<&str>,
    root: &Path,
    expected_snapshot: Option<&str>,
) -> io::Result<Option<PathBuf>> {
    if !validate_runtime_root_dir(root)? {
        return Ok(None);
    }
    let support = omg_session_runtime::registry::normalize_support_path(support);
    let _ = omg_session_runtime::registry::write_support_root_stamp(root, &support);
    let socket = root.join("host.sock");
    if socket.exists() {
        match UnixStream::connect(&socket) {
            Ok(_) => return Ok(Some(socket)),
            Err(error) if !omg_session_runtime::holder::listener_is_gone(&error) => {
                return Ok(Some(socket));
            }
            Err(_) => {}
        }
    }
    if runtime_root_has_recoverable_sessions(root, expected_snapshot) {
        if let Some(binary) = resolve_local_broker_binary(&support, rev, true) {
            if super::ensure_host_with(
                &root.to_string_lossy(),
                Some("/bin/sh"),
                &binary,
                true,
                Some(&support),
            )
            .is_ok()
                && socket.exists()
            {
                return Ok(Some(socket));
            }
        }
    }
    Ok(None)
}

/// Mobile uses the same channel/revision namespaces as the management CLI.
/// Discovery never launches shells, installs runtimes, or includes SSH credentials.
pub(crate) fn mobile_targets(support: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    let support = omg_session_runtime::registry::normalize_support_path(support);
    let path = support.join("session-runtime/endpoints.json");
    let mut ordered: Vec<(String, PathBuf)> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let run_root = home()?.join(".omg/run");
    let revision = current_revision();
    let expected_snapshot = current_snapshot_revision();
    let current_root = resolve_local_run_dir(&run_root, &support, &revision);
    if let Some(socket) = ensure_runtime_root_socket(
        &support,
        Some(&revision),
        &current_root,
        expected_snapshot.as_deref(),
    )? {
        if seen.insert(socket.clone()) {
            ordered.push((format!("This Machine · {revision}"), socket));
        }
    }
    if path.exists() {
        if fs::metadata(&path)?.len() > 4 * 1024 * 1024 {
            return Err(io::Error::other("Catalogue is too large"));
        }
        let archive: Archive = serde_json::from_slice(&fs::read(&path)?)?;
        if archive.version != 1 || archive.endpoints.len() > 512 {
            return Err(io::Error::other("Invalid catalogue"));
        }
        for endpoint in archive.endpoints {
            let d = endpoint.descriptor;
            if d.connection.is_some() || !valid_revision(&d.revision) {
                continue;
            }
            if d.revision != revision {
                if let Some(expected) = &expected_snapshot {
                    let snap_path = support
                        .join("session-runtime/versions")
                        .join(&d.revision)
                        .join("snapshot-revision");
                    let compatible = fs::read_to_string(snap_path)
                        .ok()
                        .is_some_and(|s| canonical_snapshot_revision(&s) == expected);
                    if !compatible {
                        continue;
                    }
                }
            }
            for candidate_root in [
                run_root.join(omg_session_runtime::registry::local_channel_run_dir_key(
                    &support,
                )),
                run_root.join(omg_session_runtime::registry::legacy_local_run_dir_key(
                    &support,
                    &d.revision,
                )),
            ] {
                if let Some(socket) = ensure_runtime_root_socket(
                    &support,
                    Some(&d.revision),
                    &candidate_root,
                    expected_snapshot.as_deref(),
                )? {
                    if seen.insert(socket.clone()) {
                        ordered.push((format!("This Machine · {}", d.revision), socket));
                    }
                }
            }
        }
    }
    let versions_dir = support.join("session-runtime/versions");
    if let Ok(entries) = fs::read_dir(&versions_dir) {
        let mut dirs: Vec<_> = entries.take(256).filter_map(Result::ok).collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let Some(rev) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !valid_revision(&rev) {
                continue;
            }
            if rev != revision {
                if let Some(expected) = &expected_snapshot {
                    let snap_path = entry.path().join("snapshot-revision");
                    let compatible = fs::read_to_string(snap_path)
                        .ok()
                        .is_some_and(|s| canonical_snapshot_revision(&s) == expected);
                    if !compatible {
                        continue;
                    }
                }
            }
            for candidate_root in [
                run_root.join(omg_session_runtime::registry::local_channel_run_dir_key(
                    &support,
                )),
                run_root.join(omg_session_runtime::registry::legacy_local_run_dir_key(
                    &support, &rev,
                )),
            ] {
                if let Some(socket) = ensure_runtime_root_socket(
                    &support,
                    Some(&rev),
                    &candidate_root,
                    expected_snapshot.as_deref(),
                )? {
                    if seen.insert(socket.clone()) {
                        ordered.push((format!("This Machine · {rev}"), socket));
                    }
                }
            }
        }
    }
    let is_headless_mobile = support
        == omg_session_runtime::registry::normalize_support_path(&home()?.join(".omg/mobile"));
    if !path.exists() && is_headless_mobile && run_root.exists() {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(&run_root)?;
        if meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0 {
            let mut entries: Vec<_> = fs::read_dir(&run_root)?
                .take(256)
                .filter_map(Result::ok)
                .collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let candidate = entry.path();
                if let Ok(Some(socket)) = ensure_runtime_root_socket(
                    &support,
                    None,
                    &candidate,
                    expected_snapshot.as_deref(),
                ) {
                    if seen.insert(socket.clone()) {
                        let label = entry.file_name().to_string_lossy().into_owned();
                        ordered.push((format!("This Machine · {label}"), socket));
                    }
                }
            }
        }
    }
    Ok(ordered)
}

const RELAY_CONFIG_LIMIT: u64 = 512 * 1024;

fn validate_relay_config(
    cfg_path: &Path,
    uid: u32,
    versions_root: &Path,
    versions_canonical: Option<&Path>,
    revision: &str,
    expected_snapshot: Option<&str>,
) -> Option<(PathBuf, omg_session_runtime::location::SshTarget)> {
    use std::os::unix::fs::MetadataExt;
    let cfg_meta = fs::symlink_metadata(cfg_path).ok()?;
    if !cfg_meta.is_file() || cfg_meta.uid() != uid || cfg_meta.len() > RELAY_CONFIG_LIMIT {
        return None;
    }
    let bytes = fs::read(cfg_path).ok()?;
    let cfg = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
    if cfg["transport"].as_str() != Some("ssh") {
        return None;
    }
    let bundle = cfg["bundle"].as_str().map(PathBuf::from)?;
    let bundle_matches = bundle.starts_with(versions_root)
        || versions_canonical
            .and_then(|vc| fs::canonicalize(&bundle).ok().map(|bc| bc.starts_with(vc)))
            .unwrap_or(false);
    if !bundle_matches {
        return None;
    }
    let rev = cfg["revision"].as_str()?;
    if !valid_revision(rev) {
        return None;
    }
    if rev != revision {
        if let Some(expected) = expected_snapshot {
            let snap_path = bundle.join("snapshot-revision");
            let compatible = fs::read_to_string(snap_path)
                .ok()
                .is_some_and(|s| canonical_snapshot_revision(&s) == expected);
            if !compatible {
                return None;
            }
        }
    }
    let ssh_target = cfg["arguments"]
        .as_array()
        .and_then(|arr| parse_relay_ssh_arguments(arr, cfg["cwd"].as_str()))?;
    Some((bundle, ssh_target))
}

pub(crate) fn mobile_relay_targets(
    support: &Path,
) -> Vec<(String, PathBuf, omg_session_runtime::location::SshTarget)> {
    use std::os::unix::fs::MetadataExt;
    let support = omg_session_runtime::registry::normalize_support_path(support);
    let uid = unsafe { libc::geteuid() };
    let prefix = format!("omg-runtime-{uid}-");
    let versions_root = support.join("session-runtime/versions");
    let versions_canonical = fs::canonicalize(&versions_root).ok();
    let revision = current_revision();
    let expected_snapshot = current_snapshot_revision();
    let mut roots = vec![PathBuf::from("/tmp")];
    let temp = env::temp_dir();
    if !roots.contains(&temp) {
        roots.push(temp);
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut relays = Vec::new();
    for temp_root in roots {
        let Ok(entries) = fs::read_dir(&temp_root) else {
            continue;
        };
        let mut dirs: Vec<_> = entries.take(512).filter_map(Result::ok).collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(pid_str) = name.strip_prefix(&prefix) else {
                continue;
            };
            let Ok(pid) = pid_str.parse::<i32>() else {
                continue;
            };
            if pid <= 1 || unsafe { libc::kill(pid, 0) } != 0 {
                continue;
            }
            let dir_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&dir_path) else {
                continue;
            };
            if !meta.is_dir()
                || meta.uid() != uid
                || meta.mode() & 0o077 != 0
                || meta.file_type().is_symlink()
            {
                continue;
            }
            let Ok(files) = fs::read_dir(&dir_path) else {
                continue;
            };
            let mut configs: Vec<_> = files.take(256).filter_map(Result::ok).collect();
            configs.sort_by_key(|f| f.file_name());
            for file in configs {
                let Some(fname) = file.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if fname.ends_with(".setup.json") || !fname.ends_with(".json") {
                    continue;
                }
                let key = &fname[..fname.len() - 5];
                if key.len() != 16 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
                    continue;
                }
                let cfg_path = file.path();
                let Some((_, ssh_target)) = validate_relay_config(
                    &cfg_path,
                    uid,
                    &versions_root,
                    versions_canonical.as_deref(),
                    &revision,
                    expected_snapshot.as_deref(),
                ) else {
                    continue;
                };
                let sock_path = dir_path.join(format!("{key}.sock"));
                let Ok(sock_meta) = fs::symlink_metadata(&sock_path) else {
                    continue;
                };
                if sock_meta.uid() != uid || sock_meta.file_type().is_symlink() {
                    continue;
                }
                if seen.insert(sock_path.clone()) {
                    relays.push((
                        format!("SSH · {}", ssh_target.destination),
                        sock_path,
                        ssh_target,
                    ));
                }
            }
        }
    }
    relays
}

pub(crate) fn mobile_inline_relay_targets(
    support: &Path,
) -> Vec<(PathBuf, PathBuf, omg_session_runtime::location::SshTarget)> {
    use std::os::unix::fs::MetadataExt;
    let support = omg_session_runtime::registry::normalize_support_path(support);
    let uid = unsafe { libc::geteuid() };
    let prefix = format!("omg-inline-{uid}-");
    let versions_root = support.join("session-runtime/versions");
    let versions_canonical = fs::canonicalize(&versions_root).ok();
    let revision = current_revision();
    let expected_snapshot = current_snapshot_revision();
    let mut roots = Vec::new();
    let local_test_root = support.join("session-runtime/inline-relays");
    if local_test_root.is_dir() {
        roots.push(local_test_root);
    } else {
        roots.push(PathBuf::from("/tmp"));
        let temp = env::temp_dir();
        if !roots.contains(&temp) {
            roots.push(temp);
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut relays = Vec::new();
    for temp_root in roots {
        let Ok(entries) = fs::read_dir(&temp_root) else {
            continue;
        };
        let mut dirs: Vec<_> = entries.take(512).filter_map(Result::ok).collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(suffix) = name.strip_prefix(&prefix) else {
                continue;
            };
            if suffix.is_empty()
                || suffix.len() > 64
                || !suffix.bytes().all(|b| b.is_ascii_hexdigit())
            {
                continue;
            }
            let dir_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&dir_path) else {
                continue;
            };
            if !meta.is_dir()
                || meta.uid() != uid
                || meta.mode() & 0o077 != 0
                || meta.file_type().is_symlink()
            {
                continue;
            }
            let cfg_path = dir_path.join("connection.json");
            let Some((bundle, ssh_target)) = validate_relay_config(
                &cfg_path,
                uid,
                &versions_root,
                versions_canonical.as_deref(),
                &revision,
                expected_snapshot.as_deref(),
            ) else {
                continue;
            };
            let sock_path = dir_path.join("relay.sock");
            let Ok(sock_meta) = fs::symlink_metadata(&sock_path) else {
                continue;
            };
            if sock_meta.uid() != uid || sock_meta.file_type().is_symlink() {
                continue;
            }
            if seen.insert(sock_path.clone()) {
                relays.push((bundle, sock_path, ssh_target));
            }
        }
    }
    relays
}

fn parse_relay_ssh_arguments(
    raw: &[serde_json::Value],
    cwd: Option<&str>,
) -> Option<omg_session_runtime::location::SshTarget> {
    let args: Vec<String> = raw
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let sep = args.iter().rposition(|a| a == "--")?;
    let destination = args.get(sep + 1)?.clone();
    if destination.is_empty()
        || destination.starts_with('-')
        || destination.chars().any(|c| c.is_whitespace() || c == '\0')
    {
        return None;
    }
    let mut options = Vec::new();
    let mut i = 0;
    while i < sep {
        let arg = &args[i];
        if arg == "-T" {
            i += 1;
            continue;
        }
        if arg == "-S" && i + 1 < sep {
            i += 2;
            continue;
        }
        if arg == "-o" && i + 1 < sep {
            let opt = &args[i + 1];
            let is_internal = [
                "BatchMode=",
                "ConnectTimeout=",
                "ServerAliveInterval=",
                "ServerAliveCountMax=",
                "ClearAllForwardings=",
                "PermitLocalCommand=",
                "SessionType=",
                "RemoteCommand=",
                "RequestTTY=",
                "StdinNull=",
                "ControlMaster=",
                "ControlPersist=",
            ]
            .iter()
            .any(|prefix| opt.starts_with(prefix));
            if is_internal {
                i += 2;
                continue;
            }
            options.push(arg.clone());
            options.push(opt.clone());
            i += 2;
            continue;
        }
        options.push(arg.clone());
        i += 1;
    }
    let remote_cwd = cwd
        .filter(|s| !s.is_empty() && (s.starts_with('/') || s.starts_with('~')))
        .map(str::to_owned);
    Some(omg_session_runtime::location::SshTarget {
        destination,
        options,
        remote_cwd,
    })
}
fn home() -> io::Result<PathBuf> {
    env::var_os("HOME")
        .map(|h| omg_session_runtime::registry::normalize_support_path(Path::new(&h)))
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::other("HOME must be an absolute directory"))
}
fn ssh_transport_arguments(ssh: &Ssh) -> Vec<String> {
    let mut arguments = [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "SessionType=default",
        "-o",
        "RemoteCommand=none",
        "-o",
        "RequestTTY=no",
        "-o",
        "StdinNull=no",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPersist=no",
    ]
    .map(str::to_owned)
    .to_vec();
    arguments.extend(ssh.options.clone());
    arguments.extend(["--".into(), ssh.destination.clone()]);
    arguments
}

impl Descriptor {
    fn name(&self) -> String {
        self.connection
            .as_ref()
            .map(|s| s.destination.clone())
            .unwrap_or_else(|| "This Mac".into())
    }
    fn identity(&self, support: &Path) -> String {
        let support = omg_session_runtime::registry::normalize_support_path(support);
        if let Some(ssh) = &self.connection {
            let mut fields = vec![
                ssh.destination.as_str(),
                ssh.workspace_id.as_str(),
                ssh.executable_path.as_str(),
                ssh.local_working_directory.as_str(),
            ];
            fields.extend(ssh.options.iter().map(String::as_str));
            digest(&format!("{}\0{}", fields.join("\0"), self.revision))
        } else {
            digest(&format!("local:{}", support.display()))
        }
    }
    fn connect(&self, support: &Path) -> io::Result<Option<RelayTransport>> {
        if !valid_revision(&self.revision) {
            return Err(io::Error::other("Invalid runtime revision"));
        }
        if let Some(ssh) = &self.connection {
            if ssh.destination.is_empty()
                || ssh.destination.starts_with('-')
                || ssh
                    .destination
                    .chars()
                    .any(|c| c.is_whitespace() || c == '\0')
                || !Path::new(&ssh.executable_path).is_absolute()
                || !Path::new(&ssh.local_working_directory).is_absolute()
            {
                return Err(io::Error::other("Invalid saved SSH endpoint"));
            }
            let arguments = ssh_transport_arguments(ssh);
            let connection = deploy::Connection {
                auto_install: false,
                transport: deploy::TransportKind::Ssh,
                executable: ssh.executable_path.clone(),
                arguments,
                cwd: ssh.local_working_directory.clone(),
                bundle: PathBuf::new(),
                policy: Default::default(),
                revision: Some(self.revision.clone()),
                local_state_directory: None,
                local_shell: None,
                hooks: None,
                tty_authentication: false,
            };
            return super::tunnel_child(deploy::fast_connect(&connection, false)?).map(Some);
        }
        let support = omg_session_runtime::registry::normalize_support_path(support);
        let run_root = home()?.join(".omg/run");
        let root = resolve_local_run_dir(&run_root, &support, &self.revision);
        if !root.exists() {
            return Ok(None);
        }
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = fs::symlink_metadata(&root)?;
            if !metadata.is_dir()
                || metadata.uid() != unsafe { libc::geteuid() }
                || metadata.mode() & 0o077 != 0
            {
                return Err(io::Error::other(
                    "Runtime directory must be private and owned by the current user",
                ));
            }
        }
        let _ = omg_session_runtime::registry::write_support_root_stamp(&root, &support);
        let socket = root.join("host.sock");
        if UnixStream::connect(&socket).is_err() {
            // Re-adopt existing holders with their pinned broker, falling back to
            // the active helper binary if a historical pinned copy is missing.
            let binary = resolve_local_broker_binary(&support, Some(&self.revision), true)
                .or_else(resolve_omgd_executable)
                .unwrap_or_else(|| {
                    support
                        .join("session-runtime/versions")
                        .join(&self.revision)
                        .join("omgd")
                });
            super::ensure_host_with(
                &root.to_string_lossy(),
                Some("/bin/sh"),
                &binary,
                true,
                Some(&support),
            )?;
        }
        Ok(Some(RelayTransport {
            socket: UnixStream::connect(socket)?,
            guard: Box::new(()),
        }))
    }
}
fn request(transport: &mut RelayTransport, frame: Frame) -> io::Result<Frame> {
    transport
        .socket
        .set_read_timeout(Some(Duration::from_secs(15)))?;
    transport
        .socket
        .set_write_timeout(Some(Duration::from_secs(3)))?;
    Frame::new(b'P', 0, &[]).send(&mut transport.socket)?;
    frame.send(&mut transport.socket)?;
    loop {
        let response = Frame::read(&mut transport.socket)?;
        if response.kind == b'P' {
            continue;
        }
        if response.kind == b'E' {
            return Err(io::Error::other(
                String::from_utf8_lossy(&response.data)
                    .chars()
                    .take(1024)
                    .collect::<String>(),
            ));
        }
        return Ok(response);
    }
}
fn list(transport: &mut RelayTransport) -> io::Result<Vec<SessionSummary>> {
    let response = request(transport, Frame::new(b'L', 0, &[]))?;
    if response.kind != b'L' || response.seq != 0 || response.data.len() > 8 * 1024 * 1024 {
        return Err(io::Error::other("Invalid host inventory response"));
    }
    let sessions: Vec<SessionSummary> = serde_json::from_slice(&response.data)?;
    if sessions.len() > 2048
        || sessions
            .iter()
            .any(|s| !omg_session_runtime::host::valid_id(&s.id))
    {
        return Err(io::Error::other("Invalid host inventory entries"));
    }
    Ok(sessions)
}
fn close(transport: &mut RelayTransport, id: &str) -> io::Result<bool> {
    let outer = request(transport, Frame::new(b'K', 1, id.as_bytes()))?;
    if outer.kind == b'D' && outer.seq == 1 {
        let inner = Frame::read(&mut outer.data.as_slice())?;
        if inner.kind == b'K' {
            if inner.data == b"closed" {
                return Ok(true);
            }
            if inner.data == b"pending" {
                return Ok(false);
            }
        }
    }
    Err(io::Error::other(
        "Close was not acknowledged; refresh before retrying",
    ))
}
fn text(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}
pub fn run(arguments: &[String]) -> io::Result<u8> {
    if arguments.iter().any(|a| a == "--help" || a == "-h") {
        println!("{HELP}");
        return Ok(0);
    }
    let mut action = "list";
    let (mut all, mut yes, mut json, mut local) = (false, false, false, false);
    let (mut support, mut host) = (None, None);
    let mut args = arguments.iter().peekable();
    if args.peek().is_some_and(|a| !a.starts_with('-')) {
        action = args.next().unwrap();
    }
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--all" => all = true,
            "--yes" => yes = true,
            "--json" => json = true,
            "--local" => local = true,
            "--app-support" => {
                support = Some(omg_session_runtime::registry::normalize_support_path(
                    Path::new(
                        args.next()
                            .ok_or_else(|| io::Error::other("Missing support path"))?,
                    ),
                ))
            }
            "--host" => {
                host = Some(
                    args.next()
                        .ok_or_else(|| io::Error::other("Missing host"))?
                        .clone(),
                )
            }
            _ => return Err(io::Error::other(format!("Unknown option: {arg}"))),
        }
    }
    if !["list", "close"].contains(&action)
        || (action == "close" && !(all && yes))
        || (action == "list" && (all || yes))
        || (local && host.is_some())
    {
        return Err(io::Error::other(
            "Use list, or close --all --yes; --local and --host are exclusive",
        ));
    }
    let support = omg_session_runtime::registry::normalize_support_path(
        &support.map(Ok).unwrap_or_else(default_support)?,
    );
    if !support.is_absolute() {
        return Err(io::Error::other("Support path must be absolute"));
    }
    let path = support.join("session-runtime/endpoints.json");
    let endpoints = if path.exists() {
        if fs::metadata(&path)?.len() > 4 * 1024 * 1024 {
            return Err(io::Error::other("Catalogue is too large"));
        }
        let archive: Archive = serde_json::from_slice(&fs::read(path)?)?;
        if archive.version != 1 || archive.endpoints.len() > 512 {
            return Err(io::Error::other("Invalid catalogue"));
        }
        archive.endpoints
    } else {
        Vec::new()
    };
    let mut selected = BTreeMap::new();
    for endpoint in endpoints {
        let d = endpoint.descriptor;
        if local && d.connection.is_some()
            || host
                .as_ref()
                .is_some_and(|h| d.connection.as_ref().map(|s| &s.destination) != Some(h))
        {
            continue;
        }
        selected.insert(d.identity(&support), d);
    }
    if host.is_none() && support.exists() {
        let run_root = home()?.join(".omg/run");
        let cur_rev = current_revision();
        let cur_desc = Descriptor {
            connection: None,
            revision: cur_rev.clone(),
        };
        let cur_root = resolve_local_run_dir(&run_root, &support, &cur_rev);
        if cur_root.exists() {
            selected
                .entry(cur_desc.identity(&support))
                .or_insert(cur_desc);
        }
        if let Ok(entries) = fs::read_dir(support.join("session-runtime/versions")) {
            let mut dirs: Vec<_> = entries.take(256).filter_map(Result::ok).collect();
            dirs.sort_by_key(|e| e.file_name());
            for entry in dirs {
                let Some(rev) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !valid_revision(&rev) {
                    continue;
                }
                let rev_root = resolve_local_run_dir(&run_root, &support, &rev);
                if rev_root.exists() {
                    let desc = Descriptor {
                        connection: None,
                        revision: rev,
                    };
                    selected.entry(desc.identity(&support)).or_insert(desc);
                }
            }
        }
    }
    let mut inventory = Inventory::default();
    let mut transports = BTreeMap::new();
    for (id, descriptor) in &selected {
        let result = descriptor.connect(&support).and_then(|transport| {
            if let Some(mut transport) = transport {
                let sessions = list(&mut transport)?;
                if action == "close" {
                    transports.insert(id.clone(), transport);
                }
                Ok(sessions)
            } else {
                Ok(Vec::new())
            }
        });
        match result {
            Ok(sessions) => inventory
                .sessions
                .extend(sessions.into_iter().map(|session| Entry {
                    endpoint_id: id.clone(),
                    host: descriptor.name(),
                    revision: descriptor.revision.clone(),
                    session,
                })),
            Err(error) => inventory.errors.push(Failure {
                host: descriptor.name(),
                message: error.to_string(),
            }),
        }
    }
    // Different SSH aliases/cwds can reach the same session incarnation.
    let mut unique = BTreeMap::<(String, String), Entry>::new();
    for entry in inventory.sessions {
        let key = (entry.session.id.clone(), entry.session.generation.clone());
        if unique
            .get(&key)
            .is_none_or(|old| old.session.updated_at < entry.session.updated_at)
        {
            unique.insert(key, entry);
        }
    }
    inventory.sessions = unique.into_values().collect();
    // Two-phase close: never silently claim "all" after a partial inventory.
    if action == "close" && inventory.errors.is_empty() {
        let mut pending: Vec<_> = inventory
            .sessions
            .iter()
            .filter(|e| {
                e.session.ended.is_none()
                    || (selected
                        .get(&e.endpoint_id)
                        .is_some_and(|d| d.connection.is_none())
                        && e.session.ended == Some(omg_session_runtime::lifecycle::EndReason::Lost))
            })
            .collect();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while !pending.is_empty() {
            // Start every close before waiting for graceful process termination.
            pending.retain(|entry| {
                let result = transports
                    .get_mut(&entry.endpoint_id)
                    .ok_or_else(|| io::Error::other("Endpoint connection was lost"))
                    .and_then(|transport| close(transport, &entry.session.id));
                match result {
                    Ok(true) => {
                        inventory.closed += 1;
                        false
                    }
                    Ok(false) => true,
                    Err(error) => {
                        inventory.errors.push(Failure {
                            host: entry.host.clone(),
                            message: error.to_string(),
                        });
                        false
                    }
                }
            });
            if std::time::Instant::now() >= deadline {
                for entry in pending {
                    inventory.errors.push(Failure {
                        host: entry.host.clone(),
                        message: format!(
                            "Session {} still has a pending close; refresh before retrying",
                            entry.session.id
                        ),
                    });
                }
                break;
            }
            if !pending.is_empty() {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    if json {
        println!("{}", serde_json::to_string(&inventory)?);
    } else {
        println!("HOST\tSESSION\tPID\tSTATUS\tDIRECTORY");
        for entry in &inventory.sessions {
            println!(
                "{}\t{}\t{}\t{}\t{}",
                text(&entry.host),
                entry.session.id,
                entry
                    .session
                    .pid
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "-".into()),
                if entry.session.ended.is_some() {
                    "ended"
                } else {
                    "running"
                },
                text(entry.session.cwd.as_deref().unwrap_or(""))
            );
        }
        if action == "close" {
            println!("Closed {} sessions.", inventory.closed);
        }
        for error in &inventory.errors {
            eprintln!("{}: {}", text(&error.host), text(&error.message));
        }
    }
    Ok(if inventory.errors.is_empty() { 0 } else { 1 })
}

#[derive(Serialize)]
struct HandoffProbeOutput {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended: Option<omg_session_runtime::lifecycle::EndReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume: Option<omg_session_runtime::record::Resume>,
}

#[derive(Serialize)]
struct HandoffCloseOutput {
    status: &'static str,
}

fn validate_handoff_inputs(
    connection_path: &Path,
    session_id: &str,
) -> io::Result<deploy::Connection> {
    if !omg_session_runtime::host::valid_id(session_id) {
        return Err(io::Error::other("Invalid session identity"));
    }
    let mut connection = deploy::load(connection_path)?;
    if connection.transport != deploy::TransportKind::Ssh {
        return Err(io::Error::other(
            "Revision handoff requires an SSH connection",
        ));
    }
    if !connection.revision.as_deref().is_some_and(valid_revision) {
        return Err(io::Error::other("Invalid runtime revision"));
    }
    connection.auto_install = false;
    Ok(connection)
}

fn summarize_handoff_probe(sessions: &[SessionSummary], session_id: &str) -> HandoffProbeOutput {
    let Some(found) = sessions
        .iter()
        .find(|session| session.id.eq_ignore_ascii_case(session_id))
    else {
        return HandoffProbeOutput {
            status: "gone",
            pid: None,
            ended: None,
            cwd: None,
            resume: None,
        };
    };
    if let Some(ended) = found.ended {
        HandoffProbeOutput {
            status: "exited",
            pid: None,
            ended: Some(ended),
            cwd: found.cwd.clone(),
            resume: found.resume.clone(),
        }
    } else {
        HandoffProbeOutput {
            status: "alive",
            pid: found.pid,
            ended: None,
            cwd: found.cwd.clone(),
            resume: found.resume.clone(),
        }
    }
}

pub fn handoff_probe(
    connection_path: &Path,
    session_id: &str,
    interactive: bool,
) -> io::Result<()> {
    let connection = validate_handoff_inputs(connection_path, session_id)?;
    let child = match deploy::fast_connect(&connection, interactive) {
        Ok(child) => child,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            println!(
                "{}",
                serde_json::to_string(&HandoffProbeOutput {
                    status: "gone",
                    pid: None,
                    ended: None,
                    cwd: None,
                    resume: None,
                })?
            );
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    let mut transport = super::tunnel_child(child)?;
    let sessions = list(&mut transport)?;
    let output = summarize_handoff_probe(&sessions, session_id);
    println!("{}", serde_json::to_string(&output)?);
    Ok(())
}

pub fn handoff_close(
    connection_path: &Path,
    session_id: &str,
    interactive: bool,
    timeout_secs: u64,
) -> io::Result<()> {
    let connection = validate_handoff_inputs(connection_path, session_id)?;
    let child = match deploy::fast_connect(&connection, interactive) {
        Ok(child) => child,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            println!(
                "{}",
                serde_json::to_string(&HandoffCloseOutput { status: "gone" })?
            );
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    let mut transport = super::tunnel_child(child)?;
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs.clamp(1, 60));
    loop {
        if close(&mut transport, session_id)? {
            println!(
                "{}",
                serde_json::to_string(&HandoffCloseOutput { status: "closed" })?
            );
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Timed out waiting for the previous session to exit.",
            ));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(test)]
mod tests {
    use super::{ssh_transport_arguments, summarize_handoff_probe, Ssh};
    use omg_session_runtime::{
        lifecycle::EndReason,
        record::{Resume, SessionSummary},
    };

    #[test]
    fn ssh_transport_arguments_match_heartbeat_tolerance() {
        let ssh = Ssh {
            destination: "devbox".into(),
            options: vec!["-p".into(), "2222".into()],
            workspace_id: "ssh:devbox".into(),
            executable_path: "/usr/bin/ssh".into(),
            local_working_directory: "/tmp".into(),
        };
        let args = ssh_transport_arguments(&ssh);
        assert!(args.contains(&"ConnectTimeout=15".to_string()));
        assert!(args.contains(&"ServerAliveInterval=15".to_string()));
        assert!(args.contains(&"ServerAliveCountMax=3".to_string()));
    }

    #[test]
    fn summarize_handoff_probe_distinguishes_gone_exited_and_alive() {
        let id = "11111111-1111-1111-1111-111111111111";
        let gone = summarize_handoff_probe(&[], id);
        assert_eq!(gone.status, "gone");

        let alive_session = SessionSummary {
            id: id.into(),
            generation: "gen-1".into(),
            created_at: 1,
            updated_at: 2,
            pid: Some(4242),
            ended: None,
            resume: Some(Resume {
                agent: "antigravity".into(),
                conversation_id: "conv-123".into(),
                cwd: "/srv/app".into(),
            }),
            cwd: Some("/srv/app".into()),
            ssh: None,
            activity: None,
            policy: Default::default(),
        };
        let alive = summarize_handoff_probe(&[alive_session], &id.to_uppercase());
        assert_eq!(alive.status, "alive");
        assert_eq!(alive.pid, Some(4242));
        assert_eq!(alive.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(
            alive.resume.as_ref().map(|r| r.conversation_id.as_str()),
            Some("conv-123")
        );

        let exited_session = SessionSummary {
            id: id.into(),
            generation: "gen-1".into(),
            created_at: 1,
            updated_at: 3,
            pid: None,
            ended: Some(EndReason::ProcessExited),
            resume: Some(Resume {
                agent: "claude".into(),
                conversation_id: "conv-456".into(),
                cwd: "/srv/app".into(),
            }),
            cwd: Some("/srv/app".into()),
            ssh: None,
            activity: None,
            policy: Default::default(),
        };
        let exited = summarize_handoff_probe(&[exited_session], id);
        assert_eq!(exited.status, "exited");
        assert_eq!(exited.ended, Some(EndReason::ProcessExited));
        assert_eq!(
            exited.resume.as_ref().map(|r| r.agent.as_str()),
            Some("claude")
        );
    }
}
