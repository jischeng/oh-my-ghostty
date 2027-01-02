//! The Rex server: it owns sessions, their tabs and split layouts, and the
//! terminals in them. Clients come and go; programs keep running.
//!
//! Threads: one accepts connections; each client has a reader (requests)
//! and a writer (frames queued for it, so a slow client never stalls a
//! program); each pane has a reader (the program's output), a writer (the
//! input queued for it) and a waiter (its exit). All share one [`State`]
//! behind a mutex, held only for in-memory work.
//!
//! Ordering: a pane's output is fed to the server's emulator and queued to
//! its subscribers under the same lock that makes an attaching client's
//! snapshot, so a client sees every byte exactly once after its snapshot.

use std::collections::{BTreeSet, HashMap};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender, TrySendError, channel};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};

use crate::emu::{EmuEvent, Emulator, TextFormat};
use crate::layout;
use crate::osc::{Osc, OscScanner};
use crate::paths::{self, Endpoint};
use crate::status::StatusStore;
use crate::proto::*;

#[cfg(unix)]
mod forwarding;
mod context;
mod execution;
#[cfg(unix)]
mod recovery;
mod submission;
use context::PaneInput;

pub const VERSION: &str = match option_env!("NEX_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

// Shells and programs that query the terminal directly should see the
// same product and version. The server crate has its own version.
pub(crate) const TERM_PROGRAM: &str = "OMG";
pub(crate) const TERM_PROGRAM_VERSION: &str = match option_env!("OMG_VERSION") {
    Some(version) => version,
    None => "1.0.0-alpha.5",
};

/// How the server starts.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// `127.0.0.1:0` picks a free port.
    pub listen: String,
    /// Admission token; random when `None`.
    pub token: Option<String>,
    /// Write `server.json` for local clients.
    pub publish_endpoint: bool,
    /// The shell new panes start (default: the platform's).
    pub shell: Option<Vec<String>>,
    pub scrollback: usize,
    /// Start one session when none exists.
    pub initial_session: bool,
    /// Rex control endpoints: `unix://PATH` or `HOST:PORT`.
    pub rex_listen: Vec<String>,
    /// Allow Rex control on non-loopback TCP listeners.
    pub rex_allow_anonymous: bool,
    #[cfg(unix)]
    pub remote: crate::remote::Config,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            listen: "127.0.0.1:0".into(),
            token: None,
            publish_endpoint: true,
            shell: None,
            scrollback: 10_000,
            initial_session: true,
            rex_listen: Vec::new(),
            rex_allow_anonymous: false,
            #[cfg(unix)]
            remote: crate::remote::Config::from_env(),
        }
    }
}

/// The shell a new pane runs: `NEX_SHELL`, else `pwsh`/`powershell` on
/// Windows and `$SHELL` elsewhere.
pub fn default_shell() -> Vec<String> {
    if let Ok(s) = std::env::var("NEX_SHELL") {
        if !s.trim().is_empty() {
            return s.split_whitespace().map(str::to_owned).collect();
        }
    }
    #[cfg(windows)]
    {
        for candidate in ["pwsh.exe", "powershell.exe"] {
            if which(candidate).is_some() {
                return vec![candidate.to_owned(), "-NoLogo".to_owned()];
            }
        }
        vec![std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())]
    }
    #[cfg(not(windows))]
    {
        vec![std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()), "-l".into()]
    }
}

/// A shell found on this machine, for the app's Shell setting.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ShellChoice {
    pub id: String,
    pub name: String,
    pub command: Vec<String>,
}

/// The shells installed here, in the order the app lists them; on Windows
/// the WSL distributions follow, the default one first.
pub fn available_shells() -> Vec<ShellChoice> {
    let mut out = Vec::new();
    let mut add = |id: &str, name: &str, exe: &str, args: &[&str]| {
        if let Some(path) = which(exe) {
            let mut command = vec![path.to_string_lossy().into_owned()];
            command.extend(args.iter().map(|a| (*a).to_owned()));
            out.push(ShellChoice { id: id.into(), name: name.into(), command });
        }
    };
    #[cfg(windows)]
    {
        add("pwsh", "PowerShell", "pwsh.exe", &["-NoLogo"]);
        add("powershell", "Windows PowerShell", "powershell.exe", &["-NoLogo"]);
        add("nu", "Nushell", "nu.exe", &[]);
        add("cmd", "Command Prompt", "cmd.exe", &[]);
        out.extend(crate::shells::wsl_shells());
    }
    #[cfg(not(windows))]
    {
        add("zsh", "zsh", "zsh", &["-l"]);
        add("bash", "bash", "bash", &["-l"]);
        add("fish", "fish", "fish", &["-l"]);
        add("nu", "Nushell", "nu", &["-l"]);
    }
    out
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| p.is_file())
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn home_dir() -> String {
    dirs::home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into())
}

/// A queued frame, encoded once and shared by every client it goes to.
type Frame = Arc<Vec<u8>>;

fn encode(msg: &ServerMsg) -> Frame {
    let hint = match msg {
        ServerMsg::Snapshot { data, .. } | ServerMsg::Output { data, .. } => data.len() + 16,
        _ => 0,
    };
    Arc::new(encode_frame(msg, hint).unwrap_or_default())
}

/// A frame sink for one client. Normal Nex clients use an unbounded
/// queue. A Rex data stream uses a bounded queue so a client that stops
/// reading cannot grow memory without limit; `Bounded` sets the flag when
/// the queue is full so the stream can close.
#[derive(Clone)]
enum FrameTx {
    Unbounded(Sender<Frame>),
    Bounded(SyncSender<Frame>, Arc<AtomicBool>),
}

impl FrameTx {
    fn send(&self, frame: Frame) -> bool {
        match self {
            Self::Unbounded(tx) => tx.send(frame).is_ok(),
            Self::Bounded(tx, overflow) => match tx.try_send(frame) {
                Ok(()) => true,
                Err(TrySendError::Full(_)) => {
                    overflow.store(true, Ordering::SeqCst);
                    false
                }
                Err(TrySendError::Disconnected(_)) => false,
            },
        }
    }
}

struct Client {
    #[allow(dead_code)]
    name: String,
    tx: FrameTx,
    /// The protocol it speaks; an older one gets the model without what
    /// that protocol lacks (see [`crate::proto::legacy`]).
    protocol: u32,
}

/// What a pane's emulator thread is asked to do. The thread owns the
/// pane's libghostty terminal and its subscribers, so output, snapshots
/// and subscriptions are ordered by this one queue: a client attaching
/// gets a snapshot of everything before its `Attach`, then every byte
/// after it.
enum EmuCmd {
    Output(Vec<u8>),
    /// The program's output ended. Dropping the sender tells who waits.
    Drained(Sender<()>),
    Attach { client: ClientId, tx: FrameTx },
    Detach { client: ClientId },
    Resize { cols: u16, rows: u16, cell: Option<(u16, u16)> },
    Clear { screen: bool },
    Format { format: TextFormat, reply: Sender<Result<String, String>> },
    /// Whether the program asked for bracketed paste (DECSET 2004).
    BracketedPaste { reply: Sender<bool> },
}

enum Process {
    Local(Box<dyn ChildKiller + Send + Sync>),
    #[cfg(unix)]
    Viewer(Sender<Stop>),
}

#[derive(Clone, Copy)]
enum Stop {
    Close,
    Detach,
}

struct Pane {
    info: PaneInfo,
    emu: Sender<EmuCmd>,
    input: PaneInput,
    master: Box<dyn MasterPty + Send>,
    process: Process,
    /// Clients subscribed to its output (the emulator thread keeps their
    /// queues).
    subscribers: BTreeSet<ClientId>,
    /// The title the program set; the info's title falls back to the
    /// program's name.
    program_title: Option<String>,
    #[cfg(unix)]
    forwards: Vec<forwarding::Forward>,
    last_output: Instant,
    /// Each client's declared size, so ownership can move back.
    sizes: HashMap<ClientId, Size>,
    /// The owner's cell size in pixels; `None` for an owner on protocol 6,
    /// which gets the default.
    cell: Option<(u16, u16)>,
    command: Vec<String>,
    /// The initial executable name (shell) spawned for the pane; used as the
    /// fallback when live foreground process inspection returns nothing.
    start_program: String,
    start_cwd: String,
    #[cfg(unix)]
    viewer: Option<Arc<crate::remote::Viewer>>,
    #[cfg(unix)]
    attachment: Option<u64>,
    #[cfg(unix)]
    recoverable: bool,
    /// When the running shell command started (OSC 133 B/C).
    command_started: Option<Instant>,
    /// The records OSC 7501 reports leave, and the brief they derive.
    status: StatusStore,
    /// Stay open when the program ends (`rex run --keep-open`), showing
    /// its last screen, instead of closing with it.
    keep_open: bool,
}

impl Pane {
    /// Stop only the local process. A server shutdown or a failed
    /// startup must never end a remote session.
    fn stop(&mut self) {
        self.finish(Stop::Detach);
    }

    /// The user explicitly discarded this pane, tab or session.
    fn close(mut self) {
        self.finish(Stop::Close);
    }

    fn finish(&mut self, reason: Stop) {
        #[cfg(not(unix))]
        let _ = reason;
        // An exited process was reaped and its PID may have been reused.
        if self.info.exited.is_some() {
            return;
        }
        match &mut self.process {
            Process::Local(killer) => {
                let _ = killer.kill();
            }
            #[cfg(unix)]
            Process::Viewer(tx) => {
                self.input.transition(false);
                // Only the viewer's waiter may signal or reap its child.
                let _ = tx.send(reason);
            }
        }
    }
}

struct Session {
    id: SessionId,
    #[allow(dead_code)]
    name: String,
    auto_name: bool,
    tabs: Vec<TabInfo>,
    active_tab: TabId,
    created_at: u64,
    last_active_at: u64,
    /// Running panes in none of its tabs (Rex's detached blocks).
    hidden: Vec<PaneId>,
}

pub struct State {
    next_id: u64,
    version: u64,
    dirty: bool,
    sessions: Vec<Session>,
    panes: HashMap<PaneId, Pane>,
    clients: HashMap<ClientId, Client>,
    /// Includes viewers finishing an explicit close after their pane was removed.
    #[cfg(unix)]
    viewer_threads: Vec<thread::JoinHandle<()>>,
    info: ServerInfo,
    config: ServerConfig,
    /// The shell chosen in the app (`SetShell`), over the configured one.
    chosen_shell: Option<Vec<String>>,
    /// The tiled pane each tab last focused: where focus returns when a
    /// floating pane hides or closes.
    last_tiled: HashMap<TabId, PaneId>,
    token: String,
    stopping: bool,
    weak: Option<std::sync::Weak<Mutex<State>>>,
    /// `REX_SERVER` for new panes: the Rex control endpoint Nex's `rex`
    /// command (and Rex's own) reaches this server at.
    rex_server: Option<String>,
    /// The exit codes of programs that ended lately, so `rex wait` can
    /// report one after its pane has closed. Oldest first, bounded.
    exit_codes: std::collections::VecDeque<(PaneId, i32)>,
    executions: usize,
    #[cfg(unix)]
    recovery: Option<recovery::Store>,
}

