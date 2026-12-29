//! A Rex-compatible control endpoint for the Nex server.
//!
//! Rex clients speak JSON over a WebSocket at `/api/control` with the
//! `rex.control.v1` subprotocol. This module maps Rex sessions, windows and
//! blocks onto Nex sessions, tabs and panes, and maps the CLI-verified
//! method subset onto the existing server state. The existing Nex
//! protocol is unchanged; both clients can share the same sessions.

use super::{Client, EmuCmd, Frame, FrameTx, Pane, Session, Size, State, apply_size, random_uuid};
use crate::emu::TextFormat;
use crate::layout::{self, Rect};
use crate::proto::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, channel, sync_channel};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const PROTOCOL: &str = "rex.control.v1";
const API_REVISION: u32 = 37;
const MAX_MESSAGE: usize = 1024 * 1024;
const OUT_QUEUE: usize = 64;
const DATA_QUEUE: usize = 256;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// What a started Rex listener exposes.
pub(crate) struct Started {
    pub endpoints: Vec<String>,
    pub socket_paths: Vec<PathBuf>,
}

struct Conn {
    id: String,
    tx: SyncSender<Out>,
    seq: AtomicU64,
    attached: Mutex<HashSet<SessionId>>,
}

enum Out {
    Text(String),
    Binary(Vec<u8>),
    Pong(Vec<u8>),
    Close(u16),
    CloseReason(u16, String),
}

struct Ticket {
    session: SessionId,
    block: PaneId,
    subprotocol: Option<String>,
    expires: Instant,
}

struct Runtime {
    state: Arc<Mutex<State>>,
    conns: Mutex<HashMap<String, Arc<Conn>>>,
    instance_id: String,
    host_id: String,
    started_at: u64,
    listeners: Mutex<Vec<Value>>,
    tickets: Mutex<HashMap<[u8; 16], Ticket>>,
    open: Mutex<HashMap<u64, OpenStream>>,
    next_conn: AtomicU64,
}

/// Starts the configured Rex control listeners.
pub(crate) fn start(
    state: &Arc<Mutex<State>>,
    listens: &[String],
    allow_anonymous: bool,
    stop: Arc<AtomicBool>,
) -> io::Result<Started> {
    if listens.is_empty() {
        return Ok(Started { endpoints: Vec::new(), socket_paths: Vec::new() });
    }
    let runtime = Arc::new(Runtime {
        state: state.clone(),
        conns: Mutex::new(HashMap::new()),
        instance_id: random_uuid(),
        host_id: random_uuid(),
        started_at: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        listeners: Mutex::new(Vec::new()),
        tickets: Mutex::new(HashMap::new()),
        open: Mutex::new(HashMap::new()),
        next_conn: AtomicU64::new(0),
    });
    let mut endpoints = Vec::new();
    let mut socket_paths = Vec::new();
    let mut listener_info = Vec::new();
    for (index, spec) in listens.iter().enumerate() {
        if let Some(path) = spec.strip_prefix("unix://") {
            #[cfg(unix)]
            {
                let path = crate::paths::from_start_folder(path);
                let listener = bind_unix(&path)?;
                set_socket_mode(&path, 0o600)?;
                endpoints.push(format!("unix://{}", path.display()));
                socket_paths.push(path.clone());
                listener_info.push(json!({
                    "endpoint": format!("unix://{}", path.display()),
                    "addresses": [path.display().to_string()],
                    "transport": "unix",
                    "admission": "peer_credentials",
                    "primary": index == 0,
                }));
                let rt = runtime.clone();
                let stop = stop.clone();
                thread::Builder::new().name("rex-accept".into()).spawn(move || {
                    listener.set_nonblocking(true).ok();
                    loop {
                        if stop.load(Ordering::SeqCst) {
                            break;
                        }
                        match listener.accept() {
                            Ok((stream, _)) => {
                                let conn_rt = rt.clone();
                                let id = conn_rt.next_conn.fetch_add(1, Ordering::SeqCst);
                                if let Ok(dup) = stream.try_clone() {
                                    conn_rt.open.lock().insert(id, OpenStream::Unix(dup));
                                }
                                let _ = thread::Builder::new().name("rex-conn".into()).spawn(move || {
                                    serve_unix(conn_rt.clone(), stream);
                                    conn_rt.open.lock().remove(&id);
                                });
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                    if stop.load(Ordering::SeqCst) {
                        rt.close_open();
                    }
                })?;
            }
            #[cfg(not(unix))]
            {
                let _ = (path, index);
                return Err(io::Error::new(io::ErrorKind::Unsupported, "unix sockets are not supported on this platform"));
            }
        } else {
            let addr = resolve_listen(spec)?;
            if !addr.ip().is_loopback() && !allow_anonymous {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "refusing to listen for Rex clients on non-loopback {addr}: Rex has no transport authentication; pass --rex-allow-anonymous to allow it"
                    ),
                ));
            }
            let listener = TcpListener::bind(addr)?;
            let local = listener.local_addr()?;
            endpoints.push(local.to_string());
            listener_info.push(json!({
                "endpoint": local.to_string(),
                "addresses": [local.to_string()],
                "transport": "tcp",
                "admission": if local.ip().is_loopback() { "loopback" } else { "anonymous" },
                "primary": index == 0,
            }));
            let rt = runtime.clone();
            let stop = stop.clone();
            thread::Builder::new().name("rex-accept".into()).spawn(move || {
                listener.set_nonblocking(true).ok();
                loop {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let conn_rt = rt.clone();
                            let id = conn_rt.next_conn.fetch_add(1, Ordering::SeqCst);
                            if let Ok(dup) = stream.try_clone() {
                                conn_rt.open.lock().insert(id, OpenStream::Tcp(dup));
                            }
                            let _ = thread::Builder::new().name("rex-conn".into()).spawn(move || {
                                serve_tcp(conn_rt.clone(), stream);
                                conn_rt.open.lock().remove(&id);
                            });
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
                if stop.load(Ordering::SeqCst) {
                    rt.close_open();
                }
            })?;
        }
    }
    *runtime.listeners.lock() = listener_info;
    Ok(Started { endpoints, socket_paths })
}

fn resolve_listen(spec: &str) -> io::Result<SocketAddr> {
    spec.to_socket_addrs()?.next().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no address"))
}

#[cfg(unix)]
fn bind_unix(path: &std::path::Path) -> io::Result<std::os::unix::net::UnixListener> {
    use std::os::unix::fs::FileTypeExt;
    use std::os::unix::net::UnixListener;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.file_type().is_socket() {
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, format!("{} exists and is not a socket", path.display())));
        }
        if std::os::unix::net::UnixStream::connect(path).is_ok() {
            return Err(io::Error::new(io::ErrorKind::AddrInUse, format!("{} is already in use", path.display())));
        }
        let _ = std::fs::remove_file(path);
    }
    UnixListener::bind(path)
}

#[cfg(unix)]
fn set_socket_mode(path: &std::path::Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(unix)]
fn same_user(stream: &std::os::unix::net::UnixStream) -> bool {
    use std::os::fd::AsRawFd;
    let fd = stream.as_raw_fd();
    let my_uid = unsafe { libc::geteuid() };
    #[cfg(target_os = "macos")]
    {
        let mut uid: libc::uid_t = 0;
        let mut gid: libc::gid_t = 0;
        let ok = unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } == 0;
        ok && uid == my_uid
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let ok = unsafe {
            libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut cred as *mut libc::ucred).cast(), &mut len)
        } == 0;
        ok && cred.uid == my_uid
    }
}

trait RexStream: Read + Write + Send + 'static {
    fn dup(&self) -> io::Result<Self>
    where
        Self: Sized;
    fn shutdown_both(&self);
    fn set_timeout(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()>;
}

impl RexStream for TcpStream {
    fn dup(&self) -> io::Result<Self> {
        self.try_clone()
    }

    fn shutdown_both(&self) {
        let _ = self.shutdown(std::net::Shutdown::Both);
    }

    fn set_timeout(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()> {
        self.set_read_timeout(read)?;
        self.set_write_timeout(write)
    }
}

#[cfg(unix)]
impl RexStream for std::os::unix::net::UnixStream {
    fn dup(&self) -> io::Result<Self> {
        self.try_clone()
    }

    fn shutdown_both(&self) {
        let _ = self.shutdown(std::net::Shutdown::Both);
    }

