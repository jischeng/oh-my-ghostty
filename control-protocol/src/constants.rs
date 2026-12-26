//! Canonical Control Plane v1/v2 constants: limits, methods, event topics,
//! capabilities, and JSON-RPC error codes.

pub const JSONRPC_VERSION: &str = "2.0";
pub const PROTOCOL_VERSION_V1: u32 = 1;
pub const PROTOCOL_VERSION_V2: u32 = 2;

/// Maximum NDJSON frame length excluding the trailing newline (1 MiB).
pub const MAX_FRAME_BYTES: usize = 1 << 20;
/// Maximum text payload returned by `pane.read` / `pane.wait` (768 KiB).
pub const MAX_READ_BYTES: usize = 768 * 1_024;
/// Default bounded per-connection event queue depth.
pub const MAX_PENDING_EVENTS: usize = 4_096;
/// Default soft byte cap for per-connection event queue (8 MiB).
pub const SEND_QUEUE_MAX_BYTES: usize = 8 * 1_024 * 1_024;
/// Hard byte cap for priority responses/requests before disconnect (32 MiB).
pub const SEND_QUEUE_HARD_LIMIT_BYTES: usize = 32 * 1_024 * 1_024;
/// Maximum total nodes in a declarative `InspectorNode` tree.
pub const INSPECTOR_MAX_NODES: usize = 512;
/// Maximum nesting depth in a declarative `InspectorNode` tree.
pub const INSPECTOR_MAX_DEPTH: usize = 16;
/// Maximum byte length of a single text/markdown string in an `InspectorNode`.
pub const INSPECTOR_MAX_TEXT_BYTES: usize = 16 * 1_024;
/// Maximum active floating layers per tab.
pub const LAYER_MAX_PER_TAB: usize = 8;
/// Maximum leaf blocks in a single floating layer's `BlockTreeNode`.
pub const LAYER_MAX_BLOCKS: usize = 8;

pub mod error_code {
    pub const PARSE_ERROR: i64 = -32_700;
    pub const INVALID_REQUEST: i64 = -32_600;
    pub const METHOD_NOT_FOUND: i64 = -32_601;
    pub const INVALID_PARAMS: i64 = -32_602;
    pub const INTERNAL_ERROR: i64 = -32_603;

    pub const OPERATION_FAILED: i64 = -32_000;
    pub const NOT_FOUND: i64 = -32_001;
    pub const BLOCKED: i64 = -32_002;
    pub const TIMEOUT: i64 = -32_003;
    pub const PANE_CLOSED: i64 = -32_004;
    pub const UNAVAILABLE: i64 = -32_005;

    pub const CAPABILITY_DENIED: i64 = -32_010;
    pub const PROTOCOL_INCOMPATIBLE: i64 = -32_011;
    pub const CANCELLED: i64 = -32_012;
    pub const RESOURCE_BUSY: i64 = -32_013;
    pub const GENERATION_CONFLICT: i64 = -32_014;
    pub const RATE_LIMITED: i64 = -32_015;
    pub const UNSUPPORTED_CONTEXT: i64 = -32_016;
}

pub const ALL_ERROR_CODES: &[i64] = &[
    error_code::PARSE_ERROR,
    error_code::INVALID_REQUEST,
    error_code::METHOD_NOT_FOUND,
    error_code::INVALID_PARAMS,
    error_code::INTERNAL_ERROR,
    error_code::OPERATION_FAILED,
    error_code::NOT_FOUND,
    error_code::BLOCKED,
    error_code::TIMEOUT,
    error_code::PANE_CLOSED,
    error_code::UNAVAILABLE,
    error_code::CAPABILITY_DENIED,
    error_code::PROTOCOL_INCOMPATIBLE,
    error_code::CANCELLED,
    error_code::RESOURCE_BUSY,
    error_code::GENERATION_CONFLICT,
    error_code::RATE_LIMITED,
    error_code::UNSUPPORTED_CONTEXT,
];

