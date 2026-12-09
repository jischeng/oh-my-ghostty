//! Control socket discovery, peer verification, cold-start auto-launch, and NDJSON JSON-RPC 2.0 I/O.
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    os::{fd::AsRawFd, unix::net::UnixStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use super::protocol::{
    capability, method, RpcError, RpcNotification, RpcRequest, RpcResponse, MAX_FRAME_BYTES,
    PROTOCOL_VERSION_V2,
};

/// Darwin's `sockaddr_un.sun_path` holds 104 bytes including NUL.
pub const MAX_SUN_PATH_BYTES: usize = 103;

pub const KNOWN_CHANNELS: &[&str] = &["release", "debug", "debug-workspace", "debug-pty"];

#[derive(Debug, Clone, Default)]
pub struct ClientOptions {
    pub socket_override: Option<String>,
    pub channel_override: Option<String>,
    pub no_launch: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CallerAnchors {
    pub pane: Option<String>,
    pub tab: Option<String>,
}

impl CallerAnchors {
    pub fn from_env() -> Self {
        let pane = non_empty_env("OMG_PANE_ID").or_else(|| non_empty_env("OMG_SESSION_ID"));
        let tab = non_empty_env("OH_MY_GHOSTTY_SESSION");
        Self { pane, tab }
    }

    pub fn inject_into(&self, map: &mut serde_json::Map<String, Value>) {
        if let Some(ref pane) = self.pane {
            map.insert("caller_pane".to_owned(), Value::String(pane.clone()));
        }
        if let Some(ref tab) = self.tab {
            map.insert("caller_tab".to_owned(), Value::String(tab.clone()));
        }
    }
}

fn non_empty_env(key: &str) -> Option<String> {
    env::var(key).ok().filter(|v| !v.is_empty())
}

pub fn normalize_channel(raw: Option<&str>) -> &'static str {
    match raw {
        Some("debug") => "debug",
        Some("debug-workspace") => "debug-workspace",
        Some("debug-pty") => "debug-pty",
        _ => "release",
    }
}

pub fn support_directory_name(channel: &str) -> &'static str {
    match normalize_channel(Some(channel)) {
        "debug" => "OMG Dev",
        "debug-workspace" => "OMG Dev Workspace",
        "debug-pty" => "OMG Dev PTY",
        _ => "OMG",
    }
}

/// Config directory name under `~/.config/` matching `OhMyGhosttySettings.settingsFileURL`.
pub fn config_directory_name(channel: &str) -> &'static str {
    match normalize_channel(Some(channel)) {
        "debug" => "oh-my-ghostty-dev",
        "debug-workspace" => "oh-my-ghostty-dev-workspace",
        "debug-pty" => "oh-my-ghostty-dev-pty",
        _ => "oh-my-ghostty",
    }
}

/// Compute channel-isolated `init.lua` path matching `OhMyGhosttySettings`.
pub fn compute_init_lua_path(channel: &str, home: &Path) -> PathBuf {
    home.join(".config")
        .join(config_directory_name(channel))
        .join("init.lua")
}

pub fn resolve_init_lua_path(opts: &ClientOptions) -> PathBuf {
    let channel = detect_channel(opts);
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    compute_init_lua_path(channel, &home)
}