    fn set_timeout(&self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()> {
        self.set_read_timeout(read)?;
        self.set_write_timeout(write)
    }
}

enum OpenStream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
}

impl OpenStream {
    fn shutdown(&self) {
        match self {
            Self::Tcp(stream) => {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
            #[cfg(unix)]
            Self::Unix(stream) => {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }
}

#[cfg(unix)]
fn serve_unix(rt: Arc<Runtime>, stream: std::os::unix::net::UnixStream) {
    let _ = stream.set_nonblocking(false);
    if !same_user(&stream) {
        let mut s = stream;
        let _ = s.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let _ = stream.set_timeout(Some(HANDSHAKE_TIMEOUT), Some(WRITE_TIMEOUT));
    let Ok(reader_stream) = stream.try_clone() else { return };
    serve_io(rt, BufReader::new(reader_stream), stream, false);
}

fn serve_tcp(rt: Arc<Runtime>, stream: TcpStream) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_timeout(Some(HANDSHAKE_TIMEOUT), Some(WRITE_TIMEOUT));
    let Ok(reader_stream) = stream.try_clone() else { return };
    serve_io(rt, BufReader::new(reader_stream), stream, true);
}

fn serve_io<S: RexStream>(rt: Arc<Runtime>, mut reader: BufReader<S>, mut writer: S, tcp: bool) {
    let mut request = Vec::new();
    match read_http_head(&mut reader, &mut request) {
        Ok(true) => {}
        _ => return,
    }
    let text = String::from_utf8_lossy(&request);
    let mut lines = text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    if method != "GET" {
        let _ = writer.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let wanted = match path {
        "/api/control" => PROTOCOL,
        "/api/data" => "rex.data.terminal.v1",
        _ => {
            let _ = writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
            return;
        }
    };
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    // Browsers attach Origin to WebSocket upgrades, so any page could
    // drive the loopback listener. Native Rex clients do not send it;
    // Unix peers already pass the uid check.
    if tcp && headers.contains_key("origin") {
        let _ = writer.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let key = headers.get("sec-websocket-key").cloned().unwrap_or_default();
    let protocols = headers.get("sec-websocket-protocol").cloned().unwrap_or_default();
    if key.is_empty() || !protocols.split(',').any(|p| p.trim() == wanted) {
        let response = format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nSec-WebSocket-Protocol: {wanted}\r\n\r\n"
        );
        let _ = writer.write_all(response.as_bytes());
        return;
    }
    let accept = ws_accept(&key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSec-WebSocket-Protocol: {wanted}\r\n\r\n"
    );
    if writer.write_all(response.as_bytes()).is_err() {
        return;
    }
    let _ = writer.flush();
    // The handshake has a read timeout; established connections stay open
    // while idle. A write timeout stops a non-reading peer from blocking
    // the writer thread forever.
    let _ = writer.set_timeout(None, Some(WRITE_TIMEOUT));

    let (tx, rx) = sync_channel::<Out>(OUT_QUEUE);
    let writer_thread = thread::Builder::new().name("rex-writer".into()).spawn(move || {
        while let Ok(msg) = rx.recv() {
            let ok = match msg {
                Out::Text(text) => write_ws_frame(&mut writer, 1, text.as_bytes()).is_ok(),
                Out::Binary(data) => write_ws_frame(&mut writer, 2, &data).is_ok(),
                Out::Pong(data) => write_ws_frame(&mut writer, 10, &data).is_ok(),
                Out::Close(code) => {
                    let _ = write_ws_frame(&mut writer, 8, &code.to_be_bytes());
                    false
                }
                Out::CloseReason(code, reason) => {
                    let mut payload = code.to_be_bytes().to_vec();
                    payload.extend_from_slice(reason.as_bytes());
                    let _ = write_ws_frame(&mut writer, 8, &payload);
                    false
                }
            };
            let _ = writer.flush();
            if !ok {
                break;
            }
        }
        // Wake the reader thread when the writer stops first.
        writer.shutdown_both();
    });
    let tx_ok = tx.clone();
    if path == "/api/data" {
        run_data_connection(rt, &mut reader, &tx_ok);
    } else {
        run_connection(rt, &mut reader, &tx_ok);
    }
    let _ = tx.try_send(Out::Close(1000));
    drop(tx);
    if let Ok(handle) = writer_thread {
        let _ = handle.join();
    }
}

fn read_http_head<R: Read>(reader: &mut BufReader<R>, out: &mut Vec<u8>) -> io::Result<bool> {
    loop {
        let mut buf = [0u8; 1];
        match reader.read(&mut buf) {
            Ok(0) => return Ok(false),
            Ok(_) => {
                out.push(buf[0]);
                if out.len() > 16 * 1024 {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "request head too large"));
                }
                if out.ends_with(b"\r\n\r\n") {
                    return Ok(true);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

fn run_connection<S: RexStream>(rt: Arc<Runtime>, reader: &mut BufReader<S>, tx: &SyncSender<Out>) {
    let mut conn: Option<Arc<Conn>> = None;
    loop {
        let text = match read_ws_message(reader, tx) {
            Ok(Some(text)) => text,
            Ok(None) => break,
            Err(e) => {
                if e.kind() == io::ErrorKind::InvalidData {
                    let _ = tx.try_send(Out::Close(1009));
                }
                break;
            }
        };
        let value: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => {
                let _ = tx.try_send(Out::Close(1008));
                break;
            }
        };
        match value.get("type").and_then(Value::as_str) {
            Some("hello") => {
                if conn.is_some() {
                    continue;
                }
                let id = format!("client:{}", random_uuid());
                let c = Arc::new(Conn {
                    id: id.clone(),
                    tx: tx.clone(),
                    seq: AtomicU64::new(0),
                    attached: Mutex::new(HashSet::new()),
                });
                rt.conns.lock().insert(id.clone(), c.clone());
                let welcome = json!({
                    "type": "welcome",
                    "protocol": PROTOCOL,
                    "limits": { "max_message_bytes": MAX_MESSAGE },
                    "client": { "id": id, "reconnect_token": random_token(16) },
                    "api_revision": API_REVISION,
                    "api_server_revision": API_REVISION,
                });
                let _ = tx.try_send(Out::Text(welcome.to_string()));
                conn = Some(c);
            }
            Some("request") => {
                let Some(c) = conn.as_ref() else {
                    let _ = tx.try_send(Out::Close(1008));
                    break;
                };
                let req_id = value.get("id").cloned().unwrap_or(Value::Null);
                let method = value.get("method").and_then(Value::as_str).unwrap_or("");
                let payload = value.get("payload").cloned().unwrap_or(Value::Null);
                let seq = c.seq.load(Ordering::SeqCst);
                let response = match handle_request(&rt, c, method, payload) {
                    Ok(payload) => json!({ "type": "response", "id": req_id, "seq": seq, "payload": payload }),
                    Err(err) => json!({ "type": "response", "id": req_id, "seq": seq, "error": err.to_json() }),
                };
                let _ = tx.try_send(Out::Text(response.to_string()));
            }
            _ => {
                let _ = tx.try_send(Out::Close(1008));
                break;
            }
        }
    }
    if let Some(c) = conn {
        rt.conns.lock().remove(&c.id);
    }
}

fn reject_data(tx: &SyncSender<Out>, reason: u8) {
    let _ = tx.try_send(Out::Binary(vec![0x82, reason]));
    let _ = tx.try_send(Out::CloseReason(1008, "data handshake rejected".into()));
}

fn read_ws_raw<R: Read>(reader: &mut R, tx: &SyncSender<Out>) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut message: Option<(u8, Vec<u8>)> = None;
    loop {
        let Some((fin, opcode, payload)) = read_ws_frame(reader)? else {
            return Ok(None);
        };
        match opcode {
            8 => return Ok(None),
            9 => {
                let _ = tx.try_send(Out::Pong(payload));
            }
            10 => {}
            1 | 2 => {
                if message.is_some() {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected data frame"));
                }
                if fin {
                    return Ok(Some((opcode, payload)));
                }
                message = Some((opcode, payload));
            }
            0 => {
                let Some((_, buf)) = message.as_mut() else {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected continuation"));
                };
                if buf.len() + payload.len() > MAX_MESSAGE {
                    let _ = tx.try_send(Out::Close(1009));
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
                }
                buf.extend_from_slice(&payload);
                if fin {
                    return Ok(message.take());
                }
            }
            _ => {
                let _ = tx.try_send(Out::Close(1002));
                return Err(io::Error::new(io::ErrorKind::InvalidData, "unknown opcode"));
            }
        }
    }
}

fn send_stream_bytes(tx: &SyncSender<Out>, data: &[u8]) -> bool {
    for chunk in data.chunks(64 * 1024) {
        // Blocking on the bounded queue keeps a snapshot burst whole.
        // The writer's timeout closes a reader that stops draining.
        if tx.send(Out::Binary(chunk.to_vec())).is_err() {
            return false;
        }
    }
    true
}

fn send_apc(tx: &SyncSender<Out>, nonce: u64, message: &Value) -> bool {
    let text = format!("\x1b_rex1;{nonce};{message}\x1b\\");
    tx.send(Out::Binary(text.into_bytes())).is_ok()
}

fn resize_apc(cols: u16, rows: u16) -> Value {
    json!({
        "type": "resize",
        "cols": cols,
        "rows": rows,
        "cell_width_px": 0,
        "cell_height_px": 0,
        "owner": null,
    })
}

fn theme_apc() -> Value {
    let palette = [
        (0, "3F454F"), (1, "FF5657"), (2, "00BE19"), (3, "D68C00"),
        (4, "3499FF"), (5, "B276FF"), (6, "00C6D3"), (7, "A7B1BC"),
        (8, "6B7380"), (9, "FF7B7C"), (10, "3DDC4F"), (11, "F2A92A"),
        (12, "62B2FF"), (13, "C89BFF"), (14, "3CDDE8"), (15, "E1EAF1"),
    ];
    let palette: Vec<String> = palette.iter().map(|(i, c)| format!("{i}={c}")).collect();
    json!({
        "type": "theme",
        "foreground": "E1EAF1",
        "background": "0F1217",
        "cursor": "006FFF",
        "palette": palette,
        "scheme": "dark",
    })
}

fn run_data_connection<S: RexStream>(rt: Arc<Runtime>, reader: &mut BufReader<S>, tx: &SyncSender<Out>) {
    let (opcode, payload) = match read_ws_raw(reader, tx) {
        Ok(Some(msg)) => msg,
        _ => return,
    };
    if opcode != 2 || payload.len() < 17 || payload[0] != 0x01 {
        reject_data(tx, 0x05);
        return;
    }
    let mut ticket_bytes = [0u8; 16];
    ticket_bytes.copy_from_slice(&payload[1..17]);
    let Some(ticket) = rt.tickets.lock().remove(&ticket_bytes) else {
        reject_data(tx, 0x01);
        return;
    };
    if ticket.expires < Instant::now() {
        reject_data(tx, 0x01);
        return;
    }
    if let Some(sub) = &ticket.subprotocol
        && sub != "rex.data.terminal.v1"
    {
        reject_data(tx, 0x07);
        return;
    }
    let overflow = Arc::new(AtomicBool::new(false));
    let (frame_tx, frame_rx) = sync_channel::<Frame>(DATA_QUEUE);
    let client_id = {
        let mut st = rt.state.lock();
        if !st.sessions.iter().any(|s| s.id == ticket.session) {
            drop(st);
            reject_data(tx, 0x01);
            return;
        }
        if !st.panes.contains_key(&ticket.block) {
            drop(st);
            reject_data(tx, 0x03);
            return;
        }
        let cid = st.id();
        st.clients.insert(cid, Client { name: "rex-data".into(), tx: FrameTx::Bounded(frame_tx, overflow.clone()), protocol: PROTOCOL_VERSION });
        st.attach(cid, ticket.block);
        cid
    };
    let mut token = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut token);
    let mut nonce_bytes = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut nonce_bytes);
    let mut nonce = u64::from_le_bytes(nonce_bytes);
    if nonce == 0 {
        nonce = 1;
    }
    let grace_ms: u32 = 30_000;
    let mut welcome = Vec::with_capacity(32);
    welcome.push(0x81);
    welcome.extend_from_slice(&token);
    welcome.extend_from_slice(&[0, 0, 0]);
    welcome.extend_from_slice(&grace_ms.to_le_bytes());
    welcome.extend_from_slice(&nonce.to_le_bytes());
    let _ = tx.try_send(Out::Binary(welcome));

    let stop = Arc::new(AtomicBool::new(false));
    let relay_stop = stop.clone();
    let relay_tx = tx.clone();
    let stream_dup = reader.get_ref().dup().ok();
    let relay = thread::Builder::new().name("rex-data".into()).spawn(move || {
        let mut sent_theme = false;
        while !relay_stop.load(Ordering::SeqCst) {
            if overflow.load(Ordering::SeqCst) {
                if let Some(stream) = &stream_dup {
                    stream.shutdown_both();
                }
                break;
            }
            let frame = match frame_rx.recv_timeout(Duration::from_millis(100)) {
                Ok(frame) => frame,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            };
            let Ok(Some(msg)) = crate::proto::read_frame::<_, ServerMsg>(&mut &frame[..]) else {
                continue;
            };
            let ok = match msg {
                ServerMsg::Snapshot { data, cols, rows, .. } => {
                    let mut ok = send_stream_bytes(&relay_tx, &data)
                        && send_apc(&relay_tx, nonce, &resize_apc(cols, rows));
                    if ok && !sent_theme {
                        ok = send_apc(&relay_tx, nonce, &theme_apc());
                        sent_theme = ok;
                    }
                    ok
                }
                ServerMsg::Output { data, .. } => send_stream_bytes(&relay_tx, &data),
                ServerMsg::Resized { cols, rows, .. } => send_apc(&relay_tx, nonce, &resize_apc(cols, rows)),
                ServerMsg::Event { event: PaneEvent::Exited { code }, .. } => {
                    send_apc(&relay_tx, nonce, &json!({ "type": "child_exited", "exit_code": code }))
                }
                _ => true,
            };
            if !ok {
                // A slow or stalled reader must not hold memory or the pane.
                if let Some(stream) = &stream_dup {
                    stream.shutdown_both();
                }
                break;
            }
        }
    });

    loop {
        match read_ws_raw(reader, tx) {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(_) => break,
        }
    }
    stop.store(true, Ordering::SeqCst);
    if let Ok(handle) = relay {
        let _ = handle.join();
    }
    let mut st = rt.state.lock();
    st.drop_client(client_id);
}

fn read_ws_message<R: Read>(reader: &mut R, tx: &SyncSender<Out>) -> io::Result<Option<String>> {
    let mut message: Option<Vec<u8>> = None;
    loop {
        let Some((fin, opcode, payload)) = read_ws_frame(reader)? else {
            return Ok(None);
        };
        match opcode {
            8 => return Ok(None),
            9 => {
                let _ = tx.try_send(Out::Pong(payload));
            }
            10 => {}
            1 | 2 => {
                if message.is_some() {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected data frame"));
                }
                if payload.len() > MAX_MESSAGE {
                    let _ = tx.try_send(Out::Close(1009));
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
                }
                let mut buf = payload;
                if fin {
                    return frame_text(opcode, buf);
                }
                message = Some(std::mem::take(&mut buf));
            }
            0 => {
                let Some(buf) = message.as_mut() else {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected continuation"));
                };
                if buf.len() + payload.len() > MAX_MESSAGE {
                    let _ = tx.try_send(Out::Close(1009));
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
                }
                buf.extend_from_slice(&payload);
                if fin {
                    let buf = message.take().unwrap_or_default();
                    return frame_text(1, buf);
                }
            }
            _ => {
                let _ = tx.try_send(Out::Close(1002));
                return Err(io::Error::new(io::ErrorKind::InvalidData, "unknown opcode"));
            }
        }
    }
}

fn frame_text(opcode: u8, data: Vec<u8>) -> io::Result<Option<String>> {
    if opcode == 2 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "binary frames are not supported"));
    }
    String::from_utf8(data)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn read_ws_frame<R: Read>(reader: &mut R) -> io::Result<Option<(bool, u8, Vec<u8>)>> {
    let mut head = [0u8; 2];
    match reader.read_exact(&mut head) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let fin = head[0] & 0x80 != 0;
    if head[0] & 0x70 != 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "extensions were not negotiated"));
    }
    let opcode = head[0] & 0x0f;
    if head[1] & 0x80 == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "client frames must be masked"));
    }
    let mut len = u64::from(head[1] & 0x7f);
    if len == 126 {
        let mut b = [0u8; 2];
        reader.read_exact(&mut b)?;
        len = u64::from(u16::from_be_bytes(b));
    } else if len == 127 {
        let mut b = [0u8; 8];
        reader.read_exact(&mut b)?;
        len = u64::from_be_bytes(b);
    }
    if (opcode & 0x08 != 0 && len > 125) || len > MAX_MESSAGE as u64 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut mask = [0u8; 4];
    reader.read_exact(&mut mask)?;
    let mut data = vec![0u8; len as usize];
    reader.read_exact(&mut data)?;
    for (i, b) in data.iter_mut().enumerate() {
        *b ^= mask[i % 4];
    }
    Ok(Some((fin, opcode, data)))
}