pub mod method {
    // v1 system
    pub const PING: &str = "ping";
    pub const DOCTOR: &str = "doctor";

    // v2 connection lifecycle
    pub const CLIENT_HELLO: &str = "client.hello";
    pub const CLIENT_READY: &str = "client.ready";
    pub const CLIENT_BYE: &str = "client.bye";

    // v2 schema introspection
    pub const API_LIST: &str = "api.list";
    pub const API_DESCRIBE: &str = "api.describe";

    // v2 events & cancellation
    pub const EVENTS_SUBSCRIBE: &str = "events.subscribe";
    pub const EVENTS_UNSUBSCRIBE: &str = "events.unsubscribe";
    pub const EVENTS_SNAPSHOT: &str = "events.snapshot";
    pub const CANCEL: &str = "$/cancel";
    pub const EVENT: &str = "event";
    pub const EVENTS_OVERFLOW: &str = "events.overflow";

    // v1 topology & actions
    pub const WORKSPACE_LIST: &str = "workspace.list";
    pub const WORKSPACE_SWITCH: &str = "workspace.switch";
    pub const WORKSPACE_NEW: &str = "workspace.new";

    pub const WINDOW_LIST: &str = "window.list";
    pub const WINDOW_NEW: &str = "window.new";
    pub const WINDOW_FOCUS: &str = "window.focus";
    pub const WINDOW_CLOSE: &str = "window.close";

    pub const TAB_LIST: &str = "tab.list";
    pub const TAB_NEW: &str = "tab.new";
    pub const TAB_FOCUS: &str = "tab.focus";
    pub const TAB_CLOSE: &str = "tab.close";

    pub const PANE_LIST: &str = "pane.list";
    pub const PANE_SPLIT: &str = "pane.split";
    pub const PANE_FOCUS: &str = "pane.focus";
    pub const PANE_CLOSE: &str = "pane.close";
    pub const PANE_ZOOM: &str = "pane.zoom";
    pub const PANE_SEND: &str = "pane.send";
    pub const PANE_READ: &str = "pane.read";
    pub const PANE_WAIT: &str = "pane.wait";
    pub const PANE_EVENTS: &str = "pane.events";
    pub const PANE_EVENT: &str = "pane.event";

    pub const RUN: &str = "run";

    pub const QUICK_TERMINAL_TOGGLE: &str = "quick_terminal.toggle";
    pub const QUICK_TERMINAL_SHOW: &str = "quick_terminal.show";
    pub const QUICK_TERMINAL_HIDE: &str = "quick_terminal.hide";

    pub const EDITOR_OPEN: &str = "editor.open";
    pub const VIEWER_OPEN: &str = "viewer.open";

    // v2 Phase 1 extensibility methods
    pub const ACTION_REGISTER: &str = "action.register";
    pub const ACTION_UNREGISTER: &str = "action.unregister";
    pub const ACTION_LIST: &str = "action.list";
    pub const ACTION_INVOKE: &str = "action.invoke";

    pub const UI_PICK: &str = "ui.pick";
    pub const UI_INPUT: &str = "ui.input";
    pub const UI_NOTIFY: &str = "ui.notify";

    pub const CONFIG_RELOAD: &str = "config.reload";
    pub const CONFIG_STATUS: &str = "config.status";
    pub const SETTINGS_GET: &str = "settings.get";

    // v2 Phase 2 keymap & mode methods
    pub const KEYMAP_APPLY: &str = "keymap.apply";
    pub const KEYMAP_LIST: &str = "keymap.list";
    pub const KEYMAP_CHECK: &str = "keymap.check";
    pub const KEYBINDING_INVOKE: &str = "keybinding.invoke";
    pub const MODE_ENTER: &str = "mode.enter";
    pub const MODE_EXIT: &str = "mode.exit";