/// Locate the bundled/sibling `omg-lua` executable.
/// Resolution order:
/// 1. `OMG_LUA_BIN` environment override
/// 2. Sibling `omg-lua` next to the current `omg` executable (or its canonical target)
/// 3. Enclosing `.app` bundle `Contents/Resources/bin/omg-lua`
/// 4. `omg-lua` on `PATH`
pub fn resolve_lua_binary() -> Option<PathBuf> {
    if let Some(override_bin) = non_empty_env("OMG_LUA_BIN") {
        let p = PathBuf::from(override_bin);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(sibling) = exe.parent().map(|d| d.join("omg-lua")) {
            if sibling.is_file() {
                return Some(sibling);
            }
        }
        if let Ok(canon) = fs::canonicalize(&exe) {
            if let Some(sibling) = canon.parent().map(|d| d.join("omg-lua")) {
                if sibling.is_file() {
                    return Some(sibling);
                }
            }
        }
        if let Some(app) = enclosing_app_bundle(&exe) {
            let bundled = app.join("Contents/Resources/bin/omg-lua");
            if bundled.is_file() {
                return Some(bundled);
            }
        }
    }
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            let candidate = dir.join("omg-lua");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn bundle_identifier_for_channel(channel: &str) -> &'static str {
    match normalize_channel(Some(channel)) {
        "debug" => "com.jischeng.omg.debug",
        "debug-workspace" => "com.jischeng.omg.debug.workspace",
        "debug-pty" => "com.jischeng.omg.debug.pty",
        _ => "com.jischeng.omg",
    }
}

pub fn channel_for_bundle_identifier(bundle_id: &str) -> Option<&'static str> {
    match bundle_id.trim() {
        "com.jischeng.omg" => Some("release"),
        "com.jischeng.omg.debug" => Some("debug"),
        "com.jischeng.omg.debug.workspace" => Some("debug-workspace"),
        "com.jischeng.omg.debug.pty" => Some("debug-pty"),
        _ => None,
    }
}

/// If `exe` lives inside `<App>.app/Contents/...`, return `<App>.app`.
pub fn enclosing_app_bundle(exe: &Path) -> Option<PathBuf> {
    let resolved = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    for ancestor in resolved.ancestors() {
        if ancestor.extension().and_then(|e| e.to_str()) == Some("app")
            && ancestor.join("Contents/Info.plist").is_file()
        {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Read `CFBundleIdentifier` from `<app>/Contents/Info.plist`.
pub fn read_bundle_identifier(app_bundle: &Path) -> Option<String> {
    let plist = app_bundle.join("Contents/Info.plist");
    if !plist.is_file() {
        return None;
    }
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw"])
        .arg(&plist)
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let id = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

/// Read `CFBundleShortVersionString` from `<app>/Contents/Info.plist`.
pub fn read_bundle_version(app_bundle: &Path) -> Option<String> {
    let plist = app_bundle.join("Contents/Info.plist");
    if !plist.is_file() {
        return None;
    }
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw"])
        .arg(&plist)
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let v = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

pub fn detect_channel(opts: &ClientOptions) -> &'static str {
    if let Some(ref ch) = opts.channel_override {
        return normalize_channel(Some(ch.as_str()));
    }
    if let Some(ch) = non_empty_env("OH_MY_GHOSTTY_CHANNEL") {
        return normalize_channel(Some(ch.as_str()));
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(app) = enclosing_app_bundle(&exe) {
            if let Some(bundle_id) = read_bundle_identifier(&app) {
                if let Some(ch) = channel_for_bundle_identifier(&bundle_id) {
                    return ch;
                }
            }
        }
    }
    "release"
}

/// Compute socket path matching `OMGControlSocketPath.path` in Swift.
pub fn compute_socket_path(channel: &str, app_support_base: &Path, uid: u32) -> PathBuf {
    let normalized = normalize_channel(Some(channel));
    let primary = app_support_base
        .join(support_directory_name(normalized))
        .join("control")
        .join("v1.sock");
    if primary.to_string_lossy().len() <= MAX_SUN_PATH_BYTES {
        primary
    } else {
        PathBuf::from(format!("/tmp/omg-control-{uid}-{normalized}/v1.sock"))
    }
}

pub fn resolve_socket_path(opts: &ClientOptions) -> PathBuf {
    if let Some(ref explicit) = opts.socket_override {
        if !explicit.is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Some(explicit) = non_empty_env("OMG_CONTROL_SOCKET") {
        return PathBuf::from(explicit);
    }
    let channel = detect_channel(opts);
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let base = home.join("Library/Application Support");
    let uid = unsafe { libc::getuid() };
    compute_socket_path(channel, &base, uid)
}

#[cfg(target_os = "macos")]
pub fn peer_is_current_user(stream: &UnixStream) -> bool {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    rc == 0 && euid == unsafe { libc::geteuid() }
}

#[cfg(not(target_os = "macos"))]
pub fn peer_is_current_user(_stream: &UnixStream) -> bool {
    true
}

#[derive(Debug)]
pub enum TransportError {
    Unavailable(String),
    Io(String),
    Protocol(String),
    Rpc(RpcError),
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TransportError::Unavailable(m) => write!(f, "{m}"),
            TransportError::Io(m) => write!(f, "{m}"),
            TransportError::Protocol(m) => write!(f, "{m}"),
            TransportError::Rpc(e) => write!(f, "{}", e.message),
        }
    }
}

fn try_connect(path: &Path) -> Result<UnixStream, io::Error> {
    let stream = UnixStream::connect(path)?;
    if !peer_is_current_user(&stream) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "control socket is owned by another user",
        ));
    }
    Ok(stream)
}