fn write_ws_frame<W: Write>(w: &mut W, opcode: u8, data: &[u8]) -> io::Result<()> {
    let mut head = Vec::with_capacity(10);
    head.push(0x80 | opcode);
    let len = data.len();
    if len < 126 {
        head.push(len as u8);
    } else if len <= u16::MAX as usize {
        head.push(126);
        head.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        head.push(127);
        head.extend_from_slice(&(len as u64).to_be_bytes());
    }
    w.write_all(&head)?;
    w.write_all(data)
}

fn ws_accept(key: &str) -> String {
    let mut input = Vec::with_capacity(key.len() + 36);
    input.extend_from_slice(key.as_bytes());
    input.extend_from_slice(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64_encode(&sha1(&input))
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn base64url_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

fn random_token(bytes: usize) -> String {
    use rand::RngCore;
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut b = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut b);
    b.into_iter().map(|x| ALPHABET[x as usize & 63] as char).collect()
}

fn id_of(prefix: &str, n: u64) -> String {
    format!("{prefix}:00000000-0000-4000-8000-{n:012x}")
}

fn parse_id(prefix: &str, s: &str) -> Option<u64> {
    let rest = s.strip_prefix(prefix)?.strip_prefix(':')?;
    if rest.len() != 36 {
        return None;
    }
    let bytes = rest.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if [8, 13, 18, 23].contains(&i) {
            if *b != b'-' {
                return None;
            }
        } else if !(*b as char).is_ascii_hexdigit() {
            return None;
        }
    }
    u64::from_str_radix(&rest[24..], 16).ok()
}

fn split_id(tab: TabId, a: PaneId, b: PaneId) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for byte in tab.to_le_bytes().into_iter().chain(a.to_le_bytes()).chain(b.to_le_bytes()) {
        h ^= u64::from(byte);
        h = h.wrapping_mul(0x100000001b3);
    }
    id_of("split", h & 0xffff_ffff_ffff)
}

fn rfc3339(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let tod = secs % 86400;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", tod / 3600, (tod % 3600) / 60, tod % 60)
}

struct RexError {
    code: &'static str,
    message: String,
    status: u16,
}

impl RexError {
    fn to_json(&self) -> Value {
        json!({ "code": self.code, "message": self.message, "status": self.status })
    }
}

fn bad_request(message: impl Into<String>) -> RexError {
    RexError { code: "bad_request", message: message.into(), status: 400 }
}

fn not_found(message: impl Into<String>) -> RexError {
    RexError { code: "not_found", message: message.into(), status: 404 }
}

fn session_not_found(session: SessionId) -> RexError {
    RexError {
        code: "session_not_found",
        message: format!("session {} not found", id_of("session", session)),
        status: 404,
    }
}

fn method_not_found(method: &str) -> RexError {
    RexError {
        code: "method_not_found",
        message: format!("no handler for method \"{method}\""),
        status: 404,
    }
}

fn conflict(message: impl Into<String>) -> RexError {
    RexError { code: "conflict", message: message.into(), status: 409 }
}

fn internal(message: impl Into<String>) -> RexError {
    RexError { code: "internal", message: message.into(), status: 500 }
}

fn handle_request(rt: &Arc<Runtime>, conn: &Arc<Conn>, method: &str, payload: Value) -> Result<Value, RexError> {
    if method == "block.method" {
        return handle_block_method(rt, conn, payload);
    }
    let result = {
        let mut st = rt.state.lock();
        let result = handle_locked(rt, conn, &mut st, method, &payload);
        #[cfg(unix)]
        if matches!(method, "session.destroy" | "block.close")
            && let Some(store) = &st.recovery
        {
            let flush = store.barrier();
            drop(st);
            flush();
        }
        result
    };
    let (value, event) = result?;
    if let Some((session, event)) = event {
        rt.broadcast_event(session, event);
    }
    Ok(value)
}