    // v2 Phase 3 extension slot & quick input methods
    pub const SLOT_INSPECTOR_REGISTER: &str = "slot.inspector.register";
    pub const SLOT_INSPECTOR_UNREGISTER: &str = "slot.inspector.unregister";
    pub const SLOT_INSPECTOR_UPDATE: &str = "slot.inspector.update";
    pub const SLOT_INSPECTOR_VISIBILITY: &str = "slot.inspector.visibility";
    pub const SLOT_INSPECTOR_ACTION: &str = "slot.inspector.action";
    pub const SLOT_TAB_DECORATE: &str = "slot.tab.decorate";
    pub const SLOT_TAB_CLEAR: &str = "slot.tab.clear";
    pub const SLOT_TAB_MENU: &str = "slot.tab.menu";
    pub const SLOT_STATUS_SET: &str = "slot.status.set";
    pub const SLOT_STATUS_CLEAR: &str = "slot.status.clear";
    pub const QUICK_INPUT_INSERT: &str = "quick_input.insert";

    // v2 Phase 4 floating layer & persistent session methods
    pub const LAYER_OPEN: &str = "layer.open";
    pub const LAYER_CLOSE: &str = "layer.close";
    pub const LAYER_UPDATE: &str = "layer.update";
    pub const LAYER_RAISE: &str = "layer.raise";
    pub const LAYER_LOWER: &str = "layer.lower";
    pub const LAYER_FOCUS: &str = "layer.focus";
    pub const LAYER_LIST: &str = "layer.list";

    pub const SESSION_LIST: &str = "session.list";
    pub const SESSION_ATTACH: &str = "session.attach";
    pub const SESSION_TERMINATE: &str = "session.terminate";

    // v2 Phase 5 unified block & remaining Section 5.3 topology methods
    pub const TAB_MOVE: &str = "tab.move";
    pub const PANE_MOVE: &str = "pane.move";
    pub const PANE_SWAP: &str = "pane.swap";
    pub const PANE_RESIZE: &str = "pane.resize";

    pub const BLOCK_LIST: &str = "block.list";
    pub const BLOCK_DESCRIBE: &str = "block.describe";
    pub const BLOCK_CALL: &str = "block.call";
    pub const BLOCK_MOVE: &str = "block.move";
    pub const BLOCK_FLOAT: &str = "block.float";
    pub const BLOCK_DOCK: &str = "block.dock";
}

pub const V1_METHODS: &[&str] = &[
    method::PING,
    method::DOCTOR,
    method::WORKSPACE_LIST,
    method::WORKSPACE_SWITCH,
    method::WORKSPACE_NEW,
    method::WINDOW_LIST,
    method::WINDOW_NEW,
    method::WINDOW_FOCUS,
    method::WINDOW_CLOSE,
    method::TAB_LIST,
    method::TAB_NEW,
    method::TAB_FOCUS,
    method::TAB_CLOSE,
    method::PANE_LIST,
    method::PANE_SPLIT,
    method::PANE_FOCUS,
    method::PANE_CLOSE,
    method::PANE_ZOOM,
    method::PANE_SEND,
    method::PANE_READ,
    method::PANE_WAIT,
    method::PANE_EVENTS,
    method::PANE_EVENT,
    method::RUN,
    method::QUICK_TERMINAL_TOGGLE,
    method::QUICK_TERMINAL_SHOW,
    method::QUICK_TERMINAL_HIDE,
    method::EDITOR_OPEN,
    method::VIEWER_OPEN,
    method::ACTION_REGISTER,
    method::ACTION_UNREGISTER,
    method::ACTION_LIST,
    method::ACTION_INVOKE,
    method::UI_PICK,
    method::UI_INPUT,
    method::UI_NOTIFY,
    method::CONFIG_RELOAD,
    method::CONFIG_STATUS,
    method::SETTINGS_GET,
];

