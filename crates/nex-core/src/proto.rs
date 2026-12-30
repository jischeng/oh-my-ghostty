//! The wire protocol between a Rex client and a Rex server.
//!
//! The server owns sessions, tabs, split layouts and terminals. A client
//! attaches to a server, receives the whole [`Model`] whenever it changes
//! (it is small: ids, names, layout), and subscribes to the terminals it
//! shows. A subscribed terminal first arrives as a [`ServerMsg::Snapshot`]
//! (escape sequences that rebuild screen, scrollback, cursor and modes in a
//! fresh emulator), then as live [`ServerMsg::Output`]. Terminal bytes never
//! pass through a structured form: the client feeds them to its own
//! emulator, which keeps latency and bandwidth at what the program wrote.
//!
//! Frames are a little-endian `u32` length followed by a postcard-encoded
//! message. Every request carries an id; its [`Reply`] comes back once.

use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

/// Bumped on any incompatible change to the messages below.
pub const PROTOCOL_VERSION: u32 = 11;

/// The protocols before this one, newest first. A server still speaks them
/// to older apps, and an app to an older server still running its
/// sessions: 10 has no managed port forwarding, 9 has no checked PTY submissions or title provenance, 8 has
/// no pane context or SSH requests, 7 has no [`Request::MoveTabToSession`], 6 no
/// [`ClientMsg::ResizeWithCell`], 5 no hidden panes, 4 no floating panes
/// either.
pub const LEGACY_PROTOCOLS: [u32; 7] = [10, 9, 8, 7, 6, 5, 4];

/// The oldest protocol whose [`Model`] is this one: older ones read and
/// write it through [`legacy`].
pub const MODEL_PROTOCOL: u32 = 10;

/// The largest frame either side accepts (a snapshot of a full scrollback
/// fits well under this).
pub const MAX_FRAME: usize = 64 * 1024 * 1024;

pub type SessionId = u64;
pub type TabId = u64;
pub type PaneId = u64;
pub type ClientId = u64;

/// Which way a split lays its children out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Axis {
    /// Side by side, left to right.
    Horizontal,
    /// Stacked, top to bottom.
    Vertical,
}

/// Where a new pane goes relative to the one split.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SplitDirection {
    Right,
    Left,
    Down,
    Up,
    /// Right when the pane is wider than tall (in cells, corrected for the
    /// cell's aspect), down otherwise.
    Auto,
}

/// A direction for focus moves and swaps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Direction {
    Left,
    Right,
    Up,
    Down,
}

/// A tab's split layout: the server's, never invented by a client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Layout {
    Pane(PaneId),
    Split {
        axis: Axis,
        /// Each child with its share of the split (the shares sum to 1).
        children: Vec<(f32, Layout)>,
    },
}

impl Layout {
    /// Every pane, in reading order.
    pub fn panes(&self) -> Vec<PaneId> {
        let mut out = Vec::new();
        self.collect(&mut out);
        out
    }

    fn collect(&self, out: &mut Vec<PaneId>) {
        match self {
            Layout::Pane(id) => out.push(*id),
            Layout::Split { children, .. } => children.iter().for_each(|(_, c)| c.collect(out)),
        }
    }

    pub fn contains(&self, pane: PaneId) -> bool {
        match self {
            Layout::Pane(id) => *id == pane,
            Layout::Split { children, .. } => children.iter().any(|(_, c)| c.contains(pane)),
        }
    }
}

/// What a program reports about its work (OSC 7501 and OSC 9;4), shown as
/// a tab mark, a pane header word and a notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Activity {
    /// Nothing reported, or a plain shell.
    #[default]
    Idle,
    /// Busy: a build, an agent thinking.
    Working,
    /// Waiting for the person: a question, a permission.
    Blocked,
    /// Failed.
    Error,
    /// Finished, not yet seen.
    Done,
}

impl Activity {
    pub fn parse(word: &str) -> Option<Activity> {
        Some(match word.trim().to_ascii_lowercase().as_str() {
            "idle" | "clear" | "reset" | "none" => Activity::Idle,
            "working" | "busy" | "running" | "thinking" | "start" => Activity::Working,
            "blocked" | "waiting" | "input" | "permission" | "attention" => Activity::Blocked,
            "error" | "failed" | "failure" => Activity::Error,
            "done" | "finished" | "complete" | "success" | "stop" => Activity::Done,
            _ => return None,
        })
    }