fn handle_locked(
    rt: &Arc<Runtime>,
    conn: &Arc<Conn>,
    st: &mut State,
    method: &str,
    payload: &Value,
) -> Result<(Value, Option<(SessionId, Value)>), RexError> {
    let obj = payload.as_object();
    match method {
        "server.status" => Ok((server_status(rt, st), None)),
        // Nex's own: whether a block's program runs, ended (with its exit
        // code, kept a while after its pane closed) or is unknown, and
        // where it is. `rex wait` and `rex whoami` use it.
        "nex.block_status" => {
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            let place = st.sessions.iter().find_map(|s| {
                s.tabs
                    .iter()
                    .find(|t| t.holds(bid))
                    .map(|t| (s.id, Some(t.id)))
                    .or_else(|| s.hidden.contains(&bid).then_some((s.id, None)))
            });
            let mut value = json!({ "block_id": id_of("block", bid) });
            if let Some((sid, tid)) = place {
                value["session_id"] = json!(id_of("session", sid));
                if let Some(tid) = tid {
                    value["window_id"] = json!(id_of("window", tid));
                }
            }
            match (st.panes.get(&bid), st.exit_code(bid)) {
                (Some(p), _) if p.info.exited.is_none() => value["state"] = json!("running"),
                (_, Some(code)) => {
                    value["state"] = json!("exited");
                    value["exit_code"] = json!(code);
                }
                (Some(p), None) => {
                    value["state"] = json!("exited");
                    value["exit_code"] = json!(p.info.exited);
                }
                (None, None) => value["state"] = json!("unknown"),
            }
            Ok((value, None))
        }
        "server.version" => Ok((
            json!({
                "rex_version": super::VERSION,
                "platform": format!("{}_{}", std::env::consts::OS, std::env::consts::ARCH),
                "commit": "",
                "built_at": "",
                "dirty": false,
                "api_revision": API_REVISION,
            }),
            None,
        )),
        "session.list" => {
            let sessions: Vec<Value> = st
                .sessions
                .iter()
                .map(|s| json!({ "session_id": id_of("session", s.id), "label": s.name }))
                .collect();
            Ok((json!({ "sessions": sessions }), None))
        }
        "session.create" => create_session(rt, st, obj),
        "session.view" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            require_attached(conn, sid)?;
            Ok((build_view(rt, st, sid)?, None))
        }
        "session.attach" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            conn.attached.lock().insert(sid);
            let view = build_view(rt, st, sid)?;
            Ok((json!({ "client_id": conn.id, "view": view }), None))
        }
        "session.detach" => {
            let sid = parse_session_payload(obj)?;
            conn.attached.lock().remove(&sid);
            Ok((json!({}), None))
        }
        "session.attach_all" => {
            let sessions: Vec<Value> = st.sessions.iter().map(session_entry).collect();
            Ok((json!({ "sessions": sessions }), None))
        }
        "session.new_window" => new_window(rt, st, obj),
        "session.new_split" => new_split(rt, st, obj),
        "session.destroy" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            require_attached(conn, sid)?;
            let reply = st.handle(0, Request::CloseSession { session: sid });
            if let Reply::Error(e) = reply {
                return Err(map_state_error(e));
            }
            st.flush_model();
            Ok((json!({}), None))
        }
        "session.set_label" => {
            let sid = parse_session_payload(obj)?;
            let label = payload.get("label").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            find_session(st, sid)?;
            if label.is_empty() {
                return Err(bad_request("a session needs a non-empty label"));
            }
            if let Reply::Error(e) = st.handle(0, Request::RenameSession { session: sid, name: label }) {
                return Err(map_state_error(e));
            }
            st.flush_model();
            Ok((json!({ "revision": revision(st) }), view_event(rt, st, sid)))
        }
        "session.set_window_label" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            let wid = parse_required_id(payload.get("window_id"), "window")?;
            if !session.tabs.iter().any(|t| t.id == wid) {
                return Err(not_found(format!("window {} is not in the session", id_of("window", wid))));
            }
            let label = payload.get("label").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let name = if label.is_empty() { None } else { Some(label) };
            if let Reply::Error(e) = st.handle(0, Request::RenameTab { tab: wid, name }) {
                return Err(map_state_error(e));
            }
            st.flush_model();
            Ok((json!({ "revision": revision(st) }), view_event(rt, st, sid)))
        }
        "session.set_block_label" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            validate_block(st, sid, bid)?;
            let label = payload.get("label").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let name = if label.is_empty() { None } else { Some(label) };
            if let Reply::Error(e) = st.handle(0, Request::RenamePane { pane: bid, name }) {
                return Err(map_state_error(e));
            }
            st.flush_model();
            Ok((json!({ "revision": revision(st) }), view_event(rt, st, sid)))
        }
        "session.describe_block" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            require_attached(conn, sid)?;
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            let block = describe_block(rt, st, sid, bid)?;
            Ok((
                json!({
                    "block": block,
                    "api": block_api(),
                }),
                None,
            ))
        }
        "session.list_blocks" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            require_attached(conn, sid)?;
            let mut blocks = Vec::new();
            for tab in &session.tabs {
                let wid = id_of("window", tab.id);
                let lid = id_of("layer", tab.id);
                for pid in tab.layout.panes() {
                    if let Some(p) = st.panes.get(&pid) {
                        blocks.push(list_block(rt, p, Some(&wid), Some(&lid)));
                    }
                }
            }
            Ok((json!({ "blocks": blocks }), None))
        }
        "block.close" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            let session = find_session(st, sid)?;
            if !session.tabs.iter().any(|t| t.layout.contains(bid)) {
                return Err(not_found(format!("block {} is not in the session", id_of("block", bid))));
            }
            if let Reply::Error(e) = st.handle(0, Request::ClosePane { pane: bid }) {
                return Err(map_state_error(e));
            }
            st.flush_model();
            Ok((
                json!({ "block_id": id_of("block", bid), "revision": revision(st) }),
                view_event(rt, st, sid),
            ))
        }
        "client.key" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            require_attached(conn, sid)?;
            let bid = if payload.get("block_id").is_some_and(|v| !v.is_null()) {
                parse_required_id(payload.get("block_id"), "block")?
            } else {
                session
                    .tabs
                    .iter()
                    .find(|t| t.id == session.active_tab)
                    .map(|t| t.focused)
                    .ok_or_else(|| bad_request("the session has no focused block"))?
            };
            validate_block(st, sid, bid)?;
            let key = payload.get("key").ok_or_else(|| bad_request("key is required"))?;
            let bytes = encode_client_key(key)?;
            if !bytes.is_empty()
                && let Some(pane) = st.panes.get(&bid)
                && !pane.input.send(bytes)
            {
                return Err(conflict("the pane is offline"));
            }
            Ok((json!({ "handled": false }), None))
        }
        "block.event" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            if !session.tabs.iter().any(|t| t.layout.contains(bid)) {
                return Err(not_found(format!("block {} is not in the session", id_of("block", bid))));
            }
            let event = payload.get("event").ok_or_else(|| bad_request("event is required"))?;
            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            let event_payload = event.get("payload").unwrap_or(&Value::Null);
            let bytes = match event_type {
                "focus" | "mouse" | "wheel" => Vec::new(),
                "paste" => {
                    let text = event_payload.get("text").and_then(Value::as_str).ok_or_else(|| bad_request("paste text is required"))?;
                    text.replace("\r\n", "\r").replace('\n', "\r").into_bytes()
                }
                "key" => encode_client_key(event_payload)?,
                other => return Err(bad_request(format!("unknown event type {other}"))),
            };
            if !bytes.is_empty()
                && let Some(pane) = st.panes.get(&bid)
                && !pane.input.send(bytes)
            {
                return Err(conflict("the pane is offline"));
            }
            Ok((json!({}), None))
        }
        "data.connect" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            require_attached(conn, sid)?;
            let bid = parse_required_id(payload.get("block_id"), "block")?;
            validate_block(st, sid, bid)?;
            let data_ref = payload.get("data_ref_id").and_then(Value::as_str).unwrap_or("");
            if data_ref != "terminal" {
                return Err(bad_request(format!("unknown data_ref_id {data_ref}")));
            }
            let subprotocol = payload.get("subprotocol").and_then(Value::as_str).map(str::to_owned);
            if let Some(sub) = &subprotocol
                && sub != "rex.data.terminal.v1"
            {
                return Err(bad_request(format!("unknown subprotocol {sub}")));
            }
            use rand::RngCore;
            let mut bytes = [0u8; 16];
            loop {
                rand::rng().fill_bytes(&mut bytes);
                if bytes.iter().any(|b| *b != 0) {
                    break;
                }
            }
            let ticket = base64url_encode(&bytes);
            let now = Instant::now();
            {
                let mut tickets = rt.tickets.lock();
                tickets.retain(|_, t| t.expires > now);
                tickets.insert(
                    bytes,
                    Ticket {
                        session: sid,
                        block: bid,
                        subprotocol,
                        expires: now + Duration::from_secs(60),
                    },
                );
            }
            Ok((json!({ "ticket": ticket, "expires_in_ms": 60000 }), None))
        }
        "session.own_block" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            require_attached(conn, sid)?;
            let blocks = session_blocks(st, session, payload)?;
            let list: Vec<Value> = blocks
                .into_iter()
                .map(|pid| json!({ "block_id": id_of("block", pid), "owner": conn.id }))
                .collect();
            Ok((json!({ "blocks": list }), None))
        }
        "session.disown_block" => {
            let sid = parse_session_payload(obj)?;
            let session = find_session(st, sid)?;
            require_attached(conn, sid)?;
            let blocks = session_blocks(st, session, payload)?;
            let list: Vec<Value> = blocks.into_iter().map(|pid| json!({ "block_id": id_of("block", pid) })).collect();
            Ok((json!({ "blocks": list }), None))
        }
        "session.list_clients" => {
            let sid = parse_session_payload(obj)?;
            find_session(st, sid)?;
            let clients: Vec<Value> = rt
                .conns
                .lock()
                .values()
                .filter(|c| c.attached.lock().contains(&sid))
                .map(|c| client_entry(rt, c))
                .collect();
            Ok((json!({ "clients": clients }), None))
        }
        "client.list" => {
            let sid_filter = payload
                .get("session_id")
                .and_then(Value::as_str)
                .and_then(|s| parse_id("session", s));
            let clients: Vec<Value> = rt
                .conns
                .lock()
                .values()
                .filter(|c| sid_filter.is_none_or(|sid| c.attached.lock().contains(&sid)))
                .map(|c| client_entry(rt, c))
                .collect();
            Ok((json!({ "clients": clients }), None))
        }
        "target.resolve" => Ok((target_resolve(rt, st, payload)?, None)),
        "target.complete" => Ok((target_complete(st, payload)?, None)),
        "session.bootstrap" => session_bootstrap(rt, conn, st, payload),
        other => Err(method_not_found(other)),
    }
}

fn server_status(rt: &Runtime, st: &State) -> Value {
    let info = &st.info;
    json!({
        "pid": info.pid,
        "instance_id": rt.instance_id,
        "host_id": rt.host_id,
        "started_at": rfc3339(rt.started_at),
        "exit_empty": false,
        "session_count": st.sessions.len(),
        "tailscale": { "state": "disabled", "allow_tailnet_members": false },
        "pairing": { "state": "off" },
        "api_revision": API_REVISION,
        "config": { "generation": 1, "hash": "" },
        "listeners": rt.listeners.lock().clone(),
    })
}

fn session_entry(session: &Session) -> Value {
    json!({ "session_id": id_of("session", session.id), "label": session.name })
}

fn parse_session_payload(obj: Option<&serde_json::Map<String, Value>>) -> Result<SessionId, RexError> {
    let value = obj.and_then(|o| o.get("session_id"));
    parse_required_id(value, "session")
}

fn parse_required_id(value: Option<&Value>, prefix: &str) -> Result<u64, RexError> {
    let text = value
        .and_then(Value::as_str)
        .ok_or_else(|| bad_request(format!("{prefix}_id is required")))?;
    parse_id(prefix, text).ok_or_else(|| bad_request(format!("invalid {prefix} ID: {text}")))
}

fn find_session(st: &State, sid: SessionId) -> Result<&Session, RexError> {
    st.sessions.iter().find(|s| s.id == sid).ok_or_else(|| session_not_found(sid))
}

fn require_attached(conn: &Arc<Conn>, sid: SessionId) -> Result<(), RexError> {
    if conn.attached.lock().contains(&sid) {
        Ok(())
    } else {
        Err(conflict(format!("stream is not attached to session {}", id_of("session", sid))))
    }
}

fn map_state_error(message: String) -> RexError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("no such session") {
        RexError { code: "session_not_found", message, status: 404 }
    } else if lower.contains("no such") || lower.contains("not found") {
        RexError { code: "not_found", message, status: 404 }
    } else {
        bad_request(message)
    }
}

fn revision(st: &State) -> u64 {
    if st.dirty { st.version + 1 } else { st.version }
}

fn view_event(rt: &Arc<Runtime>, st: &State, sid: SessionId) -> Option<(SessionId, Value)> {
    let _ = rt;
    Some((
        sid,
        json!({
            "type": "session_view_changed",
            "payload": { "revision": revision(st) }
        }),
    ))
}

impl Runtime {
    fn close_open(&self) {
        for stream in self.open.lock().values() {
            stream.shutdown();
        }
    }

    fn broadcast_event(&self, session: SessionId, event: Value) {
        let conns: Vec<Arc<Conn>> = self.conns.lock().values().cloned().collect();
        for conn in conns {
            if !conn.attached.lock().contains(&session) {
                continue;
            }
            let seq = conn.seq.fetch_add(1, Ordering::SeqCst) + 1;
            let message = json!({
                "type": "event",
                "seq": seq,
                "payload": {
                    "type": "session_event",
                    "payload": {
                        "session_id": id_of("session", session),
                        "event": event,
                    }
                }
            });
            let _ = conn.tx.try_send(Out::Text(message.to_string()));
        }
    }
}