impl State {
    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn touch(&mut self) {
        self.dirty = true;
        #[cfg(unix)]
        if let Some(store) = &mut self.recovery {
            store.dirty = true;
        }
    }

    fn remember_exit(&mut self, pane: PaneId, code: i32) {
        const KEEP: usize = 256;
        self.exit_codes.retain(|(p, _)| *p != pane);
        self.exit_codes.push_back((pane, code));
        while self.exit_codes.len() > KEEP {
            self.exit_codes.pop_front();
        }
    }

    /// The exit code of a pane's program, once it ended.
    fn exit_code(&self, pane: PaneId) -> Option<i32> {
        self.exit_codes.iter().rev().find(|(p, _)| *p == pane).map(|(_, c)| *c)
    }

    fn model(&self) -> Model {
        let now = Instant::now();
        let mut panes: Vec<PaneInfo> = self
            .panes
            .values()
            .map(|p| {
                let mut info = p.info.clone();
                info.last_output_ms = now.duration_since(p.last_output).as_millis() as u64;
                if p.status.auth_prompt() {
                    info.password_input = Some(true);
                }
                info
            })
            .collect();
        panes.sort_by_key(|p| p.id);
        Model {
            version: self.version,
            sessions: self
                .sessions
                .iter()
                .map(|s| SessionInfo {
                    id: s.id,
                    name: s.name.clone(),
                    auto_name: s.auto_name,
                    tabs: s.tabs.clone(),
                    active_tab: s.active_tab,
                    created_at: s.created_at,
                    last_active_at: s.last_active_at,
                    hidden: s.hidden.clone(),
                })
                .collect(),
            panes,
        }
    }

    fn broadcast(&self, frame: &Frame) {
        for c in self.clients.values() {
            c.tx.send(frame.clone());
        }
    }

    fn send_to(&self, client: ClientId, msg: &ServerMsg) {
        if let Some(c) = self.clients.get(&client) {
            c.tx.send(encode(msg));
        }
    }

    /// Refreshes each pane's `info.program` from the PTY's current foreground
    /// process group so commands that do not emit OSC titles (e.g. `nsh`,
    /// `vim`, `cargo`) still surface their live executable name and icon.
    fn refresh_foreground_programs(&mut self) {
        let mut changed = false;
        for p in self.panes.values_mut() {
            if p.info.exited.is_some() {
                continue;
            }
            let current = foreground_program(p.master.as_ref());
            if let Some(current) = &current {
                changed |= p.observe_program(current);
            }
            changed |= p.refresh_input();
            let Some(current) = current else { continue };
            if p.info.program != current {
                p.info.program = current;
                if p.program_title.is_none() {
                    p.info.title = p.info.program.clone();
                }
                changed = true;
            }
        }
        if changed {
            self.dirty = true;
        }
    }

    fn flush_model(&mut self) {
        if !self.dirty {
            return;
        }
        #[cfg(unix)]
        self.checkpoint();
        self.dirty = false;
        #[cfg(unix)]
        for p in self.panes.values_mut().filter(|p| !p.forwards.is_empty()) {
            p.forwards.retain(|forward| {
                p.info.context.state == ConnectionState::Ready
                    && p.attachment == Some(forward.attachment)
            });
        }
        self.version += 1;
        let model = self.model();
        let frame = encode(&ServerMsg::Model(model.clone()));
        let mut legacy: HashMap<u32, Frame> = HashMap::new();
        for c in self.clients.values() {
            if c.protocol < MODEL_PROTOCOL {
                let f = legacy
                    .entry(c.protocol)
                    .or_insert_with(|| Arc::new(crate::proto::legacy::model_frame(&model, c.protocol).unwrap_or_default()));
                c.tx.send(f.clone());
            } else {
                c.tx.send(frame.clone());
            }
        }
    }

    fn session_mut(&mut self, id: SessionId) -> Option<&mut Session> {
        self.sessions.iter_mut().find(|s| s.id == id)
    }

    fn find_tab(&self, tab: TabId) -> Option<(usize, usize)> {
        self.sessions.iter().enumerate().find_map(|(si, s)| {
            s.tabs.iter().position(|t| t.id == tab).map(|ti| (si, ti))
        })
    }

    fn find_pane_tab(&self, pane: PaneId) -> Option<(usize, usize)> {
        self.sessions.iter().enumerate().find_map(|(si, s)| {
            s.tabs.iter().position(|t| t.holds(pane)).map(|ti| (si, ti))
        })
    }

    fn spawn_pane(&mut self, cwd: Option<String>, command: Option<Vec<String>>) -> Result<PaneId, String> {
        self.launch(cwd, command, None)
    }

    fn launch(&mut self, cwd: Option<String>, command: Option<Vec<String>>, ssh: Option<(String, Option<String>)>) -> Result<PaneId, String> {
        let id = self.id();
        let cwd = cwd.filter(|c| Path::new(c).is_dir()).unwrap_or_else(home_dir);
        #[cfg(not(unix))]
        if ssh.is_some() {
            return Err("OMG SSH requires a Unix session server".into());
        }
        #[cfg(unix)]
        let viewer = ssh.map(|(host, dir)| {
            crate::remote::Viewer::new(&self.config.remote, host, dir, Path::new(&cwd))
        }).transpose().map_err(|e| e.to_string())?;
        self.launch_pty(id, cwd, command, #[cfg(unix)] viewer)
    }

    fn launch_pty(
        &mut self, id: PaneId, cwd: String, command: Option<Vec<String>>,
        #[cfg(unix)] viewer: Option<crate::remote::Viewer>,
    ) -> Result<PaneId, String> {
        let command = command
            .filter(|c| !c.is_empty())
            .or_else(|| self.chosen_shell.clone())
            .or_else(|| self.config.shell.clone())
            .unwrap_or_else(default_shell);
        // The outer PTY always starts locally. Only omgd sees a remote cwd.
        #[cfg(unix)]
        let viewer = viewer.map(Arc::new);
        #[cfg(unix)]
        let command = match &viewer {
            Some(viewer) => viewer.command().map_err(|e| e.to_string())?,
            None => command,
        };
        let (cols, rows) = (80u16, 24u16);
        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| format!("could not open a terminal: {e}"))?;
        let mut cmd = CommandBuilder::new(&command[0]);
        cmd.args(&command[1..]);
        cmd.cwd(&cwd);
        let stripped = stripped_launcher_env_keys(|k| std::env::var_os(k));
        for key in &stripped {
            cmd.env_remove(key);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", TERM_PROGRAM);
        cmd.env("TERM_PROGRAM_VERSION", TERM_PROGRAM_VERSION);
        #[cfg(target_os = "macos")]
        {
            let has_locale = ["LANG", "LC_ALL", "LC_CTYPE"]
                .iter()
                .any(|k| !stripped.contains(k) && std::env::var_os(k).is_some_and(|v| !v.is_empty()));
            if !has_locale {
                cmd.env("LANG", default_lang());
            }
        }
        cmd.env("NEX_PANE_ID", id.to_string());
        cmd.env("NEX", "1");
        // Keep Rex plugins working. Give local agents a separate, absolute
        // entry point even when a login shell reorders PATH. Never inherit
        // another terminal's routing hints or pass them to an SSH viewer.
        for key in ["REX_BLOCK", "OMG_CLI", "OMG_PANE_ID", "OMG_SERVER_PID"] {
            cmd.env_remove(key);
        }
        #[cfg(unix)]
        let local = viewer.is_none();
        #[cfg(not(unix))]
        let local = true;
        if local && self.config.publish_endpoint
            && let Some(dir) = rex_command_dir()
        {
            cmd.env("PATH", crate::paths::path_with_first(dir));
            cmd.env("REX_BLOCK", id.to_string());
            cmd.env("NEX_HOME", crate::paths::home());
            cmd.env("OMG_CLI", dir.join(if cfg!(windows) { "omg.cmd" } else { "omg" }));
            cmd.env("OMG_PANE_ID", id.to_string());
            cmd.env("OMG_SERVER_PID", self.info.pid.to_string());
        }
        // Where `rex` reaches this server. A Rex session the server was
        // started from must not leak into its panes.
        cmd.env_remove("REX_SESSION");
        cmd.env_remove("REX_WINDOW");
        match &self.rex_server {
            Some(server) if local => cmd.env("REX_SERVER", server),
            _ => cmd.env_remove("REX_SERVER"),
        }
        #[cfg(unix)]
        if let Some(viewer) = &viewer {
            for (key, value) in viewer.environment() {
                cmd.env(key, value);
            }
        }
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("could not start {}: {e}", command[0]))?;
        drop(pair.slave);
        let pid = child.process_id();
        let killer = child.clone_killer();
        let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

        #[cfg(unix)]
        let readiness = viewer.as_ref().and_then(|v| v.restored_ready.clone());
        #[cfg(not(unix))]
        let readiness = None;
        #[cfg(unix)]
        let restoring = readiness.is_some();
        let input_tx = PaneInput::start(id, writer, readiness)?;
        let (emu_tx, emu_rx) = channel::<EmuCmd>();
        let (drained_tx, drained_rx) = channel::<()>();

        let program = Path::new(&command[0])
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| command[0].clone());
        let context = context::initial(&program, &command);
        #[cfg(unix)]
        let context = match &viewer {
            Some(v) => PaneContext { location: v.location(), state: ConnectionState::Connecting, generation: random_token() },
            None => context,
        };
        let (password_input, foreground_pid) = context::local_input(pair.master.as_ref(), &context);
        let info = PaneInfo {
            id,
            name: None,
            title: program.clone(),
            cwd: context::initial_cwd(&context, pid, &cwd),
            context,
            program: program.clone(),
            pid,
            cols,
            rows,
            exited: None,
            activity: Activity::Idle,
            activity_message: None,
            progress: None,
            bell: false,
            owner: None,
            last_output_ms: 0,
            at_prompt: false,
            password_input,
            foreground_pid,
            program_status: None,
        };
        self.panes.insert(
            id,
            Pane {
                info,
                emu: emu_tx.clone(),
                input: input_tx.clone(),
                master: pair.master,
                process: Process::Local(killer),
                subscribers: BTreeSet::new(),
                program_title: None,
                #[cfg(unix)]
                forwards: Vec::new(),
                last_output: Instant::now(),
                sizes: HashMap::new(),
                cell: None,
                command,
                start_program: program,
                start_cwd: cwd.clone(),
                #[cfg(unix)]
                viewer: viewer.clone(),
                #[cfg(unix)]
                attachment: None,
                #[cfg(unix)]
                recoverable: restoring,
                command_started: None,
                status: StatusStore::new(),
                keep_open: false,
            },
        );