/// Launch the matching OMG `.app` via `/usr/bin/open` when the control socket is not listening.
fn launch_omg_app(opts: &ClientOptions) -> Result<(), String> {
    let channel = detect_channel(opts);
    let bundle_id = bundle_identifier_for_channel(channel);

    // Prefer sibling `.app` if our binary lives inside an OMG bundle matching the target channel.
    if let Ok(exe) = env::current_exe() {
        if let Some(app) = enclosing_app_bundle(&exe) {
            let app_channel = read_bundle_identifier(&app)
                .as_deref()
                .and_then(channel_for_bundle_identifier);
            if app_channel == Some(channel) {
                let status = Command::new("/usr/bin/open")
                    .arg(&app)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map_err(|e| format!("failed to launch {}: {e}", app.display()))?;
                if status.success() {
                    return Ok(());
                }
            }
        }
    }

    let status = Command::new("/usr/bin/open")
        .args(["-b", bundle_id])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("failed to launch {bundle_id}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("could not launch OMG ({bundle_id})"))
    }
}

pub fn connect(opts: &ClientOptions, allow_launch: bool) -> Result<UnixStream, TransportError> {
    let path = resolve_socket_path(opts);
    if let Ok(stream) = try_connect(&path) {
        return Ok(stream);
    }

    let explicit_socket =
        opts.socket_override.is_some() || non_empty_env("OMG_CONTROL_SOCKET").is_some();
    if !allow_launch || opts.no_launch || explicit_socket {
        return Err(TransportError::Unavailable(format!(
            "OMG is not running, or its control socket is unavailable ({})",
            path.display()
        )));
    }

    if let Err(err) = launch_omg_app(opts) {
        return Err(TransportError::Unavailable(format!(
            "OMG is not running ({err}); control socket unavailable ({})",
            path.display()
        )));
    }

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        if let Ok(stream) = try_connect(&path) {
            return Ok(stream);
        }
    }

    Err(TransportError::Unavailable(format!(
        "OMG did not start its control socket in time ({})",
        path.display()
    )))
}

fn read_frame_line(reader: &mut BufReader<UnixStream>) -> Result<Option<String>, TransportError> {
    let mut buf = Vec::new();
    let mut total = 0usize;
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| TransportError::Io(format!("read failed: {e}")))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if total + pos > MAX_FRAME_BYTES {
                return Err(TransportError::Protocol(format!(
                    "response frame exceeded {} byte limit",
                    MAX_FRAME_BYTES
                )));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if total + len > MAX_FRAME_BYTES {
            return Err(TransportError::Protocol(format!(
                "response frame exceeded {} byte limit",
                MAX_FRAME_BYTES
            )));
        }
        buf.extend_from_slice(available);
        total += len;
        reader.consume(len);
    }
    let line = String::from_utf8(buf)
        .map_err(|e| TransportError::Protocol(format!("invalid UTF-8 frame: {e}")))?;
    Ok(Some(line))
}