fn client_entry(rt: &Runtime, conn: &Conn) -> Value {
    #[cfg(unix)]
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    #[cfg(not(unix))]
    let (uid, gid) = (0, 0);
    json!({
        "client_id": conn.id,
        "principal": {
            "kind": "peer",
            "transport": "unix",
            "display": format!("uid {uid}"),
            "uid": uid,
            "gid": gid,
        },
        "info": {
            "kind": "cli",
            "platform": std::env::consts::OS,
            "name": "rex",
            "version": "",
        },
        "connected_at": rfc3339(rt.started_at),
        "connection_state": "connected",
    })
}

struct NewBlock {
    command: Option<Vec<String>>,
    cwd: Option<String>,
    label: Option<String>,
    /// Stay open after the program ends (`rex run --keep-open`).
    keep_open: bool,
}

fn set_keep_open(st: &mut State, pane: PaneId, keep_open: bool) {
    if keep_open && let Some(p) = st.panes.get_mut(&pane) {
        p.keep_open = true;
    }
}

fn parse_block(layout: &Value) -> Result<NewBlock, RexError> {
    let Some(block) = layout.get("block") else {
        if layout.get("split").is_some() {
            return Err(bad_request("split layouts are not supported"));
        }
        return Err(bad_request("layout needs a block"));
    };
    let flavor = block.get("flavor").and_then(Value::as_str).unwrap_or("com.superlogical.terminal.shell");
    if flavor != "com.superlogical.terminal.shell" && flavor != "com.superlogical.terminal" {
        return Err(not_found(format!("no creator provides flavor {flavor}")));
    }
    let options = block.get("options").cloned().unwrap_or(Value::Null);
    let command = options
        .get("command")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect::<Vec<_>>())
        .filter(|items| !items.is_empty());
    let cwd = options.get("cwd").and_then(Value::as_str).map(str::to_owned);
    let label = block.get("label").and_then(Value::as_str).map(str::to_owned);
    let keep_open = options.get("keep_open").and_then(Value::as_bool).unwrap_or(false);
    Ok(NewBlock { command, cwd, label, keep_open })
}

fn create_session(
    _rt: &Arc<Runtime>,
    st: &mut State,
    obj: Option<&serde_json::Map<String, Value>>,
) -> Result<(Value, Option<(SessionId, Value)>), RexError> {
    let label = obj
        .and_then(|o| o.get("label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let windows = obj
        .and_then(|o| o.get("initial_windows"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let first = windows.first().cloned();
    let first_block = match &first {
        Some(w) => {
            let layout = w.get("layout").ok_or_else(|| bad_request("initial window layout is required"))?;
            Some(parse_block(layout)?)
        }
        None => None,
    };
    let (sid, first_tid, first_pane) = if let Some(block) = first_block {
        let (cwd, command, keep_open) = (block.cwd, block.command, block.keep_open);
        let created = st.create_session(label, cwd, command).map_err(map_state_error)?;
        set_keep_open(st, created.2, keep_open);
        created
    } else {
        st.create_session(label, None, None).map_err(map_state_error)?
    };
    if let Some(w) = &first {
        if let Some(name) = parse_block(w.get("layout").unwrap_or(&Value::Null)).ok().and_then(|b| b.label) {
            let _ = st.handle(0, Request::RenamePane { pane: first_pane, name: Some(name) });
        }
        if let Some(wlabel) = w.get("window_label").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            let _ = st.handle(0, Request::RenameTab { tab: first_tid, name: Some(wlabel.to_owned()) });
        }
    }
    let mut initial = vec![json!({
        "window_id": id_of("window", first_tid),
        "block_ids": [id_of("block", first_pane)],
        "revision": st.version + 1,
    })];
    for w in windows.iter().skip(1) {
        let layout = w.get("layout").ok_or_else(|| bad_request("initial window layout is required"))?;
        let block = parse_block(layout)?;
        let command = block.command;
        let cwd = block.cwd;
        let label = block.label;
        let reply = st.handle(0, Request::NewTab { session: sid, cwd, after: None, command });
        let Reply::Tab(tid, pane) = reply else {
            return match reply {
                Reply::Error(e) => Err(map_state_error(e)),
                _ => Err(internal("new tab failed")),
            };
        };
        set_keep_open(st, pane, block.keep_open);
        if let Some(name) = label {
            let _ = st.handle(0, Request::RenamePane { pane, name: Some(name) });
        }
        if let Some(wlabel) = w.get("window_label").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            let _ = st.handle(0, Request::RenameTab { tab: tid, name: Some(wlabel.to_owned()) });
        }
        initial.push(json!({
            "window_id": id_of("window", tid),
            "block_ids": [id_of("block", pane)],
            "revision": st.version + 1 + initial.len() as u64,
        }));
    }
    st.flush_model();
    Ok((
        json!({ "session_id": id_of("session", sid), "initial_windows": initial }),
        Some((sid, json!({ "type": "session_view_changed", "payload": { "revision": revision(st) } }))),
    ))
}

fn new_window(
    rt: &Arc<Runtime>,
    st: &mut State,
    obj: Option<&serde_json::Map<String, Value>>,
) -> Result<(Value, Option<(SessionId, Value)>), RexError> {
    let sid = parse_session_payload(obj)?;
    find_session(st, sid)?;
    let layout = obj.and_then(|o| o.get("layout")).ok_or_else(|| bad_request("layout is required"))?;
    let block = parse_block(layout)?;
    let previous = find_session(st, sid)?.active_tab;
    let label = block.label;
    let command = block.command;
    let cwd = block.cwd;
    let reply = st.handle(0, Request::NewTab { session: sid, cwd, after: None, command });
    let Reply::Tab(tid, pane) = reply else {
        return match reply {
            Reply::Error(e) => Err(map_state_error(e)),
            _ => Err(internal("new tab failed")),
        };
    };
    set_keep_open(st, pane, block.keep_open);
    if let Some(name) = label {
        let _ = st.handle(0, Request::RenamePane { pane, name: Some(name) });
    }
    if let Some(wlabel) = obj.and_then(|o| o.get("window_label")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        let _ = st.handle(0, Request::RenameTab { tab: tid, name: Some(wlabel.to_owned()) });
    }
    let focus = obj.and_then(|o| o.get("focus")).and_then(Value::as_bool).unwrap_or(true);
    if !focus {
        let _ = st.handle(0, Request::SelectTab { tab: previous });
    }
    st.flush_model();
    let _ = rt;
    Ok((
        json!({
            "window_id": id_of("window", tid),
            "block_ids": [id_of("block", pane)],
            "revision": revision(st),
        }),
        view_event(rt, st, sid),
    ))
}

fn new_split(
    rt: &Arc<Runtime>,
    st: &mut State,
    obj: Option<&serde_json::Map<String, Value>>,
) -> Result<(Value, Option<(SessionId, Value)>), RexError> {
    let sid = parse_session_payload(obj)?;
    let session = find_session(st, sid)?;
    let layout = obj.and_then(|o| o.get("layout")).ok_or_else(|| bad_request("layout is required"))?;
    let block = parse_block(layout)?;
    let direction_str = obj.and_then(|o| o.get("direction")).and_then(Value::as_str).unwrap_or("");
    let side = obj.and_then(|o| o.get("side")).and_then(Value::as_str).unwrap_or("");
    let direction = match (direction_str, side) {
        ("horizontal", "before") => SplitDirection::Left,
        ("horizontal", "after") => SplitDirection::Right,
        ("vertical", "before") => SplitDirection::Up,
        ("vertical", "after") => SplitDirection::Down,
        _ => return Err(bad_request("direction and side are invalid")),
    };
    let explicit = obj.and_then(|o| o.get("anchor_id")).is_some_and(|v| !v.is_null());
    let anchor = if let Some(value) = obj.and_then(|o| o.get("anchor_id")).filter(|v| !v.is_null()) {
        let Some(text) = value.as_str() else { return Err(bad_request("anchor_id must be a string")) };
        if text.starts_with("split:") {
            return Err(bad_request("splitting a split is not supported"));
        }
        parse_id("block", text).ok_or_else(|| bad_request(format!("invalid block ID: {text}")))?
    } else if let Some(value) = obj.and_then(|o| o.get("window_id")).filter(|v| !v.is_null()) {
        let wid = parse_required_id(Some(value), "window")?;
        session
            .tabs
            .iter()
            .find(|t| t.id == wid)
            .map(|t| t.focused)
            .ok_or_else(|| not_found(format!("window {} not found", id_of("window", wid))))?
    } else {
        session
            .tabs
            .iter()
            .find(|t| t.id == session.active_tab)
            .map(|t| t.focused)
            .ok_or_else(|| conflict("the session has no windows"))?
    };
    let Some((si, ti)) = st.find_pane_tab(anchor) else {
        return Err(not_found(format!("block {} is not in a window", id_of("block", anchor))));
    };
    // A floating pane does not split: a window's focused float splits the
    // window's first tiled block instead.
    let anchor = if st.sessions[si].tabs[ti].layout.contains(anchor) {
        anchor
    } else if explicit {
        return Err(bad_request(format!("block {} is floating and does not split", id_of("block", anchor))));
    } else {
        st.sessions[si].tabs[ti].layout.panes()[0]
    };
    if st.sessions[si].id != sid {
        return Err(not_found(format!("block {} is not in the session", id_of("block", anchor))));
    }
    let ratio = obj.and_then(|o| o.get("ratio")).and_then(Value::as_f64).unwrap_or(0.5) as f32;
    if !(ratio > 0.0 && ratio < 1.0) {
        return Err(bad_request("ratio must be between 0 and 1"));
    }
    let share = if side == "before" { ratio } else { 1.0 - ratio };
    let aspect = st
        .panes
        .get(&anchor)
        .map(|p| (p.info.cols as f32 * 0.5) / (p.info.rows.max(1) as f32))
        .unwrap_or(1.0);
    let new_pane = st.spawn_split(anchor, block.cwd, block.command).map_err(bad_request)?;
    set_keep_open(st, new_pane, block.keep_open);
    let previous_focus;
    {
        let tab = &mut st.sessions[si].tabs[ti];
        previous_focus = tab.focused;
        if !layout::split(&mut tab.layout, anchor, new_pane, direction, share, aspect) {
            return Err(not_found(format!("block {} is not in the session", id_of("block", anchor))));
        }
        if tab.zoomed.is_some() {
            // A new split below a zoom keeps the zoom until focus moves.
        }
        tab.focused = new_pane;
        st.touch();
    }
    if let Some(name) = block.label {
        let _ = st.handle(0, Request::RenamePane { pane: new_pane, name: Some(name) });
    }
    let focus = obj.and_then(|o| o.get("focus")).and_then(Value::as_bool).unwrap_or(false);
    if focus {
        st.focus(new_pane);
    } else {
        st.focus(previous_focus);
    }
    st.flush_model();
    let split = split_id(st.sessions[si].tabs[ti].id, anchor, new_pane);
    let _ = rt;
    Ok((
        json!({
            "anchor_id": id_of("block", anchor),
            "block_ids": [id_of("block", new_pane)],
            "split_ids": [split],
            "revision": revision(st),
        }),
        view_event(rt, st, sid),
    ))
}

fn build_view(rt: &Arc<Runtime>, st: &State, sid: SessionId) -> Result<Value, RexError> {
    let session = find_session(st, sid)?;
    let mut windows = Vec::new();
    for (index, tab) in session.tabs.iter().enumerate() {
        let wid = id_of("window", tab.id);
        let lid = id_of("layer", tab.id);
        let blocks: Vec<Value> = tab
            .layout
            .panes()
            .into_iter()
            .filter_map(|pid| st.panes.get(&pid).map(|p| view_block(rt, p)))
            .collect();
        let layout = layout_node(&tab.layout, Rect::UNIT, tab.id);
        let label = tab.name.clone().unwrap_or_else(|| default_window_label(tab.id));
        let mut window = json!({
            "window_id": wid,
            "label": label,
            "focused_block_id": id_of("block", tab.focused),
            "layers": [{
                "layer_id": lid,
                "kind": "tiled",
                "bounds": [0.0, 0.0, 1.0, 1.0],
                "layout": layout,
                "blocks": blocks,
            }],
        });
        if let Some(zoomed) = tab.zoomed {
            let zid = id_of("block", zoomed);
            window["tiled_zoomed_block_id"] = json!(zid);
            if tab.focused == zoomed {
                window["zoomed_block_id"] = json!(zid);
            }
        }
        let _ = index;
        windows.push(window);
    }
    let active = session
        .tabs
        .iter()
        .find(|t| t.id == session.active_tab)
        .or_else(|| session.tabs.first())
        .map(|t| id_of("window", t.id));
    let mut view = json!({
        "revision": revision(st),
        "session_id": id_of("session", session.id),
        "label": session.name,
        "windows": windows,
    });
    if let Some(wid) = active {
        view["active_window_id"] = json!(wid);
    }
    Ok(view)
}

fn default_window_label(tab: TabId) -> String {
    format!("Window {:08x}", tab & 0xffff_ffff)
}

fn view_block(rt: &Arc<Runtime>, pane: &Pane) -> Value {
    json!({
        "block_id": id_of("block", pane.info.id),
        "label": block_label(pane),
        "creator_name": "com.superlogical.terminal",
        "flavor": "com.superlogical.terminal.shell",
        "host_id": rt.host_id,
    })
}

fn block_label(pane: &Pane) -> String {
    pane.info.name.clone().unwrap_or_else(|| "shell".to_owned())
}

fn list_block(rt: &Arc<Runtime>, pane: &Pane, window_id: Option<&str>, layer_id: Option<&str>) -> Value {
    let mut block = view_block(rt, pane);
    block["placement"] = json!("placed");
    if let Some(wid) = window_id {
        block["window_id"] = json!(wid);
    }
    if let Some(lid) = layer_id {
        block["layer_id"] = json!(lid);
    }
    block
}

fn describe_block(rt: &Arc<Runtime>, st: &State, sid: SessionId, bid: PaneId) -> Result<Value, RexError> {
    let session = find_session(st, sid)?;
    let pane = st.panes.get(&bid).ok_or_else(|| not_found(format!("block {} not found", id_of("block", bid))))?;
    let mut placement = None;
    for tab in &session.tabs {
        if tab.layout.contains(bid) {
            placement = Some((id_of("window", tab.id), id_of("layer", tab.id)));
            break;
        }
    }
    if placement.is_none() && session.hidden.contains(&bid) {
        // Out of every window, still running (a hidden pane).
        let mut block = list_block(rt, pane, None, None);
        block["placement"] = json!("detached");
        return Ok(block);
    }
    let (wid, lid) = placement.ok_or_else(|| not_found(format!("block {} is not in the session", id_of("block", bid))))?;
    Ok(list_block(rt, pane, Some(&wid), Some(&lid)))
}

fn block_api() -> Value {
    json!({
        "methods": {
            "format": {
                "description": "Get the screen and scrollback as plain text, HTML, or escape sequences.",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "format": { "type": "string" },
                        "max_bytes": { "type": "integer" }
                    }
                },
                "output_schema": {
                    "type": "object",
                    "properties": {
                        "content": { "type": "string" },
                        "total": { "type": "integer" },
                        "eof": { "type": "boolean" }
                    },
                    "required": ["content", "eof"]
                }
            },
            "write": {
                "description": "Type text into the terminal as if the user had typed it.",
                "input_schema": {
                    "type": "object",
                    "properties": { "data": { "type": "string" } },
                    "required": ["data"]
                },
                "output_schema": {
                    "type": "object",
                    "properties": { "bytes_written": { "type": "integer" } }
                }
            },
            "title": {
                "description": "Get the terminal's title.",
                "input_schema": { "type": "object" },
                "output_schema": { "type": "object", "properties": { "title": { "type": "string" } } }
            },
            "pwd": {
                "description": "Get the working directory the shell last reported.",
                "input_schema": { "type": "object" },
                "output_schema": { "type": "object", "properties": { "pwd": { "type": "string" } } }
            },
            "size": {
                "description": "Get the terminal's size in columns and rows.",
                "input_schema": { "type": "object" },
                "output_schema": {
                    "type": "object",
                    "properties": { "cols": { "type": "integer" }, "rows": { "type": "integer" } }
                }
            }
        },
        "events": {
            "bell": { "type": "object" },
            "title_changed": { "type": "object" }
        }
    })
}