    pub fn word(self) -> &'static str {
        match self {
            Activity::Idle => "idle",
            Activity::Working => "working",
            Activity::Blocked => "blocked",
            Activity::Error => "error",
            Activity::Done => "done",
        }
    }
}

/// Identity is assigned at launch. Never infer a trusted host from terminal
/// escape sequences, program names or the existence of a local directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PaneLocation {
    Local,
    Ssh { host: String, session: String },
    /// Unmanaged SSH, or an older server without provenance.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConnectionState {
    Connecting,
    Ready,
    Reconnecting,
    Attention,
    SessionGone,
    Disconnected,
    Unknown,
}

/// Together with PaneInfo.id and cwd, a snapshot of the command target.
/// generation is opaque, changes on every transition (including A → B → A),
/// and is a string so that JS clients never round 64-bit relay generations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaneContext {
    pub location: PaneLocation,
    pub state: ConnectionState,
    pub generation: String,
}

impl PaneContext {
    pub fn unknown() -> Self {
        Self { location: PaneLocation::Unknown, state: ConnectionState::Unknown, generation: String::new() }
    }

    pub fn is_local(&self) -> bool {
        self.location == PaneLocation::Local
    }
}

/// Display hint only. Neither the identity nor the title authenticates the
/// foreground process. Do not substitute the potentially sensitive message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramStatusTitle {
    pub app: String,
    pub title: String,
}

/// A terminal the server runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaneInfo {
    pub id: PaneId,
    /// The name a person gave it, if any.
    pub name: Option<String>,
    /// The title the program set (OSC 0/2), else the program's name.
    pub title: String,
    /// Local shell cwd or omgd-reported remote cwd. Empty while unavailable.
    pub cwd: String,
    /// The program it started.
    pub program: String,
    pub pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    /// The exit code once the program ended (the pane stays until closed).
    pub exited: Option<i32>,
    pub activity: Activity,
    /// What the program said with its activity (OSC 7501's message).
    pub activity_message: Option<String>,
    /// Progress 0–100 (OSC 9;4), `None` when none is shown.
    pub progress: Option<u8>,
    /// A bell rang since a client last looked at it.
    pub bell: bool,
    /// The client that owns its size (`None`: nobody does).
    pub owner: Option<ClientId>,
    /// Seconds since the program last wrote output.
    pub last_output_ms: u64,
    /// Whether the shell is at a prompt (OSC 133 A/B seen after the last
    /// command ended) — the "idle shell" test closing uses.
    pub at_prompt: bool,
    pub context: PaneContext,
    /// Canonical no-echo input or omgd's private password flag. None if unknown.
    pub password_input: Option<bool>,
    /// Actual local foreground process group leader. Not the SSH viewer PID.
    pub foreground_pid: Option<u32>,
    pub program_status: Option<ProgramStatusTitle>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TabInfo {
    pub id: TabId,
    /// A name a person gave the tab; otherwise clients derive one from the
    /// focused pane.
    pub name: Option<String>,
    pub layout: Layout,
    pub focused: PaneId,
    /// The pane shown alone, when one is zoomed.
    pub zoomed: Option<PaneId>,
    /// Notifications and sounds stay quiet for it.
    pub muted: bool,
    /// Panes floating above the split layout, bottom to top (Rex's
    /// floating layers).
    pub floats: Vec<Float>,
}

impl TabInfo {
    pub fn new(id: TabId, pane: PaneId) -> Self {
        TabInfo { id, name: None, layout: Layout::Pane(pane), focused: pane, zoomed: None, muted: false, floats: Vec::new() }
    }

    /// Whether the pane is in the tab, tiled or floating.
    pub fn holds(&self, pane: PaneId) -> bool {
        self.layout.contains(pane) || self.float(pane).is_some()
    }

    pub fn float(&self, pane: PaneId) -> Option<&Float> {
        self.floats.iter().find(|f| f.pane == pane)
    }

    /// Every pane: the tiled ones in reading order, then the floating ones.
    pub fn panes(&self) -> Vec<PaneId> {
        let mut out = self.layout.panes();
        out.extend(self.floats.iter().map(|f| f.pane));
        out
    }
}