pub fn call(
    opts: &ClientOptions,
    method: &str,
    params: Option<Value>,
    allow_launch: bool,
) -> Result<Value, TransportError> {
    let mut stream = connect(opts, allow_launch)?;
    let req = RpcRequest::new(1, method, params);
    let line = req.encode_line().map_err(TransportError::Protocol)?;
    stream
        .write_all(&line)
        .map_err(|e| TransportError::Io(format!("write failed: {e}")))?;
    let mut reader = BufReader::new(stream);
    let Some(raw) = read_frame_line(&mut reader)? else {
        return Err(TransportError::Io(
            "OMG closed the control connection before answering".to_owned(),
        ));
    };
    let resp: RpcResponse = serde_json::from_str(&raw)
        .map_err(|e| TransportError::Protocol(format!("invalid JSON-RPC response: {e}")))?;
    if let Some(err) = resp.error {
        return Err(TransportError::Rpc(err));
    }
    Ok(resp.result.unwrap_or(Value::Null))
}

/// Send multiple independent requests concurrently (e.g. `omg edit a b --wait`) and collect all responses.
pub fn call_batch(
    opts: &ClientOptions,
    requests: Vec<(&str, Option<Value>)>,
    allow_launch: bool,
) -> Result<Vec<Result<Value, TransportError>>, TransportError> {
    let mut streams = Vec::with_capacity(requests.len());
    for (idx, (method, params)) in requests.into_iter().enumerate() {
        let mut stream = connect(opts, allow_launch && idx == 0)?;
        let req = RpcRequest::new((idx + 1) as i64, method, params);
        let line = req.encode_line().map_err(TransportError::Protocol)?;
        stream
            .write_all(&line)
            .map_err(|e| TransportError::Io(format!("write failed: {e}")))?;
        streams.push(stream);
    }

    let mut results = Vec::with_capacity(streams.len());
    for stream in streams {
        let mut reader = BufReader::new(stream);
        match read_frame_line(&mut reader) {
            Ok(Some(raw)) => match serde_json::from_str::<RpcResponse>(&raw) {
                Ok(resp) => {
                    if let Some(err) = resp.error {
                        results.push(Err(TransportError::Rpc(err)));
                    } else {
                        results.push(Ok(resp.result.unwrap_or(Value::Null)));
                    }
                }
                Err(e) => results.push(Err(TransportError::Protocol(format!(
                    "invalid JSON-RPC response: {e}"
                )))),
            },
            Ok(None) => results.push(Err(TransportError::Io(
                "OMG closed the control connection before answering".to_owned(),
            ))),
            Err(e) => results.push(Err(e)),
        }
    }
    Ok(results)
}

/// Subscribe via `pane.events` and invoke `on_event` for each notification until EOF, SIGINT, or callback returns false.
pub fn stream_events<F>(
    opts: &ClientOptions,
    params: Option<Value>,
    allow_launch: bool,
    stop: Arc<AtomicBool>,
    mut on_event: F,
) -> Result<(), TransportError>
where
    F: FnMut(RpcNotification) -> io::Result<bool>,
{
    let mut stream = connect(opts, allow_launch)?;
    let req = RpcRequest::new(1, "pane.events", params);
    let line = req.encode_line().map_err(TransportError::Protocol)?;
    stream
        .write_all(&line)
        .map_err(|e| TransportError::Io(format!("write failed: {e}")))?;

    // Set a short read timeout so we can check the Ctrl-C stop flag promptly.
    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
    let mut reader = BufReader::new(stream);

    // First frame must be the subscription response.
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        match read_frame_line_timeout(&mut reader) {
            Ok(ReadFrame::Line(raw)) => {
                let resp: RpcResponse = serde_json::from_str(&raw).map_err(|e| {
                    TransportError::Protocol(format!("invalid subscribe response: {e}"))
                })?;
                if let Some(err) = resp.error {
                    return Err(TransportError::Rpc(err));
                }
                break;
            }
            Ok(ReadFrame::Timeout) => continue,
            Ok(ReadFrame::Eof) => {
                return Err(TransportError::Io(
                    "OMG closed the control connection before subscribing".to_owned(),
                ));
            }
            Err(e) => return Err(e),
        }
    }

    // Stream notifications.
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        match read_frame_line_timeout(&mut reader) {
            Ok(ReadFrame::Line(raw)) => {
                if raw.trim().is_empty() {
                    continue;
                }
                let notif: RpcNotification = serde_json::from_str(&raw).map_err(|e| {
                    TransportError::Protocol(format!("invalid notification frame: {e}"))
                })?;
                match on_event(notif) {
                    Ok(true) => {}
                    Ok(false) => return Ok(()),
                    Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
                    Err(e) => return Err(TransportError::Io(format!("output failed: {e}"))),
                }
            }
            Ok(ReadFrame::Timeout) => continue,
            Ok(ReadFrame::Eof) => return Ok(()),
            Err(e) => return Err(e),
        }
    }
}