pub const V2_METHODS: &[&str] = &[
    method::CLIENT_HELLO,
    method::CLIENT_READY,
    method::CLIENT_BYE,
    method::API_LIST,
    method::API_DESCRIBE,
    method::EVENTS_SUBSCRIBE,
    method::EVENTS_UNSUBSCRIBE,
    method::EVENTS_SNAPSHOT,
    method::CANCEL,
    method::EVENT,
    method::EVENTS_OVERFLOW,
    method::ACTION_REGISTER,
    method::ACTION_UNREGISTER,
    method::ACTION_LIST,
    method::ACTION_INVOKE,
    method::UI_PICK,
    method::UI_INPUT,
    method::UI_NOTIFY,
    method::CONFIG_RELOAD,
    method::CONFIG_STATUS,
    method::SETTINGS_GET,
    method::KEYMAP_APPLY,
    method::KEYMAP_LIST,
    method::KEYMAP_CHECK,
    method::KEYBINDING_INVOKE,
    method::MODE_ENTER,
    method::MODE_EXIT,
    method::SLOT_INSPECTOR_REGISTER,
    method::SLOT_INSPECTOR_UNREGISTER,
    method::SLOT_INSPECTOR_UPDATE,
    method::SLOT_INSPECTOR_VISIBILITY,
    method::SLOT_INSPECTOR_ACTION,
    method::SLOT_TAB_DECORATE,
    method::SLOT_TAB_CLEAR,
    method::SLOT_TAB_MENU,
    method::SLOT_STATUS_SET,
    method::SLOT_STATUS_CLEAR,
    method::QUICK_INPUT_INSERT,
    method::LAYER_OPEN,
    method::LAYER_CLOSE,
    method::LAYER_UPDATE,
    method::LAYER_RAISE,
    method::LAYER_LOWER,
    method::LAYER_FOCUS,
    method::LAYER_LIST,
    method::SESSION_LIST,
    method::SESSION_ATTACH,
    method::SESSION_TERMINATE,
    method::TAB_MOVE,
    method::PANE_MOVE,
    method::PANE_SWAP,
    method::PANE_RESIZE,
    method::BLOCK_LIST,
    method::BLOCK_DESCRIBE,
    method::BLOCK_CALL,
    method::BLOCK_MOVE,
    method::BLOCK_FLOAT,
    method::BLOCK_DOCK,
];