        let weak = self.weak.clone().expect("state handle");
        let scrollback = self.config.scrollback;
        thread::Builder::new()
            .name(format!("pane-{id}-emu"))
            .spawn(move || pane_emulator(weak, id, cols, rows, scrollback, emu_rx, input_tx))
            .map_err(|e| e.to_string())?;
        thread::Builder::new()
            .name(format!("pane-{id}-out"))
            .spawn(move || pane_reader(reader, emu_tx, drained_tx))
            .map_err(|e| e.to_string())?;
        let weak = self.weak.clone().expect("state handle");
        let mut child = child;
        #[cfg(unix)]
        let (close_tx, close_rx) = viewer.as_ref().map(|_| channel()).unzip();
        let waiter = thread::Builder::new()
            .name(format!("pane-{id}-wait"))
            .spawn(move || {
                #[cfg(unix)]
                if let (Some(viewer), Some(stop)) = (viewer, close_rx) {
                    context::watch_viewer(&weak, id, &viewer, Path::new(&cwd), child.as_mut(), stop);
                }
                let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
                if let Some(state) = weak.upgrade() {
                    // The last output first. Its end may not come: a program
                    // left in the background can keep the terminal open.
                    let _ = drained_rx.recv_timeout(Duration::from_millis(60));
                    pane_exited(&state, id, code);
                }
            })
            .map_err(|e| {
                if let Some(mut pane) = self.panes.remove(&id) {
                    pane.stop();
                }
                e.to_string()
            })?;
        #[cfg(unix)]
        if let Some(tx) = close_tx {
            self.panes.get_mut(&id).unwrap().process = Process::Viewer(tx);
            self.viewer_threads.retain(|t| !t.is_finished());
            self.viewer_threads.push(waiter);
        }
        #[cfg(not(unix))]
        drop(waiter);
        self.touch();
        Ok(id)
    }

    fn create_session(&mut self, name: Option<String>, cwd: Option<String>, command: Option<Vec<String>>) -> Result<(SessionId, TabId, PaneId), String> {
        let pane = self.spawn_pane(cwd, command)?;
        let sid = self.id();
        let tid = self.id();
        let name = name.filter(|n| !n.trim().is_empty());
        let auto_name = name.is_none();
        let name = name.unwrap_or_else(|| self.fresh_session_name());
        self.sessions.push(Session {
            id: sid,
            name,
            auto_name,
            tabs: vec![TabInfo::new(tid, pane)],
            active_tab: tid,
            created_at: now_secs(),
            last_active_at: now_secs(),
            hidden: Vec::new(),
        });
        self.touch();
        Ok((sid, tid, pane))
    }

    /// Two words, as Rex names sessions (`lunar-basin`).
    fn fresh_session_name(&self) -> String {
        use rand::seq::IndexedRandom;
        const A: &[&str] = &[
            "lunar", "amber", "quiet", "swift", "cobalt", "misty", "golden", "silver", "velvet", "crimson",
            "hollow", "bright", "ancient", "frozen", "gentle", "hidden", "wild", "polar", "solar", "coral",
        ];
        const B: &[&str] = &[
            "basin", "harbor", "meadow", "ridge", "forest", "canyon", "delta", "summit", "valley", "lagoon",
            "glacier", "prairie", "island", "cove", "mesa", "fjord", "grove", "reef", "tundra", "orchard",
        ];
        let mut rng = rand::rng();
        for _ in 0..32 {
            let name = format!("{}-{}", A.choose(&mut rng).unwrap(), B.choose(&mut rng).unwrap());
            if !self.sessions.iter().any(|s| s.name == name) {
                return name;
            }
        }
        format!("session-{}", self.next_id + 1)
    }

    /// Removes a pane from its tab (closing the tab, and the session with
    /// its last tab) and stops its program.
    fn close_pane(&mut self, pane: PaneId) {
        self.unlink(pane);
        for s in &mut self.sessions {
            s.hidden.retain(|p| *p != pane);
        }
        if let Some(p) = self.panes.remove(&pane) {
            p.close();
        }
        self.touch();
    }

    /// The session a hidden pane is in.
    fn hidden_session(&self, pane: PaneId) -> Option<usize> {
        self.sessions.iter().position(|s| s.hidden.contains(&pane))
    }

    /// Takes a pane out of its tab, closing the tab (and the session with
    /// its last tab) when it was the tab's last pane. The pane runs on.
    fn unlink(&mut self, pane: PaneId) {
        if let Some((si, ti)) = self.find_pane_tab(pane) {
            let back = self.last_tiled.get(&self.sessions[si].tabs[ti].id).copied();
            let tab = &mut self.sessions[si].tabs[ti];
            let order = tab.layout.panes();
            if tab.float(pane).is_some() {
                tab.floats.retain(|f| f.pane != pane);
                if tab.focused == pane {
                    tab.focused = refocus(tab, back);
                }
            } else if layout::remove(&mut tab.layout, pane) {
                if tab.zoomed == Some(pane) {
                    tab.zoomed = None;
                }
                if tab.focused == pane {
                    let i = order.iter().position(|p| *p == pane).unwrap_or(0);
                    let remaining = tab.layout.panes();
                    tab.focused = remaining[i.saturating_sub(1).min(remaining.len() - 1)];
                }
            } else if let Some(top) = tab.floats.pop() {
                // The last tiled pane went: the top float takes the tab.
                tab.layout = Layout::Pane(top.pane);
                tab.focused = top.pane;
                tab.zoomed = None;
            } else {
                self.remove_tab(si, ti);
            }
        }
    }

    /// Removes a tab, stopping its floating panes (its tiled ones are the
    /// caller's).
    fn remove_tab(&mut self, si: usize, ti: usize) {
        let s = &mut self.sessions[si];
        let removed = s.tabs.remove(ti);
        self.last_tiled.remove(&removed.id);
        for f in &removed.floats {
            if let Some(p) = self.panes.remove(&f.pane) {
                p.close();
            }
        }
        let s = &mut self.sessions[si];
        if s.tabs.is_empty() {
            // Its hidden panes go with it.
            let s = self.sessions.remove(si);
            for p in s.hidden {
                if let Some(pane) = self.panes.remove(&p) {
                    pane.close();
                }
            }
        } else if s.active_tab == removed.id {
            s.active_tab = s.tabs[ti.min(s.tabs.len() - 1)].id;
        }
        self.touch();
    }

    /// Moves a tab to another session. The one it leaves stays, without tabs
    /// when that was its last (Rex): only closing a tab closes its session.
    fn move_tab_to_session(&mut self, tab: TabId, session: SessionId, index: Option<usize>) -> Result<(), String> {
        let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
        if self.sessions[si].id == session {
            return Err("the tab is already in this session".into());
        }
        if self.session_mut(session).is_none() {
            return Err("no such session".into());
        }
        let src = &mut self.sessions[si];
        let moved = src.tabs.remove(ti);
        if src.active_tab == tab {
            src.active_tab = src.tabs.get(ti).or(src.tabs.last()).map_or(0, |t| t.id);
        }
        let dst = self.session_mut(session).ok_or("no such session")?;
        let at = index.unwrap_or(dst.tabs.len()).min(dst.tabs.len());
        if dst.tabs.is_empty() {
            dst.active_tab = tab;
        }
        dst.tabs.insert(at, moved);
        self.touch();
        Ok(())
    }

    fn close_tab(&mut self, tab: TabId) -> Result<(), String> {
        let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
        let panes = self.sessions[si].tabs[ti].panes();
        self.remove_tab(si, ti);
        for p in panes {
            if let Some(pane) = self.panes.remove(&p) {
                pane.close();
            }
        }
        Ok(())
    }

    fn close_session(&mut self, session: SessionId) -> Result<(), String> {
        let si = self.sessions.iter().position(|s| s.id == session).ok_or("no such session")?;
        let s = self.sessions.remove(si);
        for p in s.tabs.iter().flat_map(|t| t.panes()).chain(s.hidden) {
            if let Some(pane) = self.panes.remove(&p) {
                pane.close();
            }
        }
        self.touch();
        Ok(())
    }

    fn pane_cwd(&self, pane: PaneId) -> Option<String> {
        self.panes.get(&pane).filter(|p| p.info.context.is_local()).map(|p| p.info.cwd.clone())
    }

    fn focus(&mut self, pane: PaneId) {
        if let Some((si, ti)) = self.find_pane_tab(pane) {
            let s = &mut self.sessions[si];
            s.active_tab = s.tabs[ti].id;
            s.last_active_at = now_secs();
            let tab = &mut s.tabs[ti];
            tab.focused = pane;
            if tab.zoomed.is_some_and(|z| z != pane) && tab.float(pane).is_none() {
                tab.zoomed = None;
            }
            if let Some(i) = tab.floats.iter().position(|f| f.pane == pane) {
                // A focused float shows, on top of the others.
                let mut f = tab.floats.remove(i);
                f.minimized = false;
                tab.floats.push(f);
            } else {
                self.last_tiled.insert(tab.id, pane);
            }
            self.touch();
        }
    }

    fn new_tab(&mut self, session: SessionId, after: Option<TabId>, cwd: Option<String>, command: Option<Vec<String>>, host: Option<String>) -> Result<Reply, String> {
        let si = self.sessions.iter().position(|s| s.id == session).ok_or("no such session")?;
        let pane = self.launch(cwd, command, host.map(|h| (h, None)))?;
        let tid = self.id();
        let s = &mut self.sessions[si];
        let at = after
            .and_then(|a| s.tabs.iter().position(|t| t.id == a))
            .map(|i| i + 1)
            .unwrap_or(s.tabs.len());
        s.tabs.insert(at, TabInfo::new(tid, pane));
        s.active_tab = tid;
        s.last_active_at = now_secs();
        self.touch();
        Ok(Reply::Tab(tid, pane))
    }

    fn split(&mut self, pane: PaneId, direction: SplitDirection, share: Option<f32>, cwd: Option<String>, local: bool) -> Result<Reply, String> {
        let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
        if self.sessions[si].tabs[ti].float(pane).is_some() {
            return Err("a floating pane does not split".into());
        }
        let aspect = self
            .panes
            .get(&pane)
            .map(|p| (p.info.cols as f32 * 0.5) / (p.info.rows.max(1) as f32))
            .unwrap_or(1.0);
        let new = if local {
            self.spawn_pane(self.pane_cwd(pane), None)?
        } else {
            self.spawn_split(pane, cwd, None)?
        };
        let tab = &mut self.sessions[si].tabs[ti];
        layout::split(&mut tab.layout, pane, new, direction, share.unwrap_or(0.5), aspect);
        tab.focused = new;
        tab.zoomed = None;
        self.touch();
        Ok(Reply::Pane(new))
    }

    fn handle(&mut self, client: ClientId, req: Request) -> Reply {
        match self.handle_inner(client, req) {
            Ok(r) => r,
            Err(e) => Reply::Error(e),
        }
    }

    fn handle_inner(&mut self, client: ClientId, req: Request) -> Result<Reply, String> {
        Ok(match req {
            Request::PortForward { pane, generation, action } => {
                #[cfg(unix)]
                { self.port_forward(client, pane, &generation, action)? }
                #[cfg(not(unix))]
                {
                    let _ = (client, pane, generation, action);
                    return Err("SSH forwarding requires a Unix session server".into());
                }
            }
            Request::ServerInfo => {
                let mut info = self.info.clone();
                info.clients = self.clients.len() as u32;
                Reply::ServerInfo(info)
            }
            Request::SetShell { command } => {
                let command = command.filter(|c| !c.is_empty());
                if self.config.publish_endpoint {
                    if let Err(e) = crate::paths::write_shell(command.as_deref()) {
                        log::warn!("could not keep the shell: {e}");
                    }
                }
                self.info.default_shell = command.clone().or_else(|| self.config.shell.clone()).unwrap_or_else(default_shell).join(" ");
                self.chosen_shell = command;
                Reply::Ok
            }
            Request::CreateSession { name, cwd, command } => {
                let (s, t, p) = self.create_session(name, cwd, command)?;
                Reply::Session(s, t, p)
            }
            Request::RenameSession { session, name } => {
                let name = name.trim().to_owned();
                if name.is_empty() {
                    return Err("a session needs a name".into());
                }
                let session = self.session_mut(session).ok_or("no such session")?;
                session.name = name;
                session.auto_name = false;
                self.touch();
                Reply::Ok
            }
            Request::CloseSession { session } => {
                self.close_session(session)?;
                Reply::Ok
            }
            Request::NewTab { session, cwd, after, command } => {
                self.new_tab(session, after, cwd, command, None)?
            }
            Request::NewSshTab { session, after, host } => {
                self.new_tab(session, after, None, None, Some(host))?
            }
            Request::CloseTab { tab } => {
                self.close_tab(tab)?;
                Reply::Ok
            }
            Request::RenameTab { tab, name } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                self.sessions[si].tabs[ti].name = name.map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
                self.touch();
                Reply::Ok
            }
            Request::MoveTab { tab, index } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                let s = &mut self.sessions[si];
                let t = s.tabs.remove(ti);
                let index = index.min(s.tabs.len());
                s.tabs.insert(index, t);
                self.touch();
                Reply::Ok
            }
            Request::MoveTabToSession { tab, session, index } => {
                self.move_tab_to_session(tab, session, index)?;
                Reply::Ok
            }
            Request::SelectTab { tab } => {
                let (si, _) = self.find_tab(tab).ok_or("no such tab")?;
                self.sessions[si].active_tab = tab;
                self.sessions[si].last_active_at = now_secs();
                self.touch();
                Reply::Ok
            }
            Request::MuteTab { tab, muted } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                self.sessions[si].tabs[ti].muted = muted;
                self.touch();
                Reply::Ok
            }
            Request::Split { pane, direction, share, cwd } => self.split(pane, direction, share, cwd, false)?,
            Request::SplitLocal { pane, direction, share } => self.split(pane, direction, share, None, true)?,
            Request::ClosePane { pane } => {
                if !self.panes.contains_key(&pane) {
                    return Err("no such pane".into());
                }
                self.close_pane(pane);
                Reply::Ok
            }
            Request::FocusPane { pane } => {
                self.focus(pane);
                Reply::Ok
            }
            Request::FocusDirection { pane, direction } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                let next = layout::neighbor_around(&self.sessions[si].tabs[ti].layout, pane, direction);
                match next {
                    Some(n) => {
                        self.focus(n);
                        Reply::Pane(n)
                    }
                    None => Reply::Pane(pane),
                }
            }
            Request::SetShares { tab, path, shares } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                if !layout::set_shares(&mut self.sessions[si].tabs[ti].layout, &path, &shares) {
                    return Err("no such split".into());
                }
                self.touch();
                Reply::Ok
            }
            Request::ResizePane { pane, direction, amount } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                layout::resize(&mut self.sessions[si].tabs[ti].layout, pane, direction, amount);
                self.touch();
                Reply::Ok
            }
            Request::Balance { tab } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                layout::balance(&mut self.sessions[si].tabs[ti].layout);
                self.touch();
                Reply::Ok
            }
            Request::Zoom { pane, zoom } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                if self.sessions[si].tabs[ti].float(pane).is_some() {
                    // A float is above the split already: nothing to zoom.
                    return Ok(Reply::Ok);
                }
                let tab = &mut self.sessions[si].tabs[ti];
                let on = zoom.unwrap_or(tab.zoomed != Some(pane));
                tab.zoomed = on.then_some(pane).filter(|_| tab.layout.panes().len() > 1);
                tab.focused = pane;
                self.touch();
                Reply::Ok
            }
            Request::NewFloat { tab, bounds, cwd, command } => {
                let (si, ti) = self.find_tab(tab).ok_or("no such tab")?;
                let focused = self.sessions[si].tabs[ti].focused;
                let cwd = cwd.or_else(|| self.pane_cwd(focused));
                let pane = self.spawn_pane(cwd, command)?;
                self.sessions[si].tabs[ti].floats.push(Float { pane, bounds: clamp_bounds(bounds), minimized: false });
                self.focus(pane);
                Reply::Pane(pane)
            }
            Request::FloatPane { pane, bounds } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                let back = self.last_tiled.get(&self.sessions[si].tabs[ti].id).copied();
                let tab = &mut self.sessions[si].tabs[ti];
                if tab.float(pane).is_some() {
                    return Ok(Reply::Ok);
                }
                if !layout::remove(&mut tab.layout, pane) {
                    return Err("the tab's last tiled pane cannot float".into());
                }
                if tab.zoomed == Some(pane) {
                    tab.zoomed = None;
                }
                tab.floats.push(Float { pane, bounds: clamp_bounds(bounds.unwrap_or(CENTERED)), minimized: false });
                if back == Some(pane) {
                    let first = tab.layout.panes()[0];
                    let id = tab.id;
                    self.last_tiled.insert(id, first);
                }
                self.focus(pane);
                Reply::Ok
            }
            Request::MinimizeFloat { pane, minimized } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                if self.sessions[si].tabs[ti].float(pane).is_none() {
                    return Err("the pane is not floating".into());
                }
                if minimized {
                    let back = self.last_tiled.get(&self.sessions[si].tabs[ti].id).copied();
                    let tab = &mut self.sessions[si].tabs[ti];
                    if let Some(f) = tab.floats.iter_mut().find(|f| f.pane == pane) {
                        f.minimized = true;
                    }
                    if tab.focused == pane {
                        tab.focused = refocus(tab, back);
                    }
                    self.touch();
                } else {
                    self.focus(pane);
                }
                Reply::Ok
            }
            Request::DockPane { pane, target, direction } if self.hidden_session(pane).is_some() => {
                // A hidden pane comes back as a new split beside the target.
                let (si, ti) = self.find_pane_tab(target).ok_or("no such pane")?;
                if !self.sessions[si].tabs[ti].layout.contains(target) {
                    return Err("a hidden pane docks beside a tiled pane".into());
                }
                let aspect = self
                    .panes
                    .get(&target)
                    .map(|p| (p.info.cols as f32 * 0.5) / (p.info.rows.max(1) as f32))
                    .unwrap_or(1.0);
                for s in &mut self.sessions {
                    s.hidden.retain(|p| *p != pane);
                }
                let tab = &mut self.sessions[si].tabs[ti];
                layout::split(&mut tab.layout, target, pane, direction, 0.5, aspect);
                tab.zoomed = None;
                self.focus(pane);
                Reply::Ok
            }
            Request::NewHiddenPane { session, cwd, command } => {
                let s = self.sessions.iter().find(|s| s.id == session).ok_or("no such session")?;
                let focused = s.tabs.iter().find(|t| t.id == s.active_tab).map(|t| t.focused);
                let cwd = cwd.or_else(|| focused.and_then(|p| self.pane_cwd(p)));
                let pane = self.spawn_pane(cwd, command)?;
                self.session_mut(session).ok_or("no such session")?.hidden.push(pane);
                self.touch();
                Reply::Pane(pane)
            }
            Request::HidePane { pane } => {
                if self.hidden_session(pane).is_some() {
                    return Ok(Reply::Ok);
                }
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                let tab = &self.sessions[si].tabs[ti];
                if tab.float(pane).is_none() && tab.layout.panes().len() == 1 {
                    return Err("the tab's last tiled pane cannot be hidden".into());
                }
                let tab_id = tab.id;
                if self.last_tiled.get(&tab_id) == Some(&pane) {
                    self.last_tiled.remove(&tab_id);
                }
                self.unlink(pane);
                self.sessions[si].hidden.push(pane);
                self.touch();
                Reply::Ok
            }
            Request::DockPane { pane, target, direction } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                let aspect = self
                    .panes
                    .get(&target)
                    .map(|p| (p.info.cols as f32 * 0.5) / (p.info.rows.max(1) as f32))
                    .unwrap_or(1.0);
                let tab = &mut self.sessions[si].tabs[ti];
                if !tab.layout.contains(target) {
                    return Err("panes are in different tabs".into());
                }
                if tab.float(pane).is_some() {
                    // A floating pane docks as a new split beside the target.
                    tab.floats.retain(|f| f.pane != pane);
                    layout::split(&mut tab.layout, target, pane, direction, 0.5, aspect);
                    tab.focused = pane;
                    tab.zoomed = None;
                    self.last_tiled.insert(tab.id, pane);
                    self.touch();
                } else if layout::dock(&mut tab.layout, pane, target, direction, aspect) {
                    tab.focused = pane;
                    tab.zoomed = None;
                    self.touch();
                }
                Reply::Ok
            }
            Request::SwapPanes { a, b } => {
                let (si, ti) = self.find_pane_tab(a).ok_or("no such pane")?;
                let tab = &mut self.sessions[si].tabs[ti];
                if !tab.layout.contains(b) || !tab.layout.contains(a) {
                    return Err("panes are in different tabs, or floating".into());
                }
                layout::swap(&mut tab.layout, a, b);
                self.touch();
                Reply::Ok
            }
            Request::SwapDirection { pane, direction } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                let tab = &mut self.sessions[si].tabs[ti];
                if let Some(other) = layout::neighbor(&tab.layout, pane, direction) {
                    layout::swap(&mut tab.layout, pane, other);
                    self.touch();
                }
                Reply::Ok
            }
            Request::MovePaneToTab { pane, tab } => {
                let (si, ti) = self.find_pane_tab(pane).ok_or("no such pane")?;
                if self.sessions[si].tabs[ti].float(pane).is_some() {
                    return Err("dock the floating pane first".into());
                }
                let session_id = self.sessions[si].id;
                // Take it out of its tab.
                let src = &mut self.sessions[si].tabs[ti];
                if src.layout.panes().len() == 1 && tab.is_none() {
                    return Ok(Reply::Ok);
                }
                let emptied = !layout::remove(&mut src.layout, pane);
                if !emptied {
                    if src.focused == pane {
                        src.focused = src.layout.panes()[0];
                    }
                    if src.zoomed == Some(pane) {
                        src.zoomed = None;
                    }
                }
                let src_id = src.id;
                match tab {
                    Some(dst) => {
                        let (dsi, dti) = self.find_tab(dst).ok_or("no such tab")?;
                        let d = &mut self.sessions[dsi].tabs[dti];
                        let target = if d.layout.contains(d.focused) { d.focused } else { d.layout.panes()[0] };
                        layout::split(&mut d.layout, target, pane, SplitDirection::Right, 0.5, 1.0);
                        d.focused = pane;
                        self.sessions[dsi].active_tab = dst;
                    }
                    None => {
                        let tid = self.id();
                        let s = self.session_mut(session_id).ok_or("no such session")?;
                        let at = s.tabs.iter().position(|t| t.id == src_id).map(|i| i + 1).unwrap_or(s.tabs.len());
                        s.tabs.insert(at, TabInfo::new(tid, pane));
                        s.active_tab = tid;
                    }
                }
                if emptied && let Some((si, ti)) = self.find_tab(src_id) {
                    self.remove_tab(si, ti);
                }
                self.touch();
                Reply::Ok
            }
            Request::RenamePane { pane, name } => {
                let p = self.panes.get_mut(&pane).ok_or("no such pane")?;
                p.info.name = name.map(|n| n.trim().to_owned()).filter(|n| !n.is_empty());
                self.touch();
                Reply::Ok
            }
            Request::MarkSeen { pane } => {
                let p = self.panes.get_mut(&pane).ok_or("no such pane")?;
                if p.info.bell || p.info.activity == Activity::Done || p.info.activity == Activity::Error {
                    p.info.bell = false;
                    if matches!(p.info.activity, Activity::Done) {
                        p.status.drop_done();
                        p.info.program_status = p.status.program_title();
                        let (activity, message) = p.status.summary();
                        p.info.activity = activity;
                        p.info.activity_message = message;
                    }
                    self.touch();
                }
                Reply::Ok
            }
            Request::ClearScrollback { pane, screen } => {
                let p = self.panes.get_mut(&pane).ok_or("no such pane")?;
                let _ = p.emu.send(EmuCmd::Clear { screen });
                if screen {
                    // Ask the shell to draw its prompt again.
                    let _ = p.input.send(b"\x0c".to_vec());
                }
                Reply::Ok
            }
            Request::Respawn { pane } => {
                let (cwd, command) = {
                    let p = self.panes.get(&pane).ok_or("no such pane")?;
                    if !p.info.context.is_local() {
                        return Err("Only local panes can be respawned. Open a new SSH tab to create a new session.".into());
                    }
                    (p.start_cwd.clone(), p.command.clone())
                };
                let new = self.spawn_pane(Some(cwd), Some(command))?;
                if let Some((si, ti)) = self.find_pane_tab(pane) {
                    let tab = &mut self.sessions[si].tabs[ti];
                    layout::swap(&mut tab.layout, pane, new);
                    if let Some(f) = tab.floats.iter_mut().find(|f| f.pane == pane) {
                        f.pane = new;
                    }
                    if tab.focused == pane {
                        tab.focused = new;
                    }
                }
                if let Some(mut old) = self.panes.remove(&pane) {
                    old.stop();
                }
                self.touch();
                Reply::Pane(new)
            }
            // The macOS Full Disk Access probe targets the server itself.
            // Pane IDs start at 1. Never treat a missing pane as the probe.
            Request::ListDir { pane: 0, path: Some(path) } if Path::new(&path).is_absolute() => {
                Reply::Dir(list_dir(&path)?)
            }
            Request::ListDir { pane, path } => {
                let cwd = self.pane_cwd(pane).ok_or("not a local directory target")?;
                let base = path.unwrap_or(cwd);
                Reply::Dir(list_dir(&base)?)
            }
            Request::ExecPane { .. }
            | Request::RetrySsh { .. }
            | Request::SubmitPaneInput(_)
            | Request::ProvisionSshHost { .. } => return Err("execution requires a connected client".into()),
            Request::StopServer => {
                self.stopping = true;
                Reply::Ok
            }
        })
    }

    fn attach(&mut self, client: ClientId, pane: PaneId) {
        let Some(tx) = self.clients.get(&client).map(|c| c.tx.clone()) else {
            return;
        };
        let Some(p) = self.panes.get_mut(&pane) else {
            return;
        };
        p.subscribers.insert(client);
        let _ = p.emu.send(EmuCmd::Attach { client, tx });
    }

    /// `cell` is the client's cell size in pixels; `None` from a client
    /// on protocol 6, which does not give one.
    fn resize(&mut self, client: ClientId, pane: PaneId, cols: u16, rows: u16, cell: Option<(u16, u16)>) {
        let size = Size {
            cols: cols.clamp(2, 1000),
            rows: rows.clamp(1, 500),
            cell: cell.map(|(w, h)| (w.clamp(1, 1000), h.clamp(1, 1000))),
        };
        let Some(p) = self.panes.get_mut(&pane) else {
            return;
        };
        p.sizes.insert(client, size);
        // The owner's size applies; a client becomes owner when nobody is.
        if p.info.owner.is_none() || !self.clients.contains_key(&p.info.owner.unwrap_or(0)) {
            p.info.owner = Some(client);
        }
        if p.info.owner != Some(client) {
            return;
        }
        apply_size(p, size);
        self.touch();
    }

    fn input(&mut self, client: ClientId, pane: PaneId, data: Vec<u8>) {
        let Some(p) = self.panes.get_mut(&pane) else {
            return;
        };
        // Typing takes ownership of the size.
        if p.info.owner != Some(client) {
            p.info.owner = Some(client);
            if let Some(&size) = p.sizes.get(&client) {
                apply_size(p, size);
            }
            self.dirty = true;
        }
        let _ = p.input.send(data);
    }

    fn drop_client(&mut self, client: ClientId) {
        self.clients.remove(&client);
        for p in self.panes.values_mut() {
            #[cfg(unix)]
            p.forwards.retain(|forward| forward.owner != client);
            if p.subscribers.remove(&client) {
                let _ = p.emu.send(EmuCmd::Detach { client });
            }
            p.sizes.remove(&client);
            if p.info.owner == Some(client) {
                // Hand the size to another client that declared one.
                p.info.owner = None;
                if let Some((&other, &size)) = p.sizes.iter().next() {
                    p.info.owner = Some(other);
                    apply_size(p, size);
                }
            }
        }
        self.touch();
    }
}