/// What `paste` writes: the text with line ends as Return, inside
/// bracketed-paste marks when the program wants them (and with any marks in
/// the text taken out, so it cannot end the paste early), then Return.
fn paste_bytes(text: &str, bracketed: bool, submit: bool) -> Vec<u8> {
    let text = if submit { text.strip_suffix('\n').map(|t| t.strip_suffix('\r').unwrap_or(t)).unwrap_or(text) } else { text };
    let body = text.replace("\r\n", "\r").replace('\n', "\r");
    let mut out = Vec::with_capacity(body.len() + 16);
    if bracketed && !body.is_empty() {
        out.extend_from_slice(b"\x1b[200~");
        // Until none is left: taking one out can join the text around it
        // into another (`ESC[20` + mark + `1~`).
        let mut inner = body;
        while inner.contains("\x1b[200~") || inner.contains("\x1b[201~") {
            inner = inner.replace("\x1b[200~", "").replace("\x1b[201~", "");
        }
        out.extend_from_slice(inner.as_bytes());
        out.extend_from_slice(b"\x1b[201~");
    } else {
        out.extend_from_slice(body.as_bytes());
    }
    if submit {
        out.push(b'\r');
    }
    out
}

fn handle_block_method(rt: &Arc<Runtime>, conn: &Arc<Conn>, payload: Value) -> Result<Value, RexError> {
    let _ = conn;
    let obj = payload.as_object();
    let sid = parse_session_payload(obj)?;
    let bid = parse_required_id(obj.and_then(|o| o.get("block_id")), "block")?;
    let method = obj.and_then(|o| o.get("method")).and_then(Value::as_str).ok_or_else(|| bad_request("method is required"))?;
    let args = obj.and_then(|o| o.get("args")).cloned().unwrap_or(Value::Null);
    if method == "format" {
        let format = match args.get("format").and_then(Value::as_str).unwrap_or("text") {
            "text" | "plain" => TextFormat::Text,
            "html" => TextFormat::Html,
            "vt" => TextFormat::Vt,
            other => return Err(bad_request(format!("unknown format {other}"))),
        };
        let max_bytes = args.get("max_bytes").and_then(Value::as_u64).map(|n| n as usize).unwrap_or(MAX_MESSAGE);
        let emu = {
            let st = rt.state.lock();
            validate_block(&st, sid, bid)?;
            st.panes.get(&bid).ok_or_else(|| not_found("block not found"))?.emu.clone()
        };
        let (tx, rx) = channel();
        emu.send(EmuCmd::Format { format, reply: tx }).map_err(|_| not_found("block not found"))?;
        let full = rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| internal("terminal did not answer"))?
            .map_err(internal)?;
        let total = full.len();
        let (content, eof) = if total > max_bytes {
            let mut end = max_bytes;
            while end > 0 && !full.is_char_boundary(end) {
                end -= 1;
            }
            (full[..end].to_owned(), false)
        } else {
            (full, true)
        };
        let mut value = json!({ "content": content, "eof": eof });
        if total > 0 {
            value["total"] = json!(total);
        }
        return Ok(value);
    }
    let mut st = rt.state.lock();
    validate_block(&st, sid, bid)?;
    if matches!(method, "resize" | "com.superlogical.terminal.resize") {
        let cols = args
            .get("columns")
            .or_else(|| args.get("cols"))
            .and_then(Value::as_u64)
            .ok_or_else(|| bad_request("columns is required"))?
            .clamp(2, 1000) as u16;
        let rows = args
            .get("rows")
            .and_then(Value::as_u64)
            .ok_or_else(|| bad_request("rows is required"))?
            .clamp(1, 500) as u16;
        let Some(pane) = st.panes.get_mut(&bid) else {
            return Err(not_found("block not found"));
        };
        let cell = pane.cell;
        apply_size(pane, Size { cols, rows, cell });
        return Ok(json!({}));
    }
    if matches!(method, "set_theme" | "com.superlogical.terminal.set_theme") {
        return Ok(json!({}));
    }
    if matches!(method, "paste" | "com.superlogical.terminal.paste") {
        // Text as a paste (bracketed when the program asked for it), then
        // Enter with `submit`, in one write so nothing lands between them:
        // `rex send --submit`.
        let text = args.get("text").and_then(Value::as_str).ok_or_else(|| bad_request("text is required"))?;
        let submit = args.get("submit").and_then(Value::as_bool).unwrap_or(false);
        let (emu, input, epoch) = {
            let pane = st.panes.get(&bid).ok_or_else(|| not_found("block not found"))?;
            (pane.emu.clone(), pane.input.clone(), pane.input.epoch())
        };
        drop(st);
        let (tx, rx) = channel();
        let bracketed = emu.send(EmuCmd::BracketedPaste { reply: tx }).is_ok()
            && rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false);
        let bytes = paste_bytes(text, bracketed, submit);
        let len = bytes.len();
        if !input.send_at(epoch, bytes) { return Err(conflict("the pane connection changed")); }
        return Ok(json!({ "bytes_written": len, "bracketed": bracketed }));
    }
    let pane = st.panes.get(&bid).ok_or_else(|| not_found("block not found"))?;
    match method {
        "write" | "com.superlogical.terminal.write" => {
            let data = args
                .get("data")
                .and_then(Value::as_str)
                .ok_or_else(|| bad_request("data is required"))?;
            let bytes = data.as_bytes().to_vec();
            let len = bytes.len();
            if !pane.input.send(bytes) { return Err(conflict("the pane is offline")); }
            Ok(json!({ "bytes_written": len }))
        }
        "input" | "com.superlogical.terminal.input" => {
            let bytes = encode_input_parts(&args)?;
            let len = bytes.len();
            if !pane.input.send(bytes) { return Err(conflict("the pane is offline")); }
            Ok(json!({ "bytes_written": len }))
        }
        "title" | "com.superlogical.terminal.title" => Ok(json!({ "title": pane.info.title })),
        "pwd" | "com.superlogical.terminal.pwd" => Ok(json!({ "pwd": pane.info.cwd })),
        "size" | "com.superlogical.terminal.size" => Ok(json!({ "cols": pane.info.cols, "rows": pane.info.rows })),
        "process" | "com.superlogical.terminal.process" => {
            // What runs in the foreground now: the model refreshes it only
            // while an app is attached.
            let program = if pane.info.exited.is_none() {
                super::foreground_program(pane.master.as_ref()).unwrap_or_else(|| pane.info.program.clone())
            } else {
                pane.info.program.clone()
            };
            Ok(json!({
                "pid": pane.info.pid,
                "program": program,
                "exited": pane.info.exited,
                "foreground": program,
            }))
        }
        "program_status" | "com.superlogical.terminal.program_status" => Ok(json!({ "records": [] })),
        "ports" | "com.superlogical.terminal.ports" => Ok(json!({ "ports": [], "processes": [], "status": "complete" })),
        other => Err(method_not_found(other)),
    }
}