/// A pane floating above a tab's split layout.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Float {
    pub pane: PaneId,
    /// x, y, width and height as fractions of the tab's area.
    pub bounds: [f32; 4],
    /// Hidden until shown again; the pane keeps running.
    pub minimized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: SessionId,
    pub name: String,
    pub tabs: Vec<TabInfo>,
    pub active_tab: TabId,
    /// Unix seconds.
    pub created_at: u64,
    /// Unix seconds of the last input or focus change.
    pub last_active_at: u64,
    /// Panes taken out of the session's tabs that keep running (Rex's
    /// detached blocks), until docked beside a pane again or closed.
    pub hidden: Vec<PaneId>,
    /// Only the server's default name is eligible for an automatic label.
    pub auto_name: bool,
}

/// Everything a client draws its chrome from.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Model {
    /// Bumped on every change.
    pub version: u64,
    pub sessions: Vec<SessionInfo>,
    pub panes: Vec<PaneInfo>,
}

impl Model {
    pub fn pane(&self, id: PaneId) -> Option<&PaneInfo> {
        self.panes.iter().find(|p| p.id == id)
    }
    pub fn session(&self, id: SessionId) -> Option<&SessionInfo> {
        self.sessions.iter().find(|s| s.id == id)
    }
    pub fn tab(&self, id: TabId) -> Option<(&SessionInfo, &TabInfo)> {
        self.sessions
            .iter()
            .find_map(|s| s.tabs.iter().find(|t| t.id == id).map(|t| (s, t)))
    }
    pub fn tab_of_pane(&self, pane: PaneId) -> Option<(&SessionInfo, &TabInfo)> {
        self.sessions.iter().find_map(|s| {
            s.tabs
                .iter()
                .find(|t| t.layout.contains(pane))
                .map(|t| (s, t))
        })
    }
}

/// Facts about the server, for Settings → Server.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ServerInfo {
    pub version: String,
    pub protocol: u32,
    pub pid: u32,
    pub host_name: String,
    pub os: String,
    /// Unix seconds.
    pub started_at: u64,
    pub address: String,
    pub default_shell: String,
    pub clients: u32,
}

/// A directory entry, for **Go to directory…** and **Insert path…**.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DirEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DirListing {
    /// The directory listed, absolute.
    pub path: String,
    pub entries: Vec<DirEntry>,
}

/// An interactive paste and Return, bound to a particular client and
/// pane context. A transport failure leaves the outcome uncertain. Never retry.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct PaneSubmission {
    pub pane: PaneId,
    pub client: ClientId,
    pub generation: String,
    pub foreground_pid: Option<u32>,
    pub auto_agent: Option<String>,
    pub text: String,
}

impl std::fmt::Debug for PaneSubmission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PaneSubmission")
            .field("pane", &self.pane)
            .field("bytes", &self.text.len())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputResult {
    Sent,
    PasswordInput,
    AgentNotForeground,
    TargetMismatch,
    UnsafePayload,
    DeliveryFailed,
}