/// A size a client declared for a pane.
#[derive(Clone, Copy)]
struct Size {
    cols: u16,
    rows: u16,
    cell: Option<(u16, u16)>,
}

fn apply_size(p: &mut Pane, Size { cols, rows, cell }: Size) {
    // A client without a cell size (protocol 6) reports the mouse in its own
    // units, which the default cell matches, as before.
    if p.info.cols == cols && p.info.rows == rows && p.cell == cell {
        return;
    }
    p.info.cols = cols;
    p.info.rows = rows;
    p.cell = cell;
    let _ = p.emu.send(EmuCmd::Resize { cols, rows, cell });
    let (pixel_width, pixel_height) = cell.map_or((0, 0), |(w, h)| (cols.saturating_mul(w), rows.saturating_mul(h)));
    let _ = p.master.resize(PtySize { rows, cols, pixel_width, pixel_height });
}

fn list_dir(path: &str) -> Result<DirListing, String> {
    let dir = std::fs::canonicalize(path).map_err(|e| format!("{path}: {e}"))?;
    let mut entries = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| format!("{path}: {e}"))?.flatten() {
        let meta = e.metadata().ok();
        entries.push(DirEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            is_dir: meta.as_ref().is_some_and(|m| m.is_dir()),
            size: meta.map(|m| m.len()).unwrap_or(0),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    let mut path = dir.to_string_lossy().into_owned();
    if let Some(stripped) = path.strip_prefix(r"\\?\") {
        path = stripped.to_owned();
    }
    Ok(DirListing { path, entries })
}

fn pane_reader(mut reader: Box<dyn Read + Send>, emu: Sender<EmuCmd>, drained: Sender<()>) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        if emu.send(EmuCmd::Output(buf[..n].to_vec())).is_err() {
            break;
        }
    }
    let _ = emu.send(EmuCmd::Drained(drained));
}