pub const ALL_METHODS: &[&str] = &[
    method::PING,
    method::DOCTOR,
    method::CLIENT_HELLO,
    method::CLIENT_READY,
    method::CLIENT_BYE,
    method::API_LIST,
    method::API_DESCRIBE,
    method::EVENTS_SUBSCRIBE,
    method::EVENTS_UNSUBSCRIBE,
    method::EVENTS_SNAPSHOT,
    method::CANCEL,
    method::EVENT,
    method::EVENTS_OVERFLOW,
    method::WORKSPACE_LIST,
    method::WORKSPACE_SWITCH,
    method::WORKSPACE_NEW,
    method::WINDOW_LIST,
    method::WINDOW_NEW,
    method::WINDOW_FOCUS,
    method::WINDOW_CLOSE,
    method::TAB_LIST,
    method::TAB_NEW,
    method::TAB_FOCUS,
    method::TAB_CLOSE,
    method::PANE_LIST,
    method::PANE_SPLIT,
    method::PANE_FOCUS,
    method::PANE_CLOSE,
    method::PANE_ZOOM,
    method::PANE_SEND,
    method::PANE_READ,
    method::PANE_WAIT,
    method::PANE_EVENTS,
    method::PANE_EVENT,
    method::RUN,
    method::QUICK_TERMINAL_TOGGLE,
    method::QUICK_TERMINAL_SHOW,
    method::QUICK_TERMINAL_HIDE,
    method::EDITOR_OPEN,
    method::VIEWER_OPEN,
    method::ACTION_REGISTER,
    method::ACTION_UNREGISTER,
    method::ACTION_LIST,
    method::ACTION_INVOKE,
    method::UI_PICK,
    method::UI_INPUT,
    method::UI_NOTIFY,
    method::CONFIG_RELOAD,
    method::CONFIG_STATUS,
    method::SETTINGS_GET,
    method::KEYMAP_APPLY,
    method::KEYMAP_LIST,
    method::KEYMAP_CHECK,
    method::KEYBINDING_INVOKE,
    method::MODE_ENTER,
    method::MODE_EXIT,
    method::SLOT_INSPECTOR_REGISTER,
    method::SLOT_INSPECTOR_UNREGISTER,
    method::SLOT_INSPECTOR_UPDATE,
    method::SLOT_INSPECTOR_VISIBILITY,
    method::SLOT_INSPECTOR_ACTION,
    method::SLOT_TAB_DECORATE,
    method::SLOT_TAB_CLEAR,
    method::SLOT_TAB_MENU,
    method::SLOT_STATUS_SET,
    method::SLOT_STATUS_CLEAR,
    method::QUICK_INPUT_INSERT,
    method::LAYER_OPEN,
    method::LAYER_CLOSE,
    method::LAYER_UPDATE,
    method::LAYER_RAISE,
    method::LAYER_LOWER,
    method::LAYER_FOCUS,
    method::LAYER_LIST,
    method::SESSION_LIST,
    method::SESSION_ATTACH,
    method::SESSION_TERMINATE,
    method::TAB_MOVE,
    method::PANE_MOVE,
    method::PANE_SWAP,
    method::PANE_RESIZE,
    method::BLOCK_LIST,
    method::BLOCK_DESCRIBE,
    method::BLOCK_CALL,
    method::BLOCK_MOVE,
    method::BLOCK_FLOAT,
    method::BLOCK_DOCK,
];

pub mod topic {
    pub const PANE_OPENED: &str = "pane.opened";
    pub const PANE_CLOSED: &str = "pane.closed";
    pub const PANE_FOCUSED: &str = "pane.focused";
    pub const PANE_TITLE_CHANGED: &str = "pane.title_changed";
    pub const PANE_CWD_CHANGED: &str = "pane.cwd_changed";
    pub const PANE_BELL: &str = "pane.bell";
    pub const PANE_COMMAND_FINISHED: &str = "pane.command_finished";
    pub const PANE_CHILD_EXITED: &str = "pane.child_exited";
    pub const PANE_PROGRESS_CHANGED: &str = "pane.progress_changed";
    pub const PANE_PROCESS_CHANGED: &str = "pane.process_changed";
    pub const PANE_INPUT_BLOCKED_CHANGED: &str = "pane.input_blocked_changed";

    pub const AGENT_ACTIVITY_CHANGED: &str = "agent.activity_changed";

    pub const TAB_CREATED: &str = "tab.created";
    pub const TAB_CLOSED: &str = "tab.closed";
    pub const TAB_SELECTED: &str = "tab.selected";
    pub const TAB_TITLE_CHANGED: &str = "tab.title_changed";
    pub const TAB_MOVED: &str = "tab.moved";
    pub const TAB_ACTIVITY_CHANGED: &str = "tab.activity_changed";

    pub const WORKSPACE_CREATED: &str = "workspace.created";
    pub const WORKSPACE_RENAMED: &str = "workspace.renamed";
    pub const WORKSPACE_DELETED: &str = "workspace.deleted";
    pub const WORKSPACE_SWITCHED: &str = "workspace.switched";

    pub const WINDOW_CREATED: &str = "window.created";
    pub const WINDOW_CLOSED: &str = "window.closed";
    pub const WINDOW_FOCUSED: &str = "window.focused";

    pub const LAYER_OPENED: &str = "layer.opened";
    pub const LAYER_CLOSED: &str = "layer.closed";
    pub const LAYER_FOCUSED: &str = "layer.focused";
    pub const LAYER_BOUNDS_CHANGED: &str = "layer.bounds_changed";