/// Something a client asks the server to do. Every request is answered
/// once with a [`Reply`]; none is retried by either side.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Request {
    ServerInfo,
    /// The shell new panes start, kept for the next server too (`None`: the
    /// platform's default).
    SetShell { command: Option<Vec<String>> },
    /// Starts a session with one tab and one pane.
    CreateSession {
        name: Option<String>,
        cwd: Option<String>,
        command: Option<Vec<String>>,
    },
    RenameSession { session: SessionId, name: String },
    CloseSession { session: SessionId },
    NewTab {
        session: SessionId,
        cwd: Option<String>,
        /// Insert after this tab (default: at the end).
        after: Option<TabId>,
        command: Option<Vec<String>>,
    },
    CloseTab { tab: TabId },
    /// `None` clears the name, returning to the derived title.
    RenameTab { tab: TabId, name: Option<String> },
    MoveTab { tab: TabId, index: usize },
    SelectTab { tab: TabId },
    MuteTab { tab: TabId, muted: bool },
    Split {
        pane: PaneId,
        direction: SplitDirection,
        /// The new pane's share, 0.1–0.9 (default half).
        share: Option<f32>,
        cwd: Option<String>,
    },
    ClosePane { pane: PaneId },
    FocusPane { pane: PaneId },
    FocusDirection { pane: PaneId, direction: Direction },
    /// Sets the shares of the split at `path` (child indices from the root).
    SetShares { tab: TabId, path: Vec<u16>, shares: Vec<f32> },
    /// Grows the pane by `cells` toward `direction` (negative shrinks).
    ResizePane { pane: PaneId, direction: Direction, amount: f32 },
    Balance { tab: TabId },
    /// Toggles zoom when `zoom` is `None`.
    Zoom { pane: PaneId, zoom: Option<bool> },
    SwapPanes { a: PaneId, b: PaneId },
    SwapDirection { pane: PaneId, direction: Direction },
    /// Moves a pane into another tab (`None`: a new tab of its session).
    MovePaneToTab { pane: PaneId, tab: Option<TabId> },
    RenamePane { pane: PaneId, name: Option<String> },
    /// Clears a pane's bell and done marks: a client looked at it.
    MarkSeen { pane: PaneId },
    /// Clears the scrollback (and the screen when `screen`).
    ClearScrollback { pane: PaneId, screen: bool },
    /// Restarts an exited pane's program in place.
    Respawn { pane: PaneId },
    /// Local panes only. ID 0 with an absolute path is the local server's
    /// Full Disk Access probe, independent of any pane.
    ListDir { pane: PaneId, path: Option<String> },
    StopServer,
    /// Moves `pane` beside `target` (in the same tab) on `direction`'s
    /// side: a pane dragged onto an edge of another. Last, so the variants
    /// before it keep their wire numbers.
    DockPane { pane: PaneId, target: PaneId, direction: SplitDirection },
    /// Opens a pane floating above `tab` at `bounds` (fractions of the
    /// tab's area) and focuses it.
    NewFloat {
        tab: TabId,
        bounds: [f32; 4],
        cwd: Option<String>,
        command: Option<Vec<String>>,
    },
    /// Lifts a tiled pane out of its split to float above the tab
    /// (`None`: centered).
    FloatPane { pane: PaneId, bounds: Option<[f32; 4]> },
    /// Hides a floating pane, or shows and focuses it again.
    MinimizeFloat { pane: PaneId, minimized: bool },
    /// Starts a pane in `session` that is in none of its tabs (a hidden
    /// pane, Rex's `session.new_block`); `DockPane` places it.
    NewHiddenPane {
        session: SessionId,
        cwd: Option<String>,
        command: Option<Vec<String>>,
    },
    /// Takes a pane out of its tab; it keeps running, hidden in its
    /// session, until docked again (Rex's `session.detach_block`).
    HidePane { pane: PaneId },
    /// Moves a tab, its programs running on, to another session at `index`
    /// (`None`: the end). A session left without tabs stays (protocol 8).
    MoveTabToSession { tab: TabId, session: SessionId, index: Option<usize> },
    /// Protocol 9. The server chooses the helper and owns the relay.
    NewSshTab { session: SessionId, after: Option<TabId>, host: String },
    /// Explicit local escape hatch even while an SSH pane is offline.
    SplitLocal { pane: PaneId, direction: SplitDirection, share: Option<f32> },
    /// Run an argv in the named pane's current directory without typing into it.
    ExecPane { pane: PaneId, generation: String, argv: Vec<String>, timeout_ms: u32 },
    /// Ask this pane's relay to reconnect now. Never resubmit a command.
    RetrySsh { pane: PaneId, generation: String },
    /// Protocol 10. Type into the existing interactive PTY, never start a command.
    SubmitPaneInput(PaneSubmission),
    /// Protocol 11. No hostname, command or arbitrary bind address comes from the client.
    PortForward { pane: PaneId, generation: String, action: PortAction },
    /// Explicitly probe or install the bundled omgd runtime on a user-managed
    /// SSH host without creating a PTY. Never auto-invoked for ad-hoc ssh.
    ProvisionSshHost { host: String, install: bool },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PortAction {
    List,
    Open { local: u16, remote: u16 },
    Close { id: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForwardInfo {
    pub id: u64,
    pub local: u16,
    pub remote: u16,
    pub connections: u32,
    pub failures: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Reply {
    Ok,
    Error(String),
    Session(SessionId, TabId, PaneId),
    Tab(TabId, PaneId),
    Pane(PaneId),
    ServerInfo(ServerInfo),
    Dir(DirListing),
    Executed {
        code: i32,
        #[serde(with = "bytes")]
        stdout: Vec<u8>,
        #[serde(with = "bytes")]
        stderr: Vec<u8>,
    },
    PaneInput(InputResult),
    PortForwards(Vec<ForwardInfo>),
}

/// What a terminal said besides its output.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum PaneEvent {
    Bell,
    /// A desktop notification the program asked for (OSC 9, OSC 777).
    Notify { title: Option<String>, body: String },
    /// OSC 7501 or a derived state change.
    Activity { activity: Activity, message: Option<String> },
    /// A copy request (OSC 52): only a focused pane's should reach the
    /// clipboard.
    Clipboard { text: String },
    /// The program ended.
    Exited { code: i32 },
    /// A shell command finished (OSC 133 D after OSC 133 B/C): its exit
    /// code, when the shell gave one, and how long it ran.
    CommandFinished { code: Option<i32>, millis: u64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ClientMsg {
    Hello {
        protocol: u32,
        token: String,
        client_name: String,
    },
    Request { id: u64, request: Request },
    /// Subscribes to a terminal: a snapshot, then live output.
    Attach { pane: PaneId },
    Detach { pane: PaneId },
    /// Bytes for the program, as typed.
    Input {
        pane: PaneId,
        #[serde(with = "bytes")]
        data: Vec<u8>,
    },
    /// The size this client shows the terminal at, in cells.
    Resize { pane: PaneId, cols: u16, rows: u16 },
    /// A theme the client wants the terminal's default colours to be (OSC
    /// 10/11/4 answers): `None` returns to the server's.
    Ping { nonce: u64 },
    /// [`ClientMsg::Resize`], with the size of a cell as this client draws
    /// it, in device pixels, as it reports the mouse (protocol 7).
    ResizeWithCell { pane: PaneId, cols: u16, rows: u16, cell_width: u16, cell_height: u16 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ServerMsg {
    Welcome {
        client: ClientId,
        info: ServerInfo,
    },
    Rejected { reason: String },
    Reply { id: u64, reply: Reply },
    Model(Model),
    /// Escape sequences that rebuild the terminal in an emulator of
    /// `cols` × `rows`; live output follows it in order.
    Snapshot {
        pane: PaneId,
        cols: u16,
        rows: u16,
        #[serde(with = "bytes")]
        data: Vec<u8>,
    },
    Output {
        pane: PaneId,
        #[serde(with = "bytes")]
        data: Vec<u8>,
    },
    /// The terminal changed size (its owner resized it).
    Resized { pane: PaneId, cols: u16, rows: u16 },
    Event { pane: PaneId, event: PaneEvent },
    Pong { nonce: u64 },
}

/// Protocol 9 lacks the input and naming fields. Protocols 4–8 have no pane context, 5 has no hidden panes, 4
/// without floating panes either. Only [`ServerMsg::Model`] differs
/// between them and this one.
pub mod legacy {
    use super::*;

    // Postcard structs have no field tags or lengths. Keep the exact old
    // representation, including when two panes follow each other in a frame.
    #[derive(Serialize, Deserialize)]
    struct Pane8 {
        id: PaneId,
        name: Option<String>,
        title: String,
        cwd: String,
        program: String,
        pid: Option<u32>,
        cols: u16,
        rows: u16,
        exited: Option<i32>,
        activity: Activity,
        activity_message: Option<String>,
        progress: Option<u8>,
        bell: bool,
        owner: Option<ClientId>,
        last_output_ms: u64,
        at_prompt: bool,
    }

    fn old_pane(p: &PaneInfo, protocol: u32) -> Pane8 {
        let PaneInfo { id, name, title, mut cwd, program, pid, cols, rows, exited, activity,
            activity_message, progress, bell, owner, last_output_ms, at_prompt, context, .. } = p.clone();
        // Legacy clients use this field as a local new-tab directory.
        if protocol < 9 && !context.is_local() {
            cwd.clear();
        }
        Pane8 { id, name, title, cwd, program, pid, cols, rows, exited, activity,
            activity_message, progress, bell, owner, last_output_ms, at_prompt }
    }

    fn new_pane(p: Pane8) -> PaneInfo {
        let Pane8 { id, name, title, cwd, program, pid, cols, rows, exited, activity,
            activity_message, progress, bell, owner, last_output_ms, at_prompt } = p;
        PaneInfo { id, name, title, cwd, program, pid, cols, rows, exited, activity,
            activity_message, progress, bell, owner, last_output_ms, at_prompt,
            context: PaneContext::unknown(), password_input: None, foreground_pid: None, program_status: None }
    }

    /// A protocol 4 tab: no floats.
    #[derive(Serialize, Deserialize)]
    struct Tab4 {
        id: TabId,
        name: Option<String>,
        layout: Layout,
        focused: PaneId,
        zoomed: Option<PaneId>,
        muted: bool,
    }

    /// A session as protocols 4 (`T` = [`Tab4`]) and 5 (`T` = [`TabInfo`])
    /// have it: no hidden panes.
    #[derive(Serialize, Deserialize)]
    struct Session<T> {
        id: SessionId,
        name: String,
        tabs: Vec<T>,
        active_tab: TabId,
        created_at: u64,
        last_active_at: u64,
    }

    // Postcard tuples have no framing: each old struct plus its appended
    // fields is byte-for-byte identical to the corresponding wire struct.
    type Session9 = (Session<TabInfo>, Vec<PaneId>);
    type Pane9 = (Pane8, PaneContext);

    #[derive(Serialize, Deserialize)]
    struct Model<T, P = Pane8> {
        version: u64,
        sessions: Vec<T>,
        panes: Vec<P>,
    }

    /// `ServerMsg::Model` keeps its variant number (3).
    #[derive(Serialize, Deserialize)]
    enum Msg<T, P = Pane8> {
        Welcome,
        Rejected,
        Reply,
        Model(Model<T, P>),
    }

    fn old_session<T>(s: &SessionInfo, tab: impl Fn(&TabInfo) -> T) -> Session<T> {
        Session {
            id: s.id,
            name: s.name.clone(),
            tabs: s.tabs.iter().map(tab).collect(),
            active_tab: s.active_tab,
            created_at: s.created_at,
            last_active_at: s.last_active_at,
        }
    }

    fn new_session<T>(s: Session<T>, hidden: Vec<PaneId>, tab: impl Fn(T) -> TabInfo) -> SessionInfo {
        SessionInfo {
            id: s.id,
            name: s.name,
            tabs: s.tabs.into_iter().map(tab).collect(),
            active_tab: s.active_tab,
            created_at: s.created_at,
            last_active_at: s.last_active_at,
            hidden,
            auto_name: false,
        }
    }

    fn old_model<T>(model: &super::Model, tab: impl Fn(&TabInfo) -> T) -> Model<Session<T>> {
        Model {
            version: model.version,
            sessions: model.sessions.iter().map(|s| old_session(s, &tab)).collect(),
            panes: model.panes.iter().map(|p| old_pane(p, 5)).collect(),
        }
    }

    fn new_model<T>(m: Model<Session<T>>, tab: impl Fn(T) -> TabInfo) -> super::Model {
        super::Model {
            version: m.version,
            sessions: m.sessions.into_iter().map(|s| new_session(s, Vec::new(), &tab)).collect(),
            panes: m.panes.into_iter().map(new_pane).collect(),
        }
    }

    /// `ServerMsg::Model(model)` as a frame of `protocol` (4–9). Before 6 hidden
    /// panes are left out; in protocol 4 a focused float reads as its
    /// tab's first pane.
    pub fn model_frame(model: &super::Model, protocol: u32) -> io::Result<Vec<u8>> {
        if protocol >= 6 {
            let sessions = model.sessions.iter().map(|s| (old_session(s, TabInfo::clone), s.hidden.clone())).collect();
            let panes = model.panes.iter().map(|p| old_pane(p, protocol));
            if protocol == 9 {
                let panes = panes.zip(model.panes.iter().map(|p| p.context.clone())).collect::<Vec<Pane9>>();
                return encode_frame(&Msg::Model(Model { version: model.version, sessions, panes }), 0);
            }
            return encode_frame(&Msg::Model(Model { version: model.version, sessions, panes: panes.collect() }), 0);
        }
        if protocol == 5 {
            return encode_frame(&Msg::Model(old_model(model, TabInfo::clone)), 0);
        }
        let m = old_model(model, |t| Tab4 {
            id: t.id,
            name: t.name.clone(),
            layout: t.layout.clone(),
            focused: if t.layout.contains(t.focused) { t.focused } else { t.layout.panes()[0] },
            zoomed: t.zoomed,
            muted: t.muted,
        });
        encode_frame(&Msg::Model(m), 0)
    }

    /// A frame's message in `protocol` (4–9). Never infer a manual-name
    /// override, PTY echo state or foreground identity from older peers.
    pub fn decode(buf: &[u8], protocol: u32) -> io::Result<ServerMsg> {
        let bad = |e: postcard::Error| io::Error::new(io::ErrorKind::InvalidData, e);
        if buf.first() != Some(&3) {
            return postcard::from_bytes(buf).map_err(bad);
        }
        let not_model = || io::Error::new(io::ErrorKind::InvalidData, "not a model");
        let sessions = |rows: Vec<Session9>| rows.into_iter().map(|(s, hidden)| new_session(s, hidden, |t| t)).collect();
        let model = if protocol == 9 {
            let Msg::Model(m) = postcard::from_bytes::<Msg<Session9, Pane9>>(buf).map_err(bad)? else { return Err(not_model()) };
            let panes = m.panes.into_iter().map(|(p, context)| PaneInfo { context, ..new_pane(p) }).collect();
            super::Model { version: m.version, sessions: sessions(m.sessions), panes }
        } else if protocol >= 6 {
            let Msg::Model(m) = postcard::from_bytes::<Msg<Session9>>(buf).map_err(bad)? else { return Err(not_model()) };
            super::Model { version: m.version, sessions: sessions(m.sessions), panes: m.panes.into_iter().map(new_pane).collect() }
        } else if protocol == 5 {
            let Msg::Model(m) = postcard::from_bytes::<Msg<Session<TabInfo>>>(buf).map_err(bad)? else { return Err(not_model()) };
            new_model(m, |t| t)
        } else {
            let Msg::Model(m) = postcard::from_bytes::<Msg<Session<Tab4>>>(buf).map_err(bad)? else { return Err(not_model()) };
            new_model(m, |t| TabInfo { id: t.id, name: t.name, layout: t.layout, focused: t.focused, zoomed: t.zoomed, muted: t.muted, floats: Vec::new() })
        };
        Ok(ServerMsg::Model(model))
    }
}

/// Terminal bytes as one byte string rather than a sequence of numbers.
/// Postcard writes both alike (a varint length, then the bytes), so the
/// wire format is unchanged; the byte string is copied whole instead of
/// visited byte by byte, on both ends.
mod bytes {
    use serde::de::{Deserializer, SeqAccess, Visitor};
    use serde::Serializer;
    use std::fmt;

    pub fn serialize<S: Serializer>(v: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bytes(v)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        d.deserialize_byte_buf(BytesVisitor)
    }

    struct BytesVisitor;

    impl<'de> Visitor<'de> for BytesVisitor {
        type Value = Vec<u8>;

        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("bytes")
        }

        fn visit_bytes<E>(self, v: &[u8]) -> Result<Vec<u8>, E> {
            Ok(v.to_vec())
        }

        fn visit_byte_buf<E>(self, v: Vec<u8>) -> Result<Vec<u8>, E> {
            Ok(v)
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<u8>, A::Error> {
            let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(1 << 20));
            while let Some(b) = seq.next_element()? {
                out.push(b);
            }
            Ok(out)
        }
    }
}

/// A postcard flavor that serializes after a 4-byte gap, so the length
/// prefix is patched in place instead of copying the message behind it.
struct Prefixed(Vec<u8>);

impl postcard::ser_flavors::Flavor for Prefixed {
    type Output = Vec<u8>;

    fn try_push(&mut self, b: u8) -> postcard::Result<()> {
        self.0.push(b);
        Ok(())
    }

    fn try_extend(&mut self, b: &[u8]) -> postcard::Result<()> {
        self.0.extend_from_slice(b);
        Ok(())
    }

    fn finalize(self) -> postcard::Result<Vec<u8>> {
        Ok(self.0)
    }
}

/// One whole frame (length prefix and message) in a buffer. `size_hint`
/// is the message's expected size, to allocate once.
pub fn encode_frame<T: Serialize>(msg: &T, size_hint: usize) -> io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(size_hint + 32);
    buf.extend_from_slice(&[0; 4]);
    let mut buf = postcard::serialize_with_flavor(msg, Prefixed(buf)).map_err(io::Error::other)?;
    let len = buf.len() - 4;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    buf[..4].copy_from_slice(&(len as u32).to_le_bytes());
    Ok(buf)
}

/// The frame of `ServerMsg::Output { pane, data }`, built from a borrowed
/// slice (no copy of the output into a message first).
pub fn output_frame(pane: PaneId, data: &[u8]) -> io::Result<Vec<u8>> {
    // The message's head (variant and pane) as postcard writes it: encode
    // the message with no data and drop the empty length byte at its end.
    let head = postcard::to_stdvec(&ServerMsg::Output { pane, data: Vec::new() }).map_err(io::Error::other)?;
    let head = &head[..head.len() - 1];
    let mut varint = [0u8; 10];
    let mut n = data.len();
    let mut vlen = 0;
    loop {
        let b = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            varint[vlen] = b;
            vlen += 1;
            break;
        }
        varint[vlen] = b | 0x80;
        vlen += 1;
    }
    let len = head.len() + vlen + data.len();
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut buf = Vec::with_capacity(4 + len);
    buf.extend_from_slice(&(len as u32).to_le_bytes());
    buf.extend_from_slice(head);
    buf.extend_from_slice(&varint[..vlen]);
    buf.extend_from_slice(data);
    Ok(buf)
}

/// Writes one frame.
pub fn write_frame<W: Write, T: Serialize>(w: &mut W, msg: &T) -> io::Result<()> {
    let buf = encode_frame(msg, 0)?;
    w.write_all(&buf)?;
    w.flush()
}

/// Reads one frame's bytes; `Ok(None)` at a clean end of stream.
pub fn read_frame_bytes<R: Read>(r: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(buf))
}

/// Reads one frame; `Ok(None)` at a clean end of stream.
pub fn read_frame<R: Read, T: for<'de> Deserialize<'de>>(r: &mut R) -> io::Result<Option<T>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    postcard::from_bytes(&buf)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let msg = ClientMsg::Input { pane: 7, data: b"ls\r".to_vec() };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).unwrap();
        let back: ClientMsg = read_frame(&mut &buf[..]).unwrap().unwrap();
        assert_eq!(back, msg);
        let none: Option<ClientMsg> = read_frame(&mut &[][..]).unwrap();
        assert!(none.is_none());
    }

    /// The byte fields are written as postcard writes a `Vec<u8>`
    /// sequence, so older peers read them unchanged.
    #[test]
    fn byte_fields_keep_the_wire_format() {
        #[derive(Serialize)]
        enum Plain {
            _Welcome,
            _Rejected,
            _Reply,
            _Model,
            Snapshot { pane: PaneId, cols: u16, rows: u16, data: Vec<u8> },
            Output { pane: PaneId, data: Vec<u8> },
        }
        let data: Vec<u8> = (0..300u32).map(|i| (i * 7) as u8).collect();
        let new = postcard::to_stdvec(&ServerMsg::Output { pane: 300, data: data.clone() }).unwrap();
        let old = postcard::to_stdvec(&Plain::Output { pane: 300, data: data.clone() }).unwrap();
        assert_eq!(new, old);
        let new = postcard::to_stdvec(&ServerMsg::Snapshot { pane: 1, cols: 80, rows: 24, data: data.clone() }).unwrap();
        let old = postcard::to_stdvec(&Plain::Snapshot { pane: 1, cols: 80, rows: 24, data: data.clone() }).unwrap();
        assert_eq!(new, old);
        // JSON (seq of numbers) still reads.
        let json = serde_json::to_string(&ServerMsg::Output { pane: 1, data: vec![1, 2, 3] }).unwrap();
        let back: ServerMsg = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ServerMsg::Output { pane: 1, data: vec![1, 2, 3] });
    }

    #[test]
    fn output_frames_match_the_generic_encoder() {
        for len in [0usize, 1, 127, 128, 16_383, 16_384, 300_000] {
            for pane in [0u64, 7, 300, u64::MAX] {
                let data: Vec<u8> = (0..len).map(|i| i as u8).collect();
                let mut generic = Vec::new();
                write_frame(&mut generic, &ServerMsg::Output { pane, data: data.clone() }).unwrap();
                assert_eq!(output_frame(pane, &data).unwrap(), generic, "len {len} pane {pane}");
                let back: ServerMsg = read_frame(&mut &generic[..]).unwrap().unwrap();
                assert_eq!(back, ServerMsg::Output { pane, data });
            }
        }
    }

    #[test]
    fn activity_words() {
        assert_eq!(Activity::parse("Working"), Some(Activity::Working));
        assert_eq!(Activity::parse("permission"), Some(Activity::Blocked));
        assert_eq!(Activity::parse("nope"), None);
    }
}