/// A pane's emulator thread: feeds the program's output to its libghostty
/// terminal, answers the program's queries, streams the output to the
/// subscribed clients and reports what the program said (title, directory,
/// bell, notifications, progress, activity, prompt) to the shared state.
fn pane_emulator(
    weak: std::sync::Weak<Mutex<State>>,
    pane: PaneId,
    cols: u16,
    rows: u16,
    scrollback: usize,
    rx: Receiver<EmuCmd>,
    input: PaneInput,
) {
    let mut emu = Emulator::new(cols, rows, scrollback);
    let mut osc = OscScanner::new();
    let mut oscs = Vec::new();
    let mut subscribers: HashMap<ClientId, FrameTx> = HashMap::new();
    let mut at_prompt = false;
    while let Ok(cmd) = rx.recv() {
        match cmd {
            EmuCmd::Attach { client, tx } => {
                let data = emu.snapshot();
                tx.send(encode(&ServerMsg::Snapshot { pane, cols: emu.cols(), rows: emu.rows(), data }));
                subscribers.insert(client, tx);
            }
            EmuCmd::Detach { client } => {
                subscribers.remove(&client);
            }
            EmuCmd::Resize { cols, rows, cell } => {
                let (w, h) = cell.unwrap_or(crate::emu::DEFAULT_CELL);
                emu.set_cell_size(w, h);
                emu.resize(cols, rows);
                let frame = encode(&ServerMsg::Resized { pane, cols, rows });
                subscribers.retain(|_, tx| tx.send(frame.clone()));
            }
            EmuCmd::Clear { screen } => {
                emu.clear(screen);
                let data = emu.snapshot();
                let frame = encode(&ServerMsg::Snapshot { pane, cols: emu.cols(), rows: emu.rows(), data });
                subscribers.retain(|_, tx| tx.send(frame.clone()));
            }
            EmuCmd::Format { format, reply } => {
                let _ = reply.send(Ok(emu.format(format)));
            }
            EmuCmd::BracketedPaste { reply } => {
                let _ = reply.send(emu.mode(crate::emu::ghostty_vt::terminal::Mode::BRACKETED_PASTE));
            }
            EmuCmd::Drained(done) => drop(done),
            EmuCmd::Output(mut chunk) => {
                // Take whatever else is queued, so a burst is one write.
                while chunk.len() < 256 * 1024 {
                    match rx.try_recv() {
                        Ok(EmuCmd::Output(more)) => chunk.extend_from_slice(&more),
                        Ok(other) => {
                            // Keep the order: handle the output first, then this.
                            process_output(&weak, pane, &mut emu, &mut osc, &mut oscs, &mut subscribers, &input, &mut at_prompt, &chunk);
                            chunk.clear();
                            handle_other(pane, &mut emu, &mut subscribers, other);
                        }
                        Err(_) => break,
                    }
                }
                if !chunk.is_empty() {
                    process_output(&weak, pane, &mut emu, &mut osc, &mut oscs, &mut subscribers, &input, &mut at_prompt, &chunk);
                }
            }
        }
    }
}