/// Perform Control Plane v2 handshake (`client.hello`) + `events.subscribe` and stream notifications.
#[allow(clippy::too_many_arguments)]
pub fn stream_v2_events<FSnap, FEv>(
    opts: &ClientOptions,
    topics: &[String],
    filter: Option<Value>,
    snapshot: bool,
    allow_launch: bool,
    stop: Arc<AtomicBool>,
    mut on_snapshot: FSnap,
    mut on_event: FEv,
) -> Result<(), TransportError>
where
    FSnap: FnMut(Value) -> io::Result<()>,
    FEv: FnMut(RpcNotification) -> io::Result<bool>,
{
    let mut stream = connect(opts, allow_launch)?;

    // 1. v2 client.hello handshake
    let hello = RpcRequest::new(
        1,
        method::CLIENT_HELLO,
        Some(json!({
            "protocol": { "min": PROTOCOL_VERSION_V2, "max": PROTOCOL_VERSION_V2 },
            "client": {
                "kind": "cli",
                "name": "omg",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": [capability::EVENTS],
            "features": ["cancel"],
        })),
    );
    let hello_line = hello.encode_line().map_err(TransportError::Protocol)?;
    stream
        .write_all(&hello_line)
        .map_err(|e| TransportError::Io(format!("write failed: {e}")))?;

    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
    let mut writer = stream
        .try_clone()
        .map_err(|e| TransportError::Io(format!("clone stream failed: {e}")))?;
    let mut reader = BufReader::new(stream);

    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        match read_frame_line_timeout(&mut reader) {
            Ok(ReadFrame::Line(raw)) => {
                let resp: RpcResponse = serde_json::from_str(&raw).map_err(|e| {
                    TransportError::Protocol(format!("invalid client.hello response: {e}"))
                })?;
                if let Some(err) = resp.error {
                    return Err(TransportError::Rpc(err));
                }
                break;
            }
            Ok(ReadFrame::Timeout) => continue,
            Ok(ReadFrame::Eof) => {
                return Err(TransportError::Io(
                    "OMG closed the control connection during handshake".to_owned(),
                ));
            }
            Err(e) => return Err(e),
        }
    }

    // 2. events.subscribe
    let mut sub_params = serde_json::Map::new();
    sub_params.insert("topics".to_owned(), json!(topics));
    if let Some(f) = filter {
        sub_params.insert("filter".to_owned(), f);
    }
    if snapshot {
        sub_params.insert("snapshot".to_owned(), Value::Bool(true));
    }
    let sub_req = RpcRequest::new(2, method::EVENTS_SUBSCRIBE, Some(Value::Object(sub_params)));
    let sub_line = sub_req.encode_line().map_err(TransportError::Protocol)?;
    writer
        .write_all(&sub_line)
        .map_err(|e| TransportError::Io(format!("write failed: {e}")))?;

    let mut subscription_id: Option<String> = None;
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        match read_frame_line_timeout(&mut reader) {
            Ok(ReadFrame::Line(raw)) => {
                let resp: RpcResponse = serde_json::from_str(&raw).map_err(|e| {
                    TransportError::Protocol(format!("invalid subscribe response: {e}"))
                })?;
                if let Some(err) = resp.error {
                    return Err(TransportError::Rpc(err));
                }
                if let Some(res) = resp.result {
                    subscription_id = res
                        .get("subscription")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if snapshot {
                        if let Some(snap) = res.get("snapshot").cloned() {
                            match on_snapshot(snap) {
                                Ok(()) => {}
                                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
                                Err(e) => {
                                    return Err(TransportError::Io(format!("output failed: {e}")))
                                }
                            }
                        }
                    }
                }
                break;
            }
            Ok(ReadFrame::Timeout) => continue,
            Ok(ReadFrame::Eof) => {
                return Err(TransportError::Io(
                    "OMG closed the control connection before subscribing".to_owned(),
                ));
            }
            Err(e) => return Err(e),
        }
    }

    // 3. Stream notifications until EOF, SIGINT, or callback stop.
    loop {
        if stop.load(Ordering::Relaxed) {
            if let Some(sub_id) = subscription_id {
                let unsub = RpcRequest::new(
                    3,
                    method::EVENTS_UNSUBSCRIBE,
                    Some(json!({ "subscription": sub_id })),
                );
                if let Ok(line) = unsub.encode_line() {
                    let _ = writer.write_all(&line);
                }
            }
            return Ok(());
        }
        match read_frame_line_timeout(&mut reader) {
            Ok(ReadFrame::Line(raw)) => {
                if raw.trim().is_empty() {
                    continue;
                }
                let notif: RpcNotification = serde_json::from_str(&raw).map_err(|e| {
                    TransportError::Protocol(format!("invalid notification frame: {e}"))
                })?;
                match on_event(notif) {
                    Ok(true) => {}
                    Ok(false) => return Ok(()),
                    Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
                    Err(e) => return Err(TransportError::Io(format!("output failed: {e}"))),
                }
            }
            Ok(ReadFrame::Timeout) => continue,
            Ok(ReadFrame::Eof) => return Ok(()),
            Err(e) => return Err(e),
        }
    }
}