    pub const BLOCK_CREATED: &str = "block.created";
    pub const BLOCK_CLOSED: &str = "block.closed";
    pub const BLOCK_MOVED: &str = "block.moved";

    pub const CONFIG_RELOADED: &str = "config.reloaded";
    pub const CONFIG_FAILED: &str = "config.failed";

    pub const KEYMAP_CHANGED: &str = "keymap.changed";
    pub const KEYMAP_MODE_CHANGED: &str = "keymap.mode_changed";
}

pub const ALL_TOPICS: &[&str] = &[
    topic::PANE_OPENED,
    topic::PANE_CLOSED,
    topic::PANE_FOCUSED,
    topic::PANE_TITLE_CHANGED,
    topic::PANE_CWD_CHANGED,
    topic::PANE_BELL,
    topic::PANE_COMMAND_FINISHED,
    topic::PANE_CHILD_EXITED,
    topic::PANE_PROGRESS_CHANGED,
    topic::PANE_PROCESS_CHANGED,
    topic::PANE_INPUT_BLOCKED_CHANGED,
    topic::AGENT_ACTIVITY_CHANGED,
    topic::TAB_CREATED,
    topic::TAB_CLOSED,
    topic::TAB_SELECTED,
    topic::TAB_TITLE_CHANGED,
    topic::TAB_MOVED,
    topic::TAB_ACTIVITY_CHANGED,
    topic::WORKSPACE_CREATED,
    topic::WORKSPACE_RENAMED,
    topic::WORKSPACE_DELETED,
    topic::WORKSPACE_SWITCHED,
    topic::WINDOW_CREATED,
    topic::WINDOW_CLOSED,
    topic::WINDOW_FOCUSED,
    topic::LAYER_OPENED,
    topic::LAYER_CLOSED,
    topic::LAYER_FOCUSED,
    topic::LAYER_BOUNDS_CHANGED,
    topic::BLOCK_CREATED,
    topic::BLOCK_CLOSED,
    topic::BLOCK_MOVED,
    topic::CONFIG_RELOADED,
    topic::CONFIG_FAILED,
    topic::KEYMAP_CHANGED,
    topic::KEYMAP_MODE_CHANGED,
];

pub const COALESCEABLE_TOPICS: &[&str] = &[
    topic::PANE_TITLE_CHANGED,
    topic::PANE_CWD_CHANGED,
    topic::PANE_PROGRESS_CHANGED,
    topic::TAB_TITLE_CHANGED,
    topic::LAYER_BOUNDS_CHANGED,
];

pub mod capability {
    pub const EVENTS: &str = "events";
    pub const ACTIONS: &str = "actions";
    pub const UI_PROMPT: &str = "ui.prompt";
    pub const SLOTS: &str = "slots";
    pub const LAYER: &str = "layer";
    pub const TOPOLOGY_WRITE: &str = "topology.write";
    pub const PANE_READ: &str = "pane.read";
    pub const PANE_WRITE: &str = "pane.write";
    pub const PROCESS_EXEC: &str = "process.exec";
}

pub const ALL_CAPABILITIES: &[&str] = &[
    capability::EVENTS,
    capability::ACTIONS,
    capability::UI_PROMPT,
    capability::SLOTS,
    capability::LAYER,
    capability::TOPOLOGY_WRITE,
    capability::PANE_READ,
    capability::PANE_WRITE,
    capability::PROCESS_EXEC,
];

pub fn is_known_method(name: &str) -> bool {
    ALL_METHODS.contains(&name)
}

pub fn is_known_topic(name: &str) -> bool {
    ALL_TOPICS.contains(&name)
}

pub fn is_coalesceable_topic(name: &str) -> bool {
    COALESCEABLE_TOPICS.contains(&name)
}

pub fn is_known_capability(name: &str) -> bool {
    ALL_CAPABILITIES.contains(&name)
}