fn handle_other(pane: PaneId, emu: &mut Emulator, subscribers: &mut HashMap<ClientId, FrameTx>, cmd: EmuCmd) {
    match cmd {
        EmuCmd::Attach { client, tx } => {
            let data = emu.snapshot();
            tx.send(encode(&ServerMsg::Snapshot { pane, cols: emu.cols(), rows: emu.rows(), data }));
            subscribers.insert(client, tx);
        }
        EmuCmd::Detach { client } => {
            subscribers.remove(&client);
        }
        EmuCmd::Resize { cols, rows, cell } => {
            let (w, h) = cell.unwrap_or(crate::emu::DEFAULT_CELL);
            emu.set_cell_size(w, h);
            emu.resize(cols, rows);
            let frame = encode(&ServerMsg::Resized { pane, cols, rows });
            subscribers.retain(|_, tx| tx.send(frame.clone()));
        }
        EmuCmd::Clear { screen } => {
            emu.clear(screen);
            let data = emu.snapshot();
            let frame = encode(&ServerMsg::Snapshot { pane, cols: emu.cols(), rows: emu.rows(), data });
            subscribers.retain(|_, tx| tx.send(frame.clone()));
        }
        EmuCmd::Format { format, reply } => {
            let _ = reply.send(Ok(emu.format(format)));
        }
        EmuCmd::BracketedPaste { reply } => {
            let _ = reply.send(emu.mode(crate::emu::ghostty_vt::terminal::Mode::BRACKETED_PASTE));
        }
        EmuCmd::Drained(done) => drop(done),
        EmuCmd::Output(_) => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn process_output(
    weak: &std::sync::Weak<Mutex<State>>,
    pane: PaneId,
    emu: &mut Emulator,
    osc: &mut OscScanner,
    oscs: &mut Vec<Osc>,
    subscribers: &mut HashMap<ClientId, FrameTx>,
    input: &PaneInput,
    at_prompt: &mut bool,
    chunk: &[u8],
) {
    // Clients get the output before the server parses it, so they parse
    // theirs in parallel. Order is kept: snapshots and subscriptions are
    // made on this thread only, between whole chunks.
    if !subscribers.is_empty() {
        let frame: Frame = Arc::new(output_frame(pane, chunk).unwrap_or_default());
        subscribers.retain(|_, tx| tx.send(frame.clone()));
    }
    emu.feed(chunk);

    let events = emu.take_events();
    oscs.clear();
    osc.scan(chunk, oscs);
    let prompt = emu.at_prompt();
    let prompt_changed = prompt != *at_prompt;
    *at_prompt = prompt;

    // Answers go straight back to the program.
    let mut rest = Vec::new();
    for ev in events {
        match ev {
            EmuEvent::Reply(bytes) => {
                let _ = input.send(bytes);
            }
            other => rest.push(other),
        }
    }
    let marks: Vec<Osc> = oscs
        .drain(..)
        .filter(|o| {
            matches!(
                o,
                Osc::ProgramStatus(_)
                    | Osc::ProgramStatusQuery { .. }
                    | Osc::PromptStart
                    | Osc::CommandStart
                    | Osc::CommandEnd(_)
            )
        })
        .collect();

    let Some(state) = weak.upgrade() else { return };
    let mut st = state.lock();
    let st = &mut *st;
    let Some(p) = st.panes.get_mut(&pane) else { return };
    // Sample after an idle gap (a new prompt) without adding termios
    // syscalls on every chunk of a busy output stream.
    if p.last_output.elapsed() >= Duration::from_millis(100) {
        st.dirty |= p.refresh_input();
    }
    p.last_output = Instant::now();
    let mut broadcast: Vec<PaneEvent> = Vec::new();
    if prompt_changed {
        p.info.at_prompt = prompt;
        st.dirty = true;
    }
    for ev in rest {
        match ev {
            EmuEvent::Reply(_) => {}
            EmuEvent::Title(t) => {
                p.program_title = Some(t.clone()).filter(|t| !t.is_empty());
                p.info.title = p.program_title.clone().unwrap_or_else(|| p.info.program.clone());
                st.dirty = true;
            }
            EmuEvent::Pwd(uri) => {
                if p.local_directory(&uri) {
                    st.dirty = true;
                }
            }
            EmuEvent::Bell => {
                p.info.bell = true;
                st.dirty = true;
                broadcast.push(PaneEvent::Bell);
            }
            EmuEvent::Clipboard(text) => broadcast.push(PaneEvent::Clipboard { text }),
            EmuEvent::Notify { title, body } => {
                broadcast.push(PaneEvent::Notify { title: Some(title).filter(|t| !t.is_empty()), body })
            }
            EmuEvent::Progress(pct) => {
                p.info.progress = pct;
                st.dirty = true;
            }
        }
    }
    for mark in marks {
        match mark {
            Osc::ProgramStatusQuery { bel } => {
                let _ = input.send(crate::osc::program_status_query_reply(bel));
            }
            Osc::ProgramStatus(report) => {
                let auth = p.status.auth_prompt();
                p.status.apply(report);
                st.dirty |= auth != p.status.auth_prompt();
                if sync_activity(p, &mut broadcast) {
                    st.dirty = true;
                }
            }
            Osc::PromptStart => {
                p.status.drop_working_and_blocked();
                if sync_activity(p, &mut broadcast) {
                    st.dirty = true;
                }
            }
            // B ends the prompt: what the person typed runs from here.
            Osc::CommandStart => {
                p.command_started = Some(Instant::now());
                let current = foreground_program(p.master.as_ref()).unwrap_or_else(|| p.start_program.clone());
                if p.observe_program(&current) {
                    st.dirty = true;
                }
                if p.info.program != current {
                    p.info.program = current;
                    if p.program_title.is_none() {
                        p.info.title = p.info.program.clone();
                    }
                    st.dirty = true;
                }
            }
            Osc::CommandEnd(code) => {
                if let Some(started) = p.command_started.take() {
                    let millis = started.elapsed().as_millis() as u64;
                    broadcast.push(PaneEvent::CommandFinished { code, millis });
                }
                let current = foreground_program(p.master.as_ref()).unwrap_or_else(|| p.start_program.clone());
                if p.observe_program(&current) {
                    st.dirty = true;
                }
                if p.info.program != current {
                    p.info.program = current;
                    if p.program_title.is_none() {
                        p.info.title = p.info.program.clone();
                    }
                    st.dirty = true;
                }
            }
            _ => {}
        }
    }
    for event in broadcast {
        st.broadcast(&encode(&ServerMsg::Event { pane, event }));
    }
}

/// Copies the record summary to the pane and reports a change. Returns
/// whether the summary changed.
fn sync_activity(p: &mut Pane, broadcast: &mut Vec<PaneEvent>) -> bool {
    let (activity, message) = p.status.summary();
    let title = p.status.program_title();
    let title_changed = p.info.program_status != title;
    p.info.program_status = title;
    if p.info.activity == activity && p.info.activity_message == message {
        return title_changed;
    }
    p.info.activity = activity;
    p.info.activity_message = message.clone();
    broadcast.push(PaneEvent::Activity { activity, message });
    true
}

fn pane_exited(state: &Arc<Mutex<State>>, pane: PaneId, code: i32) {
    let mut st = state.lock();
    if !st.panes.contains_key(&pane) {
        return;
    }
    // A failed reattach is not permission to forget the remote job.
    #[cfg(unix)]
    if code != 0 && let Some(p) = st.panes.get_mut(&pane)
        && p.info.context.state != ConnectionState::Ready && p.recoverable
        && p.viewer.as_ref().is_some_and(|v| v.restored_ready.is_some())
    {
        p.keep_open = true;
    }
    st.broadcast(&encode(&ServerMsg::Event { pane, event: PaneEvent::Exited { code } }));
    st.remember_exit(pane, code);
    // Preserve failed SSH handshakes so their diagnostic output stays
    // readable. Normal remote shell exits still close their panes.
    // Ended either way: its process was reaped, and closing it must not
    // signal the process ID it had.
    let keep_open = st.panes.get_mut(&pane).is_some_and(|p| {
        #[cfg(unix)]
        if p.viewer.is_some() {
            p.input.transition(false);
            p.info.cwd.clear();
            p.keep_open |= code != 0 && p.info.context.state != ConnectionState::Ready;
        }
        p.info.exited = Some(code);
        p.info.foreground_pid = None;
        p.info.password_input = None;
        p.info.program_status = None;
        p.info.context.state = ConnectionState::Disconnected;
        p.info.context.generation = random_token();
        p.keep_open
    });
    if keep_open {
        st.touch();
    } else {
        st.close_pane(pane);
    }
    st.flush_model();
}

/// A running server.
pub struct ServerHandle {
    pub state: Arc<Mutex<State>>,
    pub endpoint: Endpoint,
    /// Rex control endpoints that are listening (`unix://PATH` or `HOST:PORT`).
    pub rex_endpoints: Vec<String>,
    stop: Arc<AtomicBool>,
    rex_sockets: Vec<PathBuf>,
}

impl ServerHandle {
    pub fn address(&self) -> &str {
        &self.endpoint.address
    }

    pub fn token(&self) -> &str {
        &self.endpoint.token
    }

    pub fn is_stopping(&self) -> bool {
        self.state.lock().stopping || self.stop.load(Ordering::SeqCst)
    }

    /// Stops accepting, ends every program, and removes the endpoint file.
    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        // Declared before the guard so the final write drains after unlock.
        #[cfg(unix)]
        let _recovery;
        let mut st = self.state.lock();
        st.stopping = true;
        #[cfg(unix)]
        {
            st.checkpoint();
            _recovery = st.recovery.take();
        }
        for p in st.panes.values_mut() {
            p.stop();
        }
        st.panes.clear();
        st.sessions.clear();
        st.clients.clear();
        if st.config.publish_endpoint {
            paths::remove_endpoint_if(std::process::id());
        }
        for path in &self.rex_sockets {
            let _ = std::fs::remove_file(path);
        }
        // Give explicit closes already in flight time to finish. Waiters
        // also take State to publish their exit, so unlock before joining.
        #[cfg(unix)]
        let viewers = std::mem::take(&mut st.viewer_threads);
        drop(st);
        #[cfg(unix)]
        for waiter in viewers {
            let _ = waiter.join();
        }
        // Wake the accept loop.
        let _ = TcpStream::connect(&self.endpoint.address);
    }

    /// Blocks until a client asks the server to stop.
    pub fn wait(&self) {
        while !self.is_stopping() {
            thread::sleep(Duration::from_millis(100));
        }
        self.shutdown();
    }
}

/// Returns the live executable name of the PTY's foreground process group
/// (e.g. `nsh`, `nvim`, `claude`, `zsh`) when the platform supports it.
#[cfg(target_os = "macos")]
pub(crate) fn foreground_program(master: &(dyn MasterPty + Send)) -> Option<String> {
    unsafe extern "C" {
        fn proc_pidpath(pid: libc::c_int, buffer: *mut libc::c_void, buffersize: u32) -> libc::c_int;
        fn proc_name(pid: libc::c_int, buffer: *mut libc::c_void, buffersize: u32) -> libc::c_int;
    }
    let pid = master.process_group_leader()?;
    if pid <= 0 {
        return None;
    }
    if let Some(name) = launch_name(pid) {
        return Some(name);
    }
    let mut path_buf = [0u8; 4096];
    // SAFETY: `path_buf` is valid writable memory of `path_buf.len()` bytes; `proc_pidpath` writes a UTF-8 path.
    let len = unsafe { proc_pidpath(pid, path_buf.as_mut_ptr().cast(), path_buf.len() as u32) };
    if len > 0 {
        let slice = &path_buf[..(len as usize).min(path_buf.len())];
        if let Ok(path_str) = std::str::from_utf8(slice)
            && let Some(name) = Path::new(path_str).file_name().and_then(|s| s.to_str())
        {
            let name = name.trim();
            if !name.is_empty() {
                return Some(name.to_owned());
            }
        }
    }
    let mut name_buf = [0u8; 256];
    // SAFETY: `name_buf` is valid writable memory of `name_buf.len()` bytes; `proc_name` writes a NUL-terminated name.
    let nlen = unsafe { proc_name(pid, name_buf.as_mut_ptr().cast(), name_buf.len() as u32) };
    if nlen > 0 {
        let slice = &name_buf[..(nlen as usize).min(name_buf.len())];
        let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        if let Ok(name) = std::str::from_utf8(&slice[..end]) {
            let name = name.trim();
            if !name.is_empty() {
                return Some(name.to_owned());
            }
        }
    }
    None
}

/// The file name of the path the process was started from, before symlinks are
/// followed: `proc_pidpath` and `proc_name` read `claude` linked to
/// `versions/2.1.0` as `2.1.0`.
#[cfg(target_os = "macos")]
fn launch_name(pid: libc::c_int) -> Option<String> {
    let mut argmax: libc::c_int = 0;
    let mut argmax_len = size_of::<libc::c_int>();
    let mut argmax_mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    // SAFETY: `argmax` is a valid writable c_int and `argmax_len` is its size.
    let rc = unsafe {
        libc::sysctl(argmax_mib.as_mut_ptr(), 2, (&raw mut argmax).cast(), &mut argmax_len, std::ptr::null_mut(), 0)
    };
    if rc != 0 || argmax <= 0 {
        return None;
    }
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut buf = vec![0u8; argmax as usize];
    let mut len = buf.len();
    // SAFETY: `buf` is valid writable memory of `len` bytes, and `sysctl` writes at most `len` bytes.
    let rc = unsafe {
        libc::sysctl(mib.as_mut_ptr(), mib.len() as u32, buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0)
    };
    if rc != 0 {
        return None;
    }
    // The buffer starts with `argc` as a C int, then the NUL-terminated exec path.
    let rest = buf.get(size_of::<libc::c_int>()..len.min(buf.len()))?;
    let end = rest.iter().position(|&b| b == 0)?;
    let exec_path = std::str::from_utf8(&rest[..end]).ok()?;
    let name = Path::new(exec_path).file_name()?.to_str()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(target_os = "linux")]
pub(crate) fn foreground_program(master: &(dyn MasterPty + Send)) -> Option<String> {
    let pid = master.process_group_leader()?;
    if pid <= 0 {
        return None;
    }
    let raw = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let name = raw.trim();
    if name.is_empty() { None } else { Some(name.to_owned()) }
}

/// Environment variables stripped before spawning a fresh interactive PTY or
/// detached `nexd` daemon so a parent launcher, foreign terminal emulator, or
/// coding-agent subshell cannot poison new panes.
///
/// In particular, `NO_COLOR` disables ANSI color in `eza`, `rg`, `bat`,
/// `cargo`, etc. even when `TERM=xterm-256color` and `COLORTERM=truecolor`
/// are set; users who genuinely want `NO_COLOR` set it in their shell rc.
pub(crate) fn stripped_launcher_env_keys<F>(get: F) -> Vec<&'static str>
where
    F: Fn(&str) -> Option<std::ffi::OsString>,
{
    const ALWAYS_REMOVE: &[&str] = &[
        // Color suppression from non-interactive / CI / agent parents.
        "NO_COLOR",
        // Foreign terminal emulator / prompt session hints.
        "REX_APP",
        "REX_BIN_DIR",
        "TERM_SESSION_ID",
        "ITERM_SESSION_ID",
        "ITERM_PROFILE",
        "LC_TERMINAL",
        "LC_TERMINAL_VERSION",
        "GHOSTTY_RESOURCES_DIR",
        "GHOSTTY_BIN_DIR",
        "GHOSTTY_BIN_NAME",
        "GHOSTTY_SHELL_FEATURES",
        "GHOSTTY_SHELL_INTEGRATION_XDG_DIR",
        "KITTY_WINDOW_ID",
        "KITTY_PID",
        "KITTY_LISTEN_ON",
        "WEZTERM_PANE",
        "WEZTERM_EXECUTABLE",
        "WEZTERM_UNIX_SOCKET",
        "ALACRITTY_WINDOW_ID",
        "ALACRITTY_SOCKET",
        "ALACRITTY_LOG",
        "STARSHIP_SHELL",
        "STARSHIP_SESSION_KEY",
        // Ephemeral parent coding-agent subshell markers (keep user config
        // roots such as CODEX_HOME and CLAUDE_CONFIG_DIR).
        "CODEX_CI",
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_TOOL_CALL_ID",
        "CODEX_SANDBOX",
        "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
        "CODEX_VERSION",
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CURSOR_AGENT",
        "ANTIGRAVITY_AGENT",
        "ANTIGRAVITY_CONVERSATION_ID",
        "ANTIGRAVITY_ROOT_CONVERSATION_ID",
        "ANTIGRAVITY_TRAJECTORY_ID",
        "ANTIGRAVITY_SOURCE_METADATA",
    ];
    let mut out = ALWAYS_REMOVE.to_vec();
    for key in ["CLICOLOR", "FORCE_COLOR"] {
        if get(key).is_some_and(|v| v.is_empty() || v == "0") {
            out.push(key);
        }
    }
    let from_agent = ["CODEX_CI", "CODEX_THREAD_ID", "ANTIGRAVITY_AGENT", "CURSOR_AGENT", "CLAUDECODE"]
        .iter()
        .any(|k| get(k).is_some_and(|v| !v.is_empty()));
    if from_agent {
        for (key, bad) in [("PAGER", "cat"), ("GIT_PAGER", "cat"), ("GH_PAGER", "cat"), ("GIT_EDITOR", "false")] {
            if get(key).is_some_and(|v| v == bad) {
                out.push(key);
            }
        }
        #[cfg(target_os = "macos")]
        for key in ["LC_ALL", "LC_CTYPE"] {
            // macOS ships no `C.UTF-8` locale; coding-agent subshells often inject it.
            if get(key).is_some_and(|v| v == "C.UTF-8") {
                out.push(key);
            }
        }
    }
    out
}

/// The `LANG` panes get when Nex has no locale, as when it starts from the
/// Dock: the system's language in UTF-8, as Rex and Terminal set. Without it,
/// `pbcopy` reads UTF-8 as Mac Roman and `❯` becomes `‚ùØ`.
#[cfg(target_os = "macos")]
fn default_lang() -> &'static str {
    static LANG: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LANG.get_or_init(|| {
        let system = system_locale();
        utf8_locale(system.as_ref().map(|(l, r)| (l.as_str(), r.as_str())))
    })
    .as_str()
}

