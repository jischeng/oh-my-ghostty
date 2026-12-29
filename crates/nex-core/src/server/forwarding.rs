//! An explicit local listener, owned by one connected GUI and one managed
//! SSH attachment. Never accept a shell command, bind address, or destination
//! host from a client. The remote endpoint is always the SSH host's loopback.
use super::*;
use std::net::{Ipv4Addr, Shutdown};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicU32;
use std::sync::mpsc::RecvTimeoutError;

const MAX_LISTENERS: usize = 16;
const MAX_STREAMS: usize = 8;

#[derive(Default)]
struct Stats {
    connections: AtomicU32,
    failures: AtomicU32,
}

struct Route {
    host: String,
    config: Option<PathBuf>,
    remote: u16,
    viewer: std::sync::Weak<crate::remote::Viewer>,
    attachment: u64,
}

impl Route {
    fn valid(&self) -> bool {
        self.viewer.upgrade().is_some_and(|viewer| {
            let v = viewer.view();
            v.state == ConnectionState::Ready && v.attachment == Some(self.attachment)
        })
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new("/usr/bin/ssh");
        cmd.args(["-T", "-S", "none"]);
        if let Some(path) = &self.config {
            cmd.arg("-F").arg(path);
        }
        for setting in [
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "ControlMaster=no",
            "ClearAllForwardings=yes",
            "ForwardAgent=no",
            "ForwardX11=no",
            "PermitLocalCommand=no",
            "ConnectTimeout=5",
            "ConnectionAttempts=1",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=3",
        ] {
            cmd.args(["-o", setting]);
        }
        // A stdio forward never requests a shell or starts a remote process.
        cmd.args([
            "-W",
            &format!("127.0.0.1:{}", self.remote),
            "--",
            &self.host,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
        cmd
    }
}

// Interactive request/response streams must flush the first short read
// before waiting for another. Avoid pipe splice buffering across SSH.
fn pump(mut read: impl Read, mut write: impl Write) -> io::Result<()> {
    let mut bytes = [0; 32 * 1024];
    loop {
        match read.read(&mut bytes) {
            Ok(0) => return Ok(()),
            Ok(n) => {
                write.write_all(&bytes[..n])?;
                write.flush()?;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

struct Stream {
    socket: TcpStream,
    child: Child,
    output: Option<thread::JoinHandle<()>>,
}

impl Stream {
    fn start(route: &Route, socket: TcpStream) -> io::Result<Self> {
        let mut read = socket.try_clone()?;
        let mut write = socket.try_clone()?;
        let child = route.command().spawn()?;
        let mut stream = Self {
            socket,
            child,
            output: None,
        };
        let mut stdin = stream
            .child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("missing pipe"))?;
        let mut stdout = stream
            .child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing pipe"))?;
        // Backpressure is supplied by the socket and pipes. Closing this
        // process also closes ssh's stdin; it never inherits a client socket.
        thread::Builder::new()
            .name("omg-forward-in".into())
            .spawn(move || {
                let _ = pump(&mut read, &mut stdin);
            })?;
        stream.output = Some(
            thread::Builder::new()
                .name("omg-forward-out".into())
                .spawn(move || {
                    let _ = pump(&mut stdout, &mut write);
                    let _ = write.shutdown(Shutdown::Write);
                })?,
        );
        Ok(stream)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(Shutdown::Both);
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

type Socket = Arc<Mutex<Option<TcpListener>>>;

pub(super) struct Forward {
    pub owner: ClientId,
    pub attachment: u64,
    id: u64,
    remote: u16,
    local: u16,
    listener: Socket,
    stats: Arc<Stats>,
    _lifetime: Sender<()>,
}

impl Drop for Forward {
    fn drop(&mut self) {
        // Release the port before answering Close. Dropping _lifetime wakes
        // the worker, which tears down the streams outside the server lock.
        self.listener.lock().take();
    }
}

impl Forward {
    fn start(id: u64, owner: ClientId, local: u16, route: Route) -> Result<Self, String> {
        if route.remote == 0 || (local != 0 && local < 1024) {
            return Err(
                "Use a remote port from 1 to 65535 and a local port of at least 1024.".into(),
            );
        }
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, local))
            .map_err(|_| "Local port unavailable. Try another port.".to_string())?;
        let local = socket.local_addr().map_err(|e| e.to_string())?.port();
        socket.set_nonblocking(true).map_err(|e| e.to_string())?;
        let listener = Arc::new(Mutex::new(Some(socket)));
        let stats = Arc::new(Stats::default());
        let (tx, rx) = channel();
        let result = Self {
            id,
            owner,
            local,
            remote: route.remote,
            attachment: route.attachment,
            listener: listener.clone(),
            stats: stats.clone(),
            _lifetime: tx,
        };
        thread::Builder::new()
            .name(format!("omg-forward-{id}"))
            .spawn(move || serve(listener, stats, route, rx))
            .map_err(|_| "Failed to start SSH forwarding.".to_string())?;
        Ok(result)
    }

    fn info(&self) -> ForwardInfo {
        ForwardInfo {
            id: self.id,
            local: self.local,
            remote: self.remote,
            connections: self.stats.connections.load(Ordering::Relaxed),
            failures: self.stats.failures.load(Ordering::Relaxed),
        }
    }
}

fn serve(listener: Socket, stats: Arc<Stats>, route: Route, stop: Receiver<()>) {
    let mut streams: Vec<Stream> = Vec::new();
    'worker: loop {
        streams.retain_mut(|s| match s.child.try_wait() {
            Ok(None) => true,
            // A short-lived HTTP server may already have closed its side
            // while bytes are still draining from ssh's stdout to the client.
            Ok(Some(_)) if s.output.as_ref().is_some_and(|out| !out.is_finished()) => true,
            Ok(Some(status)) if status.success() => false,
            _ => {
                stats.failures.fetch_add(1, Ordering::Relaxed);
                false
            }
        });
        for _ in 0..MAX_STREAMS {
            let incoming = listener.lock().as_ref().map(TcpListener::accept);
            let socket = match incoming {
                None => break 'worker,
                Some(Err(e)) if e.kind() == io::ErrorKind::WouldBlock => break,
                Some(Err(_)) => break 'worker,
                Some(Ok((socket, peer))) if peer.ip().is_loopback() => socket,
                Some(Ok(_)) => continue,
            };
            // An accepted connection has not yet been routed. The private
            // attachment record takes precedence over a delayed model tick.
            if !route.valid() {
                break 'worker;
            }
            if streams.len() >= MAX_STREAMS {
                stats.failures.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            match Stream::start(&route, socket) {
                Ok(stream) => streams.push(stream),
                Err(_) => {
                    stats.failures.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        stats
            .connections
            .store(streams.len() as u32, Ordering::Relaxed);
        if !matches!(
            stop.recv_timeout(Duration::from_millis(50)),
            Err(RecvTimeoutError::Timeout)
        ) {
            break;
        }
    }
    listener.lock().take();
}

impl State {
    pub(super) fn port_forward(
        &mut self,
        client: ClientId,
        pane: PaneId,
        generation: &str,
        action: PortAction,
    ) -> Result<Reply, String> {
        if !self.clients.get(&client).is_some_and(|c| c.protocol >= 11) {
            return Err("Port forwarding requires protocol 11.".into());
        }
        let (si, ti) = self.find_pane_tab(pane).ok_or("No active SSH pane.")?;
        let s = &self.sessions[si];
        if s.active_tab != s.tabs[ti].id || s.tabs[ti].focused != pane {
            return Err("Select the original SSH pane.".into());
        }
        let id = if matches!(action, PortAction::Open { .. }) {
            if self.panes.values().map(|p| p.forwards.len()).sum::<usize>() >= MAX_LISTENERS {
                return Err("Stop a port forward before creating another.".into());
            }
            self.id()
        } else {
            0
        };
        let p = self.panes.get_mut(&pane).ok_or("No SSH pane.")?;
        if p.info.context.generation != generation || !p.subscribers.contains(&client) {
            return Err("SSH target changed. Refresh before continuing.".into());
        }
        let PaneLocation::Ssh { host, .. } = &p.info.context.location else {
            return Err("Select a managed SSH pane.".into());
        };
        p.check_target()?;
        let viewer = p.viewer.as_ref().ok_or("Missing SSH viewer.")?;
        let attachment = p.attachment.ok_or("Missing SSH attachment.")?;
        p.forwards
            .retain(|f| f.attachment == attachment && f.listener.lock().is_some());
        match action {
            PortAction::List => {}
            PortAction::Open { local, remote } => {
                if p.forwards
                    .iter()
                    .any(|f| f.owner == client && f.remote == remote)
                {
                    return Err("This remote port is already forwarded.".into());
                }
                let route = Route {
                    host: host.clone(),
                    remote,
                    config: self.config.remote.ssh_config.clone(),
                    viewer: Arc::downgrade(viewer),
                    attachment,
                };
                p.forwards.push(Forward::start(id, client, local, route)?);
            }
            PortAction::Close { id } => {
                let idx = p
                    .forwards
                    .iter()
                    .position(|f| f.id == id && f.owner == client)
                    .ok_or("No matching port forward for this pane.")?;
                p.forwards.remove(idx);
            }
        }
        Ok(Reply::PortForwards(
            p.forwards
                .iter()
                .filter(|f| f.owner == client)
                .map(Forward::info)
                .collect(),
        ))
    }
}