enum ReadFrame {
    Line(String),
    Timeout,
    Eof,
}

fn read_frame_line_timeout(
    reader: &mut BufReader<UnixStream>,
) -> Result<ReadFrame, TransportError> {
    let mut buf = Vec::new();
    let mut total = 0usize;
    loop {
        match reader.fill_buf() {
            Ok(available) => {
                if available.is_empty() {
                    if buf.is_empty() {
                        return Ok(ReadFrame::Eof);
                    }
                    break;
                }
                if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                    if total + pos > MAX_FRAME_BYTES {
                        return Err(TransportError::Protocol(format!(
                            "notification frame exceeded {} byte limit",
                            MAX_FRAME_BYTES
                        )));
                    }
                    buf.extend_from_slice(&available[..pos]);
                    reader.consume(pos + 1);
                    break;
                }
                let len = available.len();
                if total + len > MAX_FRAME_BYTES {
                    return Err(TransportError::Protocol(format!(
                        "notification frame exceeded {} byte limit",
                        MAX_FRAME_BYTES
                    )));
                }
                buf.extend_from_slice(available);
                total += len;
                reader.consume(len);
            }
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut =>
            {
                if buf.is_empty() {
                    return Ok(ReadFrame::Timeout);
                }
                // Partial line already buffered; keep waiting.
                continue;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                if buf.is_empty() {
                    return Ok(ReadFrame::Timeout);
                }
                continue;
            }
            Err(e) => return Err(TransportError::Io(format!("read failed: {e}"))),
        }
    }
    let line = String::from_utf8(buf)
        .map_err(|e| TransportError::Protocol(format!("invalid UTF-8 frame: {e}")))?;
    Ok(ReadFrame::Line(line))
}