/// The system's language and region codes, as `("fr", "FR")`.
#[cfg(target_os = "macos")]
fn system_locale() -> Option<(String, String)> {
    use std::ffi::{CStr, c_char, c_void};
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFLocaleLanguageCode: *const c_void;
        static kCFLocaleCountryCode: *const c_void;
        fn CFLocaleCopyCurrent() -> *const c_void;
        fn CFLocaleGetValue(locale: *const c_void, key: *const c_void) -> *const c_void;
        fn CFStringGetCString(s: *const c_void, buf: *mut c_char, size: isize, encoding: u32) -> u8;
        fn CFRelease(cf: *const c_void);
    }
    const UTF8: u32 = 0x0800_0100;
    let string = |s: *const c_void| -> Option<String> {
        if s.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 64];
        // SAFETY: `s` is a CFString; the call writes at most `buf.len()` bytes, NUL included.
        if unsafe { CFStringGetCString(s, buf.as_mut_ptr(), buf.len() as isize, UTF8) } == 0 {
            return None;
        }
        // SAFETY: on success `buf` holds a NUL-terminated string.
        unsafe { CStr::from_ptr(buf.as_ptr()) }.to_str().ok().map(str::to_owned)
    };
    // SAFETY: the values belong to `locale` and are read before it is released.
    unsafe {
        let locale = CFLocaleCopyCurrent();
        if locale.is_null() {
            return None;
        }
        let lang = string(CFLocaleGetValue(locale, kCFLocaleLanguageCode));
        let region = string(CFLocaleGetValue(locale, kCFLocaleCountryCode));
        CFRelease(locale);
        lang.zip(region)
    }
}

/// `fr_FR.UTF-8` when the C library has that locale (it has no `en_FR`),
/// else `en_US.UTF-8`.
#[cfg(target_os = "macos")]
fn utf8_locale(lang_region: Option<(&str, &str)>) -> String {
    if let Some((lang, region)) = lang_region {
        let name = format!("{lang}_{region}.UTF-8");
        if let Ok(c) = std::ffi::CString::new(name.as_str()) {
            // SAFETY: `c` is NUL-terminated; a locale it returns is freed at once.
            let loc = unsafe { libc::newlocale(libc::LC_CTYPE_MASK, c.as_ptr(), std::ptr::null_mut()) };
            if !loc.is_null() {
                unsafe { libc::freelocale(loc) };
                return name;
            }
        }
    }
    "en_US.UTF-8".into()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn foreground_program(_master: &(dyn MasterPty + Send)) -> Option<String> {
    None
}

/// Each pane holds three files, and macOS allows a program started from the
/// Dock 256: about eighty panes, then no shell starts. Raises what this
/// process may open; programs in the panes start with the same.
#[cfg(unix)]
fn allow_many_files() {
    const WANTED: libc::rlim_t = 10240;
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 || limit.rlim_cur >= WANTED {
        return;
    }
    limit.rlim_cur = WANTED.min(limit.rlim_max);
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
        log::warn!("could not raise the limit of open files: {}", io::Error::last_os_error());
    }
}

/// Starts a server on its own threads.
/// Windows: Ctrl+C on again for this process, so the shells it starts take
/// it. A process started in a new process group (or by a parent that turned
/// it off) ignores Ctrl+C, and its children inherit that: a pane's ConPTY
/// would then send Ctrl+C to programs that drop it.
#[cfg(windows)]
fn allow_ctrl_c() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: *const std::ffi::c_void, add: i32) -> i32;
    }
    // SAFETY: a null handler with FALSE only clears the process's
    // ignore-Ctrl+C flag.
    unsafe { SetConsoleCtrlHandler(std::ptr::null(), 0) };
}

#[cfg(not(windows))]
fn allow_ctrl_c() {}

/// The folder with Nex's `rex` command, made once per server.
fn rex_command_dir() -> Option<&'static PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(crate::paths::install_rex_command).as_ref()
}

fn rex_listen_off() -> bool {
    matches!(std::env::var("NEX_REX_LISTEN").as_deref(), Ok("none" | "off" | "0"))
}