fn encode_client_key(key: &Value) -> Result<Vec<u8>, RexError> {
    let action = key.get("action").and_then(Value::as_str).unwrap_or("press");
    if action == "release" {
        return Ok(Vec::new());
    }
    let mods = key.get("mods").and_then(Value::as_str).unwrap_or("");
    let has = |name: &str| {
        mods.split([' ', ',', '+'])
            .any(|m| m.eq_ignore_ascii_case(name))
    };
    let ctrl = has("ctrl") || has("control");
    let alt = has("alt") || has("option");
    let shift = has("shift");
    let text = key.get("text").and_then(Value::as_str).unwrap_or("");
    let name = key.get("key").and_then(Value::as_str).unwrap_or("unidentified");
    if !text.is_empty() {
        if ctrl && text.chars().count() == 1 {
            let ch = text.chars().next().unwrap();
            if ch.is_ascii_alphabetic() {
                let mut out = Vec::new();
                if alt {
                    out.push(0x1b);
                }
                out.push((ch.to_ascii_uppercase() as u8) & 0x1f);
                return Ok(out);
            }
        }
        let mut out = Vec::new();
        if alt {
            out.push(0x1b);
        }
        out.extend_from_slice(text.as_bytes());
        return Ok(out);
    }
    let mut bytes = match name {
        "enter" | "return" => vec![b'\r'],
        "tab" => vec![b'\t'],
        "escape" | "esc" => vec![0x1b],
        "backspace" => vec![0x7f],
        "space" => vec![b' '],
        "delete" => b"\x1b[3~".to_vec(),
        "arrow_up" | "up" => b"\x1b[A".to_vec(),
        "arrow_down" | "down" => b"\x1b[B".to_vec(),
        "arrow_right" | "right" => b"\x1b[C".to_vec(),
        "arrow_left" | "left" => b"\x1b[D".to_vec(),
        "home" => b"\x1b[H".to_vec(),
        "end" => b"\x1b[F".to_vec(),
        "page_up" | "pageup" => b"\x1b[5~".to_vec(),
        "page_down" | "pagedown" => b"\x1b[6~".to_vec(),
        "insert" => b"\x1b[2~".to_vec(),
        other => {
            if let Some(rest) = other.strip_prefix("key_") {
                let ch = rest.chars().next().unwrap_or_default();
                if ch.is_ascii_lowercase() {
                    let ch = if shift { ch.to_ascii_uppercase() } else { ch };
                    vec![ch as u8]
                } else {
                    Vec::new()
                }
            } else if let Some(rest) = other.strip_prefix("digit_") {
                rest.chars().next().filter(|c| c.is_ascii_digit()).map(|c| vec![c as u8]).unwrap_or_default()
            } else {
                other.chars().filter(|c| !c.is_control()).take(1).collect::<String>().into_bytes()
            }
        }
    };
    if ctrl && bytes.len() == 1 && bytes[0].is_ascii_alphabetic() {
        bytes[0] = (bytes[0].to_ascii_uppercase()) & 0x1f;
    }
    if alt && !bytes.is_empty() {
        bytes.insert(0, 0x1b);
    }
    Ok(bytes)
}

fn encode_input_parts(args: &Value) -> Result<Vec<u8>, RexError> {
    let parts = args.get("parts").and_then(Value::as_array).ok_or_else(|| bad_request("parts is required"))?;
    let mut out = Vec::new();
    for part in parts {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            out.extend_from_slice(text.as_bytes());
        } else if let Some(paste) = part.get("paste").and_then(Value::as_str) {
            let normalized = paste.replace("\r\n", "\r").replace('\n', "\r");
            out.extend_from_slice(normalized.as_bytes());
        } else if let Some(key) = part.get("key").and_then(Value::as_str) {
            out.extend_from_slice(&encode_key(key).ok_or_else(|| bad_request(format!("unknown key {key}")))?);
        } else {
            return Err(bad_request("input part needs text, paste, or key"));
        }
    }
    Ok(out)
}

fn encode_key(key: &str) -> Option<Vec<u8>> {
    let key = key.trim().to_ascii_lowercase();
    if let Some(rest) = key.strip_prefix("ctrl+") {
        let mut chars = rest.chars();
        let ch = chars.next()?;
        if chars.next().is_none() && ch.is_ascii_alphabetic() {
            return Some(vec![(ch.to_ascii_uppercase() as u8) & 0x1f]);
        }
        return None;
    }
    Some(match key.as_str() {
        "enter" | "return" => vec![b'\r'],
        "tab" => vec![b'\t'],
        "escape" | "esc" => vec![0x1b],
        "backspace" => vec![0x7f],
        "space" => vec![b' '],
        "up" => b"\x1b[A".to_vec(),
        "down" => b"\x1b[B".to_vec(),
        "right" => b"\x1b[C".to_vec(),
        "left" => b"\x1b[D".to_vec(),
        "home" => b"\x1b[H".to_vec(),
        "end" => b"\x1b[F".to_vec(),
        "pageup" => b"\x1b[5~".to_vec(),
        "pagedown" => b"\x1b[6~".to_vec(),
        "delete" => b"\x1b[3~".to_vec(),
        other if other.chars().count() == 1 => other.as_bytes().to_vec(),
        _ => return None,
    })
}

fn session_blocks(st: &State, session: &Session, payload: &Value) -> Result<Vec<PaneId>, RexError> {
    let requested = payload.get("block_ids").and_then(Value::as_array);
    if let Some(items) = requested
        && !items.is_empty()
    {
        let mut out = Vec::new();
        for item in items {
            let Some(text) = item.as_str() else { continue };
            let pid = parse_id("block", text).ok_or_else(|| bad_request(format!("invalid block ID: {text}")))?;
            if !session.tabs.iter().any(|t| t.layout.contains(pid)) || !st.panes.contains_key(&pid) {
                return Err(not_found(format!("block {} is not in the session", id_of("block", pid))));
            }
            if !out.contains(&pid) {
                out.push(pid);
            }
        }
        return Ok(out);
    }
    let mut out: Vec<PaneId> = session.tabs.iter().flat_map(|t| t.layout.panes()).collect();
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

fn validate_block(st: &State, sid: SessionId, bid: PaneId) -> Result<(), RexError> {
    let session = find_session(st, sid)?;
    if !session.tabs.iter().any(|t| t.layout.contains(bid)) || !st.panes.contains_key(&bid) {
        return Err(not_found(format!("block {} is not in the session", id_of("block", bid))));
    }
    Ok(())
}

fn target_resolve(rt: &Arc<Runtime>, st: &State, payload: &Value) -> Result<Value, RexError> {
    let _ = rt;
    let kinds: Vec<&str> = payload
        .get("kinds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let queries: Vec<String> = payload
        .get("queries")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|v| v.as_str().unwrap_or("").to_owned()).collect())
        .unwrap_or_default();
    let scope_session = scope_session(st, payload);
    let mut results = Vec::new();
    for query in queries {
        if kinds.contains(&"session") {
            let matches = find_sessions(st, &query, scope_session);
            results.push(session_result(st, &query, &matches));
        } else if kinds.contains(&"block") {
            results.push(block_result(st, &query, scope_session, payload));
        } else if kinds.contains(&"window") {
            results.push(window_result(st, &query, scope_session));
        } else if kinds.contains(&"client") {
            results.push(json!({ "query": query, "status": "not_found", "reason": "no matching client" }));
        } else {
            results.push(json!({ "query": query, "status": "not_found", "reason": "unknown kind" }));
        }
    }
    Ok(json!({ "results": results }))
}

fn scope_session(st: &State, payload: &Value) -> Option<SessionId> {
    let scope = payload.get("scope").and_then(Value::as_object);
    let context = payload.get("context").and_then(Value::as_object);
    if let Some(s) = scope.and_then(|o| o.get("session")).and_then(Value::as_str) {
        if let Some(id) = parse_id("block", s)
            && let Some(session) = st.sessions.iter().find(|session| session.tabs.iter().any(|t| t.layout.contains(id)))
        {
            return Some(session.id);
        }
        if let Some(id) = find_sessions(st, s, None).first().map(|s| s.id) {
            return Some(id);
        }
    }
    if let Some(block_id) = context.and_then(|o| o.get("block_id")).and_then(Value::as_str).and_then(|s| parse_id("block", s))
        && let Some(session) = st.sessions.iter().find(|session| session.tabs.iter().any(|t| t.layout.contains(block_id)))
    {
        return Some(session.id);
    }
    if let Some(session_id) = context.and_then(|o| o.get("session_id")).and_then(Value::as_str).and_then(|s| parse_id("session", s))
        && st.sessions.iter().any(|s| s.id == session_id)
    {
        return Some(session_id);
    }
    None
}

