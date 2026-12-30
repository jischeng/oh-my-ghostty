//! A client connection to a Rex server: blocking I/O on threads of its
//! own, messages delivered to the caller's sink as they arrive.

use std::io::{self, BufReader, BufWriter};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::thread;
use std::time::{Duration, Instant};

use crate::paths::{self, Endpoint};
use crate::proto::*;

/// What the connection reports.
#[derive(Debug)]
pub enum ClientEvent {
    Message(ServerMsg),
    /// The connection ended; `None` when it closed cleanly.
    Closed(Option<String>),
}

#[derive(Clone)]
pub struct Connection {
    tx: Sender<ClientMsg>,
    next_id: Arc<AtomicU64>,
    pub client_id: ClientId,
    pub info: ServerInfo,
    pub address: String,
    /// The protocol the server speaks: below [`PROTOCOL_VERSION`] for an
    /// older server still running (9: no checked PTY submissions, 8: no pane
    /// context, 7: no moving a tab to another session, 6:
    /// no cell size, 5: no hidden panes, 4: no floating panes either).
    pub protocol: u32,
}

impl Connection {
    /// Connects and says hello; `sink` gets every message after the
    /// welcome, on the connection's reader thread.
    pub fn connect(
        address: &str,
        token: &str,
        client_name: &str,
        sink: impl Fn(ClientEvent) + Send + 'static,
    ) -> io::Result<Connection> {
        let mut hello = Self::connect_with(address, token, client_name, PROTOCOL_VERSION);
        for old in LEGACY_PROTOCOLS {
            match &hello {
                // An older server: speak its protocol.
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied && e.to_string().starts_with("Protocol ") => {
                    hello = Self::connect_with(address, token, client_name, old);
                }
                _ => break,
            }
        }
        hello.and_then(|hello| hello.run(sink))
    }

    fn connect_with(address: &str, token: &str, client_name: &str, protocol: u32) -> io::Result<Hello> {
        let addr = address
            .to_socket_addrs()?
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no address"))?;
        let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
        stream.set_nodelay(true)?;
        let mut writer = BufWriter::new(stream.try_clone()?);
        let mut reader = BufReader::with_capacity(256 * 1024, stream);
        write_frame(
            &mut writer,
            &ClientMsg::Hello { protocol, token: token.into(), client_name: client_name.into() },
        )?;
        let (client_id, info) = match read_frame::<_, ServerMsg>(&mut reader)? {
            Some(ServerMsg::Welcome { client, info }) => (client, info),
            Some(ServerMsg::Rejected { reason }) => {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, reason));
            }
            _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "the server did not welcome this client")),
        };
        Ok(Hello { writer, reader, client_id, info, address: address.into(), protocol })
    }
}

/// A connection welcomed, before its threads start.
struct Hello {
    writer: BufWriter<TcpStream>,
    reader: BufReader<TcpStream>,
    client_id: ClientId,
    info: ServerInfo,
    address: String,
    protocol: u32,
}

impl Hello {
    fn run(self, sink: impl Fn(ClientEvent) + Send + 'static) -> io::Result<Connection> {
        let Hello { mut writer, mut reader, client_id, info, address, protocol } = self;
        let legacy = protocol < MODEL_PROTOCOL;
        let (tx, rx) = channel::<ClientMsg>();
        thread::Builder::new().name("nex-client-out".into()).spawn(move || {
            while let Ok(msg) = rx.recv() {
                if write_frame(&mut writer, &msg).is_err() {
                    break;
                }
            }
            // The reader owns another handle to the same socket. Without
            // a FIN here, dropping the last Connection leaves the peer
            // subscribed indefinitely and keeps its local forwards alive.
            let _ = writer.get_ref().shutdown(std::net::Shutdown::Write);
        })?;
        thread::Builder::new().name("nex-client-in".into()).spawn(move || {
            loop {
                let frame = if legacy {
                    read_frame_bytes(&mut reader).and_then(|b| b.map(|b| legacy::decode(&b, protocol)).transpose())
                } else {
                    read_frame::<_, ServerMsg>(&mut reader)
                };
                match frame {
                    Ok(Some(msg)) => sink(ClientEvent::Message(msg)),
                    Ok(None) => {
                        sink(ClientEvent::Closed(None));
                        break;
                    }
                    Err(e) => {
                        sink(ClientEvent::Closed(Some(e.to_string())));
                        break;
                    }
                }
            }
        })?;
        Ok(Connection { tx, next_id: Arc::new(AtomicU64::new(1)), client_id, info, address, protocol })
    }
}