pub fn start(mut config: ServerConfig) -> io::Result<ServerHandle> {
    allow_ctrl_c();
    #[cfg(unix)]
    allow_many_files();
    if config.rex_listen.is_empty()
        && let Ok(value) = std::env::var("NEX_REX_LISTEN")
    {
        config.rex_listen = value
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
    }
    if matches!(std::env::var("NEX_REX_ALLOW_ANONYMOUS").as_deref(), Ok("1" | "true" | "yes")) {
        config.rex_allow_anonymous = true;
    }
    // A local server always takes Rex clients on a private socket, so
    // `rex` works in its panes with no Rex installed (`NEX_REX_LISTEN=none`
    // turns it off).
    let mut default_socket: Option<PathBuf> = None;
    #[cfg(unix)]
    if config.publish_endpoint && config.rex_listen.is_empty() && !rex_listen_off() {
        let path = crate::paths::rex_socket();
        config.rex_listen.push(format!("unix://{}", path.display()));
        default_socket = Some(path);
    }
    // The words that turn the listener off are no addresses to listen on.
    config.rex_listen.retain(|l| !matches!(l.as_str(), "none" | "off" | "0"));
    let mut rex_listen = config.rex_listen.clone();
    let rex_allow_anonymous = config.rex_allow_anonymous;
    let listener = TcpListener::bind(&config.listen)?;
    let address = listener.local_addr()?.to_string();
    let token = config.token.clone().unwrap_or_else(random_token);
    let host_name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "localhost".into());
    let info = ServerInfo {
        version: VERSION.into(),
        protocol: PROTOCOL_VERSION,
        pid: std::process::id(),
        host_name,
        os: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        started_at: now_secs(),
        address: address.clone(),
        default_shell: String::new(),
        clients: 0,
    };
    // A local server starts the shell last chosen in the app.
    let chosen_shell = if config.publish_endpoint { crate::paths::read_shell() } else { None };
    let mut info = info;
    info.default_shell = chosen_shell.clone().or_else(|| config.shell.clone()).unwrap_or_else(default_shell).join(" ");
    let initial = config.initial_session;
    let publish = config.publish_endpoint;
    #[cfg(unix)]
    let recovery = if publish { recovery::Store::open(&paths::home())? } else { None };
    let state = Arc::new(Mutex::new(State {
        next_id: 0,
        version: 0,
        dirty: false,
        sessions: Vec::new(),
        panes: HashMap::new(),
        clients: HashMap::new(),
        #[cfg(unix)]
        viewer_threads: Vec::new(),
        info,
        config,
        chosen_shell,
        last_tiled: HashMap::new(),
        token: token.clone(),
        stopping: false,
        weak: None,
        rex_server: None,
        exit_codes: std::collections::VecDeque::new(),
        executions: 0,
        #[cfg(unix)]
        recovery: None,
    }));
    state.lock().weak = Some(Arc::downgrade(&state));
    let stop = Arc::new(AtomicBool::new(false));
    // Reserve the restored ids before either listener can accept a command.
    #[cfg(unix)]
    if let Some((store, workspace)) = recovery {
        state.lock().restore_ssh(store, workspace);
    }
    let rex_started = match rex::start(&state, &rex_listen, rex_allow_anonymous, stop.clone()) {
        Ok(started) => started,
        // The default socket is a convenience: a server still starts
        // without it.
        Err(e) if default_socket.is_some() => {
            log::warn!("rex control socket: {e}");
            rex_listen.clear();
            rex::start(&state, &rex_listen, rex_allow_anonymous, stop.clone())?
        }
        Err(e) => return Err(e),
    };
    state.lock().rex_server = rex_started.endpoints.first().map(|e| match e.strip_prefix("unix://") {
        Some(path) => crate::paths::unix_endpoint(Path::new(path)),
        None => e.clone(),
    });
    // After the Rex listener, so the first panes get `REX_SERVER` too.
    #[cfg(unix)]
    let initial = initial && !state.lock().has_deferred_ssh();
    if initial && state.lock().sessions.is_empty() {
        let mut st = state.lock();
        if let Err(e) = st.create_session(None, None, None) {
            log::warn!("first session: {e}");
        }
    }
    let rex_endpoints = rex_started.endpoints.clone();
    let endpoint = Endpoint {
        address: address.clone(),
        token,
        pid: std::process::id(),
        version: VERSION.into(),
        rex_listeners: rex_endpoints.clone(),
    };
    if publish {
        paths::write_endpoint(&endpoint)?;
    }

    // Model flusher: coalesces changes into one broadcast per tick.
    {
        let weak = Arc::downgrade(&state);
        let stop = stop.clone();
        thread::Builder::new().name("nex-model".into()).spawn(move || {
            let mut last_heartbeat = Instant::now();
            let mut last_proc_poll = Instant::now();
            while !stop.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(16));
                let Some(state) = weak.upgrade() else { break };
                let mut st = state.lock();
                if last_proc_poll.elapsed() > Duration::from_millis(400) && !st.clients.is_empty() {
                    st.refresh_foreground_programs();
                    last_proc_poll = Instant::now();
                }
                // Refresh `last_output_ms` now and then for clients that show
                // ages.
                if last_heartbeat.elapsed() > Duration::from_secs(5) && !st.clients.is_empty() {
                    st.dirty = true;
                    last_heartbeat = Instant::now();
                }
                st.flush_model();
            }
        })?;
    }

    {
        let weak = Arc::downgrade(&state);
        let stop = stop.clone();
        thread::Builder::new().name("nex-accept".into()).spawn(move || {
            for conn in listener.incoming() {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = conn else { continue };
                let Some(state) = weak.upgrade() else { break };
                let _ = stream.set_nodelay(true);
                thread::spawn(move || serve_client(state, stream));
            }
        })?;
    }

    Ok(ServerHandle {
        state,
        endpoint,
        rex_endpoints,
        stop,
        rex_sockets: rex_started.socket_paths,
    })
}

pub(crate) fn random_uuid() -> String {
    use rand::RngCore;
    let mut b = [0u8; 16];
    rand::rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

pub(crate) fn random_token() -> String {
    use rand::RngCore;
    let mut b = [0u8; 24];
    rand::rng().fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn serve_client(state: Arc<Mutex<State>>, stream: TcpStream) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut writer = BufWriter::new(stream);
    let hello: Option<ClientMsg> = read_frame(&mut reader).ok().flatten();
    let Some(ClientMsg::Hello { protocol, token, client_name }) = hello else {
        return;
    };
    let reject = |w: &mut BufWriter<TcpStream>, reason: &str| {
        let _ = write_frame(w, &ServerMsg::Rejected { reason: reason.into() });
    };
    {
        let st = state.lock();
        if token != st.token {
            reject(&mut writer, "The server did not accept this client's token.");
            return;
        }
    }
    if protocol != PROTOCOL_VERSION && !LEGACY_PROTOCOLS.contains(&protocol) {
        reject(&mut writer, &format!("Protocol {protocol} is not supported; the server speaks {PROTOCOL_VERSION}."));
        return;
    }
    let (tx, rx) = channel::<Frame>();
    let client = {
        let mut st = state.lock();
        // The poller sleeps when the last app disconnects. A short-lived
        // agent may use only the initial model, before the next poll tick.
        if st.clients.is_empty() {
            st.refresh_foreground_programs();
        }
        let id = st.id();
        st.clients.insert(id, Client { name: client_name, tx: FrameTx::Unbounded(tx.clone()), protocol });
        let mut info = st.info.clone();
        info.clients = st.clients.len() as u32;
        let _ = tx.send(encode(&ServerMsg::Welcome { client: id, info }));
        let model = if protocol < MODEL_PROTOCOL {
            Arc::new(crate::proto::legacy::model_frame(&st.model(), protocol).unwrap_or_default())
        } else {
            encode(&ServerMsg::Model(st.model()))
        };
        let _ = tx.send(model);
        id
    };
    let alive = Arc::new(AtomicBool::new(true));
    let writer_alive = alive.clone();
    let writer_thread = thread::spawn(move || {
        let mut stream = writer.into_inner().ok();
        while let Ok(frame) = rx.recv() {
            let Some(s) = stream.as_mut() else { break };
            // Coalesce whatever is queued into one write.
            let mut batch: Vec<u8> = Vec::with_capacity(frame.len());
            batch.extend_from_slice(&frame);
            while let Ok(more) = rx.try_recv() {
                batch.extend_from_slice(&more);
                if batch.len() > 1 << 20 {
                    break;
                }
            }
            if s.write_all(&batch).is_err() {
                break;
            }
        }
        writer_alive.store(false, Ordering::SeqCst);
        if let Some(s) = stream {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
    });
    loop {
        let msg: ClientMsg = match read_frame(&mut reader) {
            Ok(Some(m)) => m,
            _ => break,
        };
        if !alive.load(Ordering::SeqCst) {
            break;
        }
        let mut st = state.lock();
        match msg {
            ClientMsg::Hello { .. } => {}
            ClientMsg::Request { id, request: Request::SubmitPaneInput(input) } => {
                if let Err(reason) = st.submit_input(client, id, input) {
                    st.send_to(client, &ServerMsg::Reply { id, reply: Reply::PaneInput(reason) });
                }
            }
            ClientMsg::Request {
                id,
                request:
                    job @ (Request::ExecPane { .. }
                    | Request::RetrySsh { .. }
                    | Request::ProvisionSshHost { .. }),
            } => {
                if let Err(err) = st.execute(client, id, job) {
                    st.send_to(client, &ServerMsg::Reply { id, reply: Reply::Error(err) });
                }
            }
            ClientMsg::Request { id, request } => {
                #[cfg(unix)]
                let closing = matches!(request, Request::ClosePane { .. } | Request::CloseTab { .. } | Request::CloseSession { .. });
                let reply = st.handle(client, request);
                // The model goes out before the reply, so a client that
                // acts on the reply already knows the new ids.
                st.flush_model();
                // An acknowledged close must not be undone by an immediate restart.
                #[cfg(unix)]
                if closing && let Some(store) = &st.recovery {
                    let flush = store.barrier();
                    drop(st);
                    flush();
                    st = state.lock();
                }
                st.send_to(client, &ServerMsg::Reply { id, reply });
            }
            ClientMsg::Attach { pane } => st.attach(client, pane),
            ClientMsg::Detach { pane } => {
                if let Some(p) = st.panes.get_mut(&pane)
                    && p.subscribers.remove(&client)
                {
                    let _ = p.emu.send(EmuCmd::Detach { client });
                }
            }
            ClientMsg::Input { pane, data } => st.input(client, pane, data),
            ClientMsg::Resize { pane, cols, rows } => st.resize(client, pane, cols, rows, None),
            ClientMsg::ResizeWithCell { pane, cols, rows, cell_width, cell_height } => {
                st.resize(client, pane, cols, rows, Some((cell_width, cell_height)))
            }
            ClientMsg::Ping { nonce } => st.send_to(client, &ServerMsg::Pong { nonce }),
        }
    }
    let mut st = state.lock();
    st.drop_client(client);
    drop(st);
    drop(tx);
    let _ = writer_thread.join();
}

mod rex;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod bench;

/// A floating pane's default place: centered, most of the tab.
const CENTERED: [f32; 4] = [0.1, 0.1, 0.8, 0.8];

/// Keeps a floating pane's rectangle inside the tab and big enough to use.
fn clamp_bounds([x, y, w, h]: [f32; 4]) -> [f32; 4] {
    let fix = |v: f32, d: f32| if v.is_finite() { v } else { d };
    let w = fix(w, 0.8).clamp(0.1, 1.0);
    let h = fix(h, 0.8).clamp(0.1, 1.0);
    [fix(x, 0.1).clamp(0.0, 1.0 - w), fix(y, 0.1).clamp(0.0, 1.0 - h), w, h]
}

/// Where focus goes when the focused floating pane leaves: the top shown
/// float, else the tiled pane focused last, else the first tiled pane.
fn refocus(tab: &TabInfo, back: Option<PaneId>) -> PaneId {
    tab.floats
        .iter()
        .rev()
        .find(|f| !f.minimized && f.pane != tab.focused)
        .map(|f| f.pane)
        .or(back.filter(|p| tab.layout.contains(*p)))
        .unwrap_or_else(|| tab.layout.panes()[0])
}