fn find_sessions<'a>(st: &'a State, query: &str, default: Option<SessionId>) -> Vec<&'a Session> {
    let query = query.trim();
    if query.is_empty() {
        if let Some(id) = default
            && let Some(s) = st.sessions.iter().find(|s| s.id == id)
        {
            return vec![s];
        }
        if st.sessions.len() == 1 {
            return vec![&st.sessions[0]];
        }
        return Vec::new();
    }
    if let Some(id) = parse_id("session", query) {
        return st.sessions.iter().filter(|s| s.id == id).collect();
    }
    let suffix = query.strip_prefix("session:").unwrap_or(query);
    let matches: Vec<&Session> = st
        .sessions
        .iter()
        .filter(|s| s.name == query || id_of("session", s.id).ends_with(suffix))
        .collect();
    if matches.len() > 1 && suffix.len() >= 4 {
        matches.into_iter().filter(|s| id_of("session", s.id).ends_with(suffix)).collect()
    } else {
        matches
    }
}

fn session_result(_st: &State, query: &str, matches: &[&Session]) -> Value {
    match matches.len() {
        0 => json!({ "query": query, "status": "not_found", "reason": "" }),
        1 => json!({
            "query": query,
            "status": "resolved",
            "target": {
                "kind": "session",
                "session_id": id_of("session", matches[0].id),
                "label": matches[0].name,
            }
        }),
        _ => json!({
            "query": query,
            "status": "ambiguous",
            "candidates": matches.iter().map(|s| json!({
                "kind": "session",
                "session_id": id_of("session", s.id),
                "label": s.name,
            })).collect::<Vec<_>>(),
        }),
    }
}

fn matches_window(tab: &TabInfo, ordinal: usize, query: &str) -> bool {
    let q = query.trim();
    if q.is_empty() {
        return false;
    }
    let wid = id_of("window", tab.id);
    let label = tab.name.clone().unwrap_or_else(|| default_window_label(tab.id));
    parse_id("window", q) == Some(tab.id)
        || label == q
        || label.strip_prefix("Window ") == Some(q)
        || wid.ends_with(q.strip_prefix("window:").unwrap_or(q))
        || q.parse::<usize>().ok() == Some(ordinal)
        || q.strip_prefix("window ").and_then(|s| s.parse::<usize>().ok()) == Some(ordinal)
        || q.strip_prefix("Window ").and_then(|s| s.parse::<usize>().ok()) == Some(ordinal)
}

fn window_result(st: &State, query: &str, default: Option<SessionId>) -> Value {
    let sessions: Vec<&Session> = match default {
        Some(id) => st.sessions.iter().filter(|s| s.id == id).collect(),
        None => st.sessions.iter().collect(),
    };
    let mut found: Vec<(SessionId, &TabInfo, usize)> = Vec::new();
    for session in sessions {
        if query.trim().is_empty() {
            if let Some((index, tab)) = session.tabs.iter().enumerate().find(|(_, t)| t.id == session.active_tab) {
                found.push((session.id, tab, index + 1));
            }
            continue;
        }
        for (index, tab) in session.tabs.iter().enumerate() {
            if matches_window(tab, index + 1, query) {
                found.push((session.id, tab, index + 1));
            }
        }
    }
    match found.len() {
        0 => json!({ "query": query, "status": "not_found", "reason": "" }),
        1 => {
            let (sid, tab, ordinal) = found[0];
            json!({
                "query": query,
                "status": "resolved",
                "target": {
                    "kind": "window",
                    "session_id": id_of("session", sid),
                    "window_id": id_of("window", tab.id),
                    "label": tab.name.clone().unwrap_or_else(|| default_window_label(tab.id)),
                    "ordinal": ordinal,
                }
            })
        }
        _ => json!({
            "query": query,
            "status": "ambiguous",
            "candidates": found.iter().map(|(sid, tab, ordinal)| json!({
                "kind": "window",
                "session_id": id_of("session", *sid),
                "window_id": id_of("window", tab.id),
                "label": tab.name.clone().unwrap_or_else(|| default_window_label(tab.id)),
                "ordinal": ordinal,
            })).collect::<Vec<_>>(),
        }),
    }
}

fn block_result(st: &State, query: &str, default_session: Option<SessionId>, payload: &Value) -> Value {
    let scope_window = payload
        .get("scope")
        .and_then(|v| v.get("window"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sessions: Vec<&Session> = match default_session {
        Some(id) => st.sessions.iter().filter(|s| s.id == id).collect(),
        None => st.sessions.iter().collect(),
    };
    let mut found: Vec<(SessionId, TabId, u64, &Pane, usize)> = Vec::new();
    for session in sessions {
        for (wi, tab) in session.tabs.iter().enumerate() {
            if let Some(w) = scope_window
                && !matches_window(tab, wi + 1, w)
            {
                continue;
            }
            if query.trim().is_empty() {
                if scope_window.is_none() && tab.id != session.active_tab {
                    continue;
                }
                if let Some(pane) = st.panes.get(&tab.focused) {
                    found.push((session.id, tab.id, tab.focused, pane, wi + 1));
                }
                continue;
            }
            for pid in tab.layout.panes() {
                if let Some(pane) = st.panes.get(&pid) {
                    let bid = id_of("block", pid);
                    let label = block_label(pane);
                    let matches = parse_id("block", query) == Some(pid)
                        || label == query
                        || bid.ends_with(query.strip_prefix("block:").unwrap_or(query));
                    if matches {
                        found.push((session.id, tab.id, pid, pane, wi + 1));
                    }
                }
            }
        }
    }
    match found.len() {
        0 => json!({ "query": query, "status": "not_found", "reason": "" }),
        1 => {
            let (sid, tid, pid, pane, ordinal) = found[0];
            json!({
                "query": query,
                "status": "resolved",
                "target": {
                    "kind": "block",
                    "session_id": id_of("session", sid),
                    "window_id": id_of("window", tid),
                    "layer_id": id_of("layer", tid),
                    "block_id": id_of("block", pid),
                    "label": block_label(pane),
                    "where": format!("window {ordinal}"),
                }
            })
        }
        _ => json!({
            "query": query,
            "status": "ambiguous",
            "candidates": found.iter().map(|(sid, tid, pid, pane, ordinal)| json!({
                "kind": "block",
                "session_id": id_of("session", *sid),
                "window_id": id_of("window", *tid),
                "layer_id": id_of("layer", *tid),
                "block_id": id_of("block", *pid),
                "label": block_label(pane),
                "where": format!("window {ordinal}"),
            })).collect::<Vec<_>>(),
        }),
    }
}

fn target_complete(st: &State, payload: &Value) -> Result<Value, RexError> {
    let prefix = payload.get("prefix").and_then(Value::as_str).unwrap_or("");
    let mut completions = Vec::new();
    for s in &st.sessions {
        if s.name.starts_with(prefix) {
            completions.push(json!({
                "value": s.name,
                "label": s.name,
                "kind": "session",
                "id": id_of("session", s.id),
            }));
        }
    }
    Ok(json!({ "completions": completions }))
}

fn session_bootstrap(
    rt: &Arc<Runtime>,
    conn: &Arc<Conn>,
    st: &mut State,
    payload: &Value,
) -> Result<(Value, Option<(SessionId, Value)>), RexError> {
    match payload.get("event_scope").and_then(Value::as_str) {
        Some("session" | "all") => {}
        _ => return Err(bad_request("event_scope must be session or all")),
    }
    let sessions: Vec<Value> = st.sessions.iter().map(session_entry).collect();
    let attach_all = json!({ "sessions": sessions });
    let requested = payload.get("attach_session_ids").and_then(Value::as_array);
    let mut attached_sessions = Vec::new();
    let mut selected_session = Value::Null;
    if let Some(ids) = requested {
        let mut seen = HashSet::new();
        for value in ids {
            let Some(sid) = value.as_str().and_then(|s| parse_id("session", s)) else { continue };
            if !seen.insert(sid) {
                continue;
            }
            let Some(session) = st.sessions.iter().find(|s| s.id == sid) else { continue };
            conn.attached.lock().insert(sid);
            let view = build_view(rt, st, sid)?;
            attached_sessions.push(json!({ "session": session_entry(session), "view": view }));
        }
    } else {
        let preferred = payload
            .get("preferred_session_id")
            .and_then(Value::as_str)
            .and_then(|s| parse_id("session", s))
            .filter(|id| st.sessions.iter().any(|s| s.id == *id));
        let chosen = preferred.or_else(|| st.sessions.first().map(|s| s.id));
        if let Some(sid) = chosen {
            let session = find_session(st, sid)?;
            conn.attached.lock().insert(sid);
            let view = build_view(rt, st, sid)?;
            selected_session = json!({ "session": session_entry(session), "view": view });
        }
    }
    Ok((
        json!({
            "client_id": conn.id,
            "server_status": server_status(rt, st),
            "attach_all": attach_all,
            "attached_sessions": attached_sessions,
            "selected_session": selected_session,
            "data_tickets": [],
        }),
        None,
    ))
}

fn layout_node(layout: &Layout, area: Rect, tab: TabId) -> Value {
    match layout {
        Layout::Pane(id) => json!({ "rect": rect_json(area), "block_id": id_of("block", *id) }),
        Layout::Split { axis, children } => children_node(*axis, children, area, tab),
    }
}

fn children_node(axis: Axis, children: &[(f32, Layout)], area: Rect, tab: TabId) -> Value {
    if children.len() == 1 {
        return layout_node(&children[0].1, area, tab);
    }
    let total: f32 = children.iter().map(|(share, _)| *share).sum::<f32>().max(f32::EPSILON);
    let first = children[0].0 / total;
    let before_area = sub_area(area, axis, 0.0, first);
    let after_area = sub_area(area, axis, first, 1.0 - first);
    let before = layout_node(&children[0].1, before_area, tab);
    let after = if children.len() == 2 {
        layout_node(&children[1].1, after_area, tab)
    } else {
        children_node(axis, &children[1..], after_area, tab)
    };
    let a = first_pane(&children[0].1);
    let b = children[1..].iter().map(|(_, child)| first_pane(child)).next().unwrap_or(a);
    json!({
        "rect": rect_json(area),
        "split": {
            "split_id": split_id(tab, a, b),
            "direction": match axis { Axis::Horizontal => "horizontal", Axis::Vertical => "vertical" },
            "ratio": first,
            "before": before,
            "after": after,
        }
    })
}

fn first_pane(layout: &Layout) -> PaneId {
    match layout {
        Layout::Pane(id) => *id,
        Layout::Split { children, .. } => children.first().map(|(_, child)| first_pane(child)).unwrap_or(0),
    }
}

fn sub_area(area: Rect, axis: Axis, start: f32, len: f32) -> Rect {
    match axis {
        Axis::Horizontal => Rect { x: area.x + start * area.w, y: area.y, w: len * area.w, h: area.h },
        Axis::Vertical => Rect { x: area.x, y: area.y + start * area.h, w: area.w, h: len * area.h },
    }
}

fn rect_json(rect: Rect) -> Value {
    json!([rect.x, rect.y, rect.w, rect.h])
}

#[cfg(test)]
mod tests;