impl Connection {
    pub fn send(&self, msg: ClientMsg) -> bool {
        self.tx.send(msg).is_ok()
    }

    /// Sends a request; its reply arrives as [`ServerMsg::Reply`] with the
    /// returned id.
    pub fn request(&self, request: Request) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let _ = self.tx.send(ClientMsg::Request { id, request });
        id
    }
}

/// How a client found its server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// A server already running (`server.json`).
    Running,
    /// A `nexd` this client started; it keeps running after the client.
    Spawned,
    /// A server inside this process, for when no `nexd` is available; it
    /// ends with the process.
    Embedded,
}

/// Where a `nexd` binary may be: `NEX_SERVER_BIN`, beside this program,
/// the source tree's build output.
pub fn find_server_binary() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "nexd.exe" } else { "nexd" };
    if let Some(p) = std::env::var_os("NEX_SERVER_BIN").map(paths::from_start_folder)
        && p.is_file()
    {
        return Some(p);
    }
    if let Ok(me) = std::env::current_exe()
        && let Some(dir) = me.parent()
    {
        let p = dir.join(exe);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir) = option_env!("NEX_SOURCE_ROOT") {
        for profile in ["release", "debug"] {
            let p = PathBuf::from(dir).join("crates/nexd/target").join(profile).join(exe);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    // A nexd on PATH may belong to a separate Nex installation.
    None
}

fn try_endpoint(ep: &Endpoint) -> bool {
    ep.address
        .to_socket_addrs()
        .ok()
        .and_then(|mut a| a.next())
        .is_some_and(|a| TcpStream::connect_timeout(&a, Duration::from_millis(400)).is_ok())
}

/// Finds the local server, starting one when none runs: a detached `nexd`
/// when one is installed, else a server in this process.
pub fn ensure_local_server() -> io::Result<(Endpoint, Origin)> {
    if let Some(ep) = paths::read_endpoint()
        && try_endpoint(&ep)
    {
        return Ok((ep, Origin::Running));
    }
    if std::env::var_os("NEX_NO_DAEMON").is_none()
        && let Some(bin) = find_server_binary()
    {
        let mut cmd = std::process::Command::new(&bin);
        cmd.arg("--detach-child");
        for key in crate::server::stripped_launcher_env_keys(|k| std::env::var_os(k)) {
            cmd.env_remove(key);
        }
        if std::env::var_os("NEX_HOME").is_some() {
            // Absolute: it is not started in the folder a relative one is in.
            cmd.env("NEX_HOME", paths::home());
        }
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // DETACHED_PROCESS | CREATE_NO_WINDOW. Not CREATE_NEW_PROCESS_GROUP:
            // it turns Ctrl+C off for the server, and every shell it starts
            // would inherit that (the server turns it back on too).
            cmd.creation_flags(0x0000_0008 | 0x0800_0000);
        }
        if cmd.spawn().is_ok() {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Some(ep) = paths::read_endpoint()
                    && try_endpoint(&ep)
                {
                    return Ok((ep, Origin::Spawned));
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
    let handle = crate::server::start(crate::server::ServerConfig::default())?;
    let ep = handle.endpoint.clone();
    // The embedded server lives as long as the process.
    std::mem::forget(handle);
    Ok((ep, Origin::Embedded))
}
