//! Bidirectional JSON-RPC 2.0 frame types and Control Plane v1/v2 DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::constants::{
    error_code, INSPECTOR_MAX_DEPTH, INSPECTOR_MAX_NODES, INSPECTOR_MAX_TEXT_BYTES,
    JSONRPC_VERSION, LAYER_MAX_BLOCKS, MAX_FRAME_BYTES,
};

/// JSON-RPC 2.0 request/response identifier (integer or string).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RpcId {
    Number(i64),
    String(String),
}

/// JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(code: i64, message: impl Into<String>, data: Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn parse_error(message: impl Into<String>) -> Self {
        Self::new(error_code::PARSE_ERROR, message)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(error_code::INVALID_REQUEST, message)
    }

    pub fn method_not_found(method: &str) -> Self {
        Self::new(
            error_code::METHOD_NOT_FOUND,
            format!("Unknown method `{method}`"),
        )
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(error_code::INVALID_PARAMS, message)
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::new(error_code::INTERNAL_ERROR, message)
    }

    pub fn capability_denied(message: impl Into<String>) -> Self {
        Self::new(error_code::CAPABILITY_DENIED, message)
    }

    pub fn protocol_incompatible(message: impl Into<String>) -> Self {
        Self::new(error_code::PROTOCOL_INCOMPATIBLE, message)
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::new(error_code::CANCELLED, message)
    }
}

/// JSON-RPC 2.0 request (has both `id` and `method`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcRequest {
    pub jsonrpc: String,
    pub id: RpcId,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl RpcRequest {
    pub fn new(id: i64, method: impl Into<String>, params: Option<Value>) -> Self {
        Self::with_id(RpcId::Number(id), method, params)
    }

    pub fn with_id(id: RpcId, method: impl Into<String>, params: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id,
            method: method.into(),
            params,
        }
    }

    pub fn encode_line(&self) -> Result<Vec<u8>, String> {
        let mut bytes =
            serde_json::to_vec(self).map_err(|e| format!("failed to encode request: {e}"))?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err(format!(
                "request exceeds {} byte frame limit ({} bytes)",
                MAX_FRAME_BYTES,
                bytes.len()
            ));
        }
        bytes.push(b'\n');
        Ok(bytes)
    }
}

/// JSON-RPC 2.0 response (has `result` XOR `error`, plus optional `id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResponse {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<RpcId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn success(id: RpcId, result: Value) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id: Some(id),
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: Option<RpcId>, error: RpcError) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id,
            result: None,
            error: Some(error),
        }
    }
}

/// JSON-RPC 2.0 notification (has `method`, no `id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl RpcNotification {
    pub fn new(method: impl Into<String>, params: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            method: method.into(),
            params,
        }
    }
}

/// Bidirectional JSON-RPC 2.0 frame decoded from one NDJSON line.
#[derive(Debug, Clone, PartialEq)]
pub enum RpcFrame {
    Request(RpcRequest),
    Notification(RpcNotification),
    Response(RpcResponse),
}

// MARK: - Control Plane v2 Handshake & Lifecycle DTOs

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolRange {
    pub min: u32,
    pub max: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientInfo {
    pub kind: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientHelloParams {
    pub protocol: ProtocolRange,
    pub client: ClientInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub features: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Principal {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostInfo {
    pub app_version: String,
    pub channel: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolLimits {
    pub max_frame_bytes: usize,
    pub max_pending_events: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientWelcomeResult {
    pub protocol: u32,
    pub principal: Principal,
    pub granted: Vec<String>,
    pub host: HostInfo,
    pub limits: ProtocolLimits,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientReadyParams {
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ClientByeParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CancelParams {
    pub id: RpcId,
}

// MARK: - Control Plane v2 Metadata & Event DTOs

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ApiListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiDescribeParams {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventsSubscribeParams {
    pub topics: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<Value>,
    #[serde(default)]
    pub snapshot: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventsSubscribeResult {
    pub subscription: String,
    pub seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventsUnsubscribeParams {
    pub subscription: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct EventsSnapshotParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topics: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventNotificationParams {
    pub subscription: String,
    pub seq: u64,
    pub topic: String,
    pub ts_ms: u64,
    pub data: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventsOverflowParams {
    pub subscription: String,
    pub dropped: u64,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AgentActivityState {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "needsAttention")]
    NeedsAttention,
    #[serde(rename = "error")]
    Error,
}

// MARK: - Shared v1/v2 Topology & CLI DTOs

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub is_active: bool,
    pub window_count: usize,
    pub tab_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Window {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    pub is_focused: bool,
    pub is_fullscreen: bool,
    pub is_parked: bool,
    pub tab_count: usize,
    #[serde(default)]
    pub active_tab_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tab {
    pub id: String,
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    pub title: String,
    pub index: usize,
    pub is_selected: bool,
    pub is_focused: bool,
    pub is_parked: bool,
    pub pane_count: usize,
    #[serde(default)]
    pub active_pane_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pane {
    pub id: String,
    pub tab_id: String,
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    pub title: String,
    #[serde(default)]
    pub cwd: Option<String>,
    pub is_focused: bool,
    pub is_zoomed: bool,
    pub is_readonly: bool,
    pub is_parked: bool,
    pub process_exited: bool,
    pub blocks_programmatic_input: bool,
    #[serde(default)]
    pub cols: Option<u32>,
    #[serde(default)]
    pub rows: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaitResult {
    pub pane_id: String,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub window_id: Option<String>,
    pub reason: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<i32>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadResult {
    pub pane_id: String,
    pub scope: String,
    pub text: String,
    pub truncated: bool,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DoctorResult {
    pub ok: bool,
    pub protocol_version: u32,
    pub channel: String,
    pub app_version: String,
    pub ghostty_version: String,
    pub build_mode: String,
    pub pid: u32,
    pub socket_path: String,
    pub workspace_count: usize,
    pub window_count: usize,
    pub tab_count: usize,
    pub pane_count: usize,
    pub active_connections: usize,
}

// MARK: - Control Plane v2 Phase 2 Keymap & Mode DTOs

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyBindingEntry {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_id: Option<String>,
    #[serde(default)]
    pub when: crate::keys::KeyWhen,
    #[serde(default)]
    pub passthrough: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyUnbindEntry {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyModeEntry {
    pub name: String,
    #[serde(default)]
    pub exclusive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_enter_callback_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_exit_callback_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeymapApplyParams {
    pub generation: u64,
    #[serde(default)]
    pub bindings: Vec<KeyBindingEntry>,
    #[serde(default)]
    pub unbinds: Vec<KeyUnbindEntry>,
    #[serde(default)]
    pub modes: Vec<KeyModeEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeybindingInvokeParams {
    pub callback_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctx: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModeEnterParams {
    pub name: String,
    #[serde(default)]
    pub once: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ModeExitParams {
    #[serde(default)]
    pub all: bool,
}

// MARK: - Control Plane v2 Phase 3 Extension Slot & QuickInput DTOs

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectorTextStyle {
    #[default]
    Body,
    Caption,
    Headline,
    Monospaced,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectorTextTone {
    #[default]
    Default,
    Secondary,
    Accent,
    Success,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectorActionRole {
    #[default]
    Default,
    Primary,
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InspectorFieldItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub label: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub monospaced: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InspectorRowAction {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "is_default_action_role")]
    pub role: InspectorActionRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InspectorListItem {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<InspectorRowAction>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InspectorNode {
    Section {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "is_false")]
        collapsible: bool,
        #[serde(default, skip_serializing_if = "is_false")]
        collapsed: bool,
        #[serde(default)]
        children: Vec<InspectorNode>,
    },
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "is_default_text_style")]
        style: InspectorTextStyle,
        #[serde(default, skip_serializing_if = "is_default_text_tone")]
        tone: InspectorTextTone,
    },
    Markdown {
        markdown: String,
    },
    Fields {
        #[serde(default)]
        items: Vec<InspectorFieldItem>,
    },
    List {
        #[serde(default)]
        items: Vec<InspectorListItem>,
    },
    Button {
        title: String,
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        #[serde(default, skip_serializing_if = "is_default_action_role")]
        role: InspectorActionRole,
        #[serde(default, skip_serializing_if = "is_false")]
        disabled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload: Option<Value>,
    },
    Toggle {
        title: String,
        value: bool,
        action: String,
        #[serde(default, skip_serializing_if = "is_false")]
        disabled: bool,
    },
    Progress {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total: Option<f64>,
    },
    Separator,
    Empty {
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
    },
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn is_default_text_style(v: &InspectorTextStyle) -> bool {
    *v == InspectorTextStyle::Body
}

fn is_default_text_tone(v: &InspectorTextTone) -> bool {
    *v == InspectorTextTone::Default
}

fn is_default_action_role(v: &InspectorActionRole) -> bool {
    *v == InspectorActionRole::Default
}

impl InspectorNode {
    /// Validate node count, nesting depth, and text length bounds.
    pub fn validate(&self) -> Result<(), String> {
        let mut count = 0usize;
        self.validate_inner(1, &mut count)
    }

    fn validate_inner(&self, depth: usize, count: &mut usize) -> Result<(), String> {
        if depth > INSPECTOR_MAX_DEPTH {
            return Err(format!(
                "inspector node nesting exceeds maximum depth of {INSPECTOR_MAX_DEPTH}"
            ));
        }
        *count += 1;
        if *count > INSPECTOR_MAX_NODES {
            return Err(format!(
                "inspector node tree exceeds maximum of {INSPECTOR_MAX_NODES} nodes"
            ));
        }

        match self {
            InspectorNode::Section {
                title, children, ..
            } => {
                if let Some(t) = title {
                    check_text_len("section.title", t)?;
                }
                for child in children {
                    child.validate_inner(depth + 1, count)?;
                }
            }
            InspectorNode::Text { text, .. } => {
                check_text_len("text.text", text)?;
            }
            InspectorNode::Markdown { markdown } => {
                check_text_len("markdown.markdown", markdown)?;
            }
            InspectorNode::Fields { items } => {
                if items.len() > INSPECTOR_MAX_NODES {
                    return Err(format!(
                        "fields.items exceeds maximum of {INSPECTOR_MAX_NODES} items"
                    ));
                }
                for item in items {
                    check_text_len("fields.label", &item.label)?;
                    check_text_len("fields.value", &item.value)?;
                }
            }
            InspectorNode::List { items } => {
                if items.len() > INSPECTOR_MAX_NODES {
                    return Err(format!(
                        "list.items exceeds maximum of {INSPECTOR_MAX_NODES} items"
                    ));
                }
                for item in items {
                    if item.id.is_empty() {
                        return Err("list item `id` must not be empty".to_owned());
                    }
                    check_text_len("list.title", &item.title)?;
                    if let Some(sub) = &item.subtitle {
                        check_text_len("list.subtitle", sub)?;
                    }
                    if let Some(badge) = &item.badge {
                        check_text_len("list.badge", badge)?;
                    }
                    for act in &item.actions {
                        if act.id.is_empty() {
                            return Err("list row action `id` must not be empty".to_owned());
                        }
                        check_text_len("list.actions.title", &act.title)?;
                    }
                }
            }
            InspectorNode::Button { title, action, .. } => {
                if action.is_empty() {
                    return Err("button `action` must not be empty".to_owned());
                }
                check_text_len("button.title", title)?;
            }
            InspectorNode::Toggle { title, action, .. } => {
                if action.is_empty() {
                    return Err("toggle `action` must not be empty".to_owned());
                }
                check_text_len("toggle.title", title)?;
            }
            InspectorNode::Progress {
                label,
                value,
                total,
            } => {
                if let Some(l) = label {
                    check_text_len("progress.label", l)?;
                }
                if let Some(v) = value {
                    if !v.is_finite() || *v < 0.0 {
                        return Err(
                            "progress `value` must be a non-negative finite number".to_owned()
                        );
                    }
                }
                if let Some(t) = total {
                    if !t.is_finite() || *t <= 0.0 {
                        return Err("progress `total` must be a positive finite number".to_owned());
                    }
                }
            }
            InspectorNode::Separator => {}
            InspectorNode::Empty { title, message, .. } => {
                check_text_len("empty.title", title)?;
                if let Some(msg) = message {
                    check_text_len("empty.message", msg)?;
                }
            }
        }
        Ok(())
    }
}

fn check_text_len(field: &str, text: &str) -> Result<(), String> {
    if text.len() > INSPECTOR_MAX_TEXT_BYTES {
        return Err(format!(
            "{field} exceeds maximum length of {INSPECTOR_MAX_TEXT_BYTES} bytes ({} bytes)",
            text.len()
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SlotInspectorRegisterParams {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotInspectorUnregisterParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SlotInspectorUpdateParams {
    pub pane_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub content: InspectorNode,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SlotInspectorVisibilityParams {
    pub pane_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub visible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctx: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SlotInspectorActionParams {
    pub pane_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctx: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotTabDecorateParams {
    pub tab_id: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tooltip: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SlotTabClearParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TabMenuItem {
    pub id: String,
    pub title: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SlotTabMenuParams {
    #[serde(default)]
    pub items: Vec<TabMenuItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotStatusSetParams {
    pub pane_id: String,
    pub state: AgentActivityState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotStatusClearParams {
    pub pane_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickInputInsertParams {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub replace: bool,
}

// MARK: - Control Plane v2 Phase 4 Floating Layer, BlockTree & Session DTOs

fn default_true() -> bool {
    true
}

fn is_true(v: &bool) -> bool {
    *v
}

/// Normalized `[x, y, w, h]` bounding rectangle relative to the tab's center area.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct LayerBounds(pub [f64; 4]);

impl LayerBounds {
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self([x, y, w, h])
    }

    pub const fn x(&self) -> f64 {
        self.0[0]
    }

    pub const fn y(&self) -> f64 {
        self.0[1]
    }

    pub const fn w(&self) -> f64 {
        self.0[2]
    }

    pub const fn h(&self) -> f64 {
        self.0[3]
    }

    /// Validate that `bounds` represents a non-empty rectangle contained in `[0.0, 1.0]^2`.
    pub fn validate(&self) -> Result<(), String> {
        let [x, y, w, h] = self.0;
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
            return Err("layer bounds values must be finite numbers".to_owned());
        }
        if x < 0.0 || y < 0.0 {
            return Err(format!("layer bounds x ({x}) and y ({y}) must be >= 0.0"));
        }
        if w <= 0.0 || h <= 0.0 {
            return Err(format!("layer bounds w ({w}) and h ({h}) must be > 0.0"));
        }
        if x + w > 1.0 {
            return Err(format!("layer bounds x + w ({}) must be <= 1.0", x + w));
        }
        if y + h > 1.0 {
            return Err(format!("layer bounds y + h ({}) must be <= 1.0", y + h));
        }
        Ok(())
    }
}

/// Supported Block leaf flavors in a `BlockTreeNode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BlockFlavor {
    #[serde(rename = "omg.terminal")]
    Terminal,
    #[serde(rename = "omg.editor")]
    Editor,
    #[serde(rename = "omg.viewer")]
    Viewer,
    #[serde(rename = "omg.widget")]
    Widget,
}

impl BlockFlavor {
    pub const fn as_str(&self) -> &'static str {
        match self {
            BlockFlavor::Terminal => "omg.terminal",
            BlockFlavor::Editor => "omg.editor",
            BlockFlavor::Viewer => "omg.viewer",
            BlockFlavor::Widget => "omg.widget",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "omg.terminal" => Some(BlockFlavor::Terminal),
            "omg.editor" => Some(BlockFlavor::Editor),
            "omg.viewer" => Some(BlockFlavor::Viewer),
            "omg.widget" => Some(BlockFlavor::Widget),
            _ => None,
        }
    }
}

/// Fork-owned layout tree for floating layers (and Phase 5 block layouts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BlockTreeNode {
    Block {
        flavor: BlockFlavor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        options: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    Horizontal {
        ratio: f64,
        first: Box<BlockTreeNode>,
        second: Box<BlockTreeNode>,
    },
    Vertical {
        ratio: f64,
        first: Box<BlockTreeNode>,
        second: Box<BlockTreeNode>,
    },
}

fn is_terminal_options_omgd(options: Option<&Value>) -> bool {
    let Some(Value::Object(map)) = options else {
        return false;
    };
    if let Some(Value::String(session)) = map.get("session") {
        if matches!(session.as_str(), "persistent" | "omgd" | "attach") {
            return true;
        }
    }
    if let Some(Value::String(session_id)) = map.get("session_id") {
        if !session_id.trim().is_empty() {
            return true;
        }
    }
    false
}

impl BlockTreeNode {
    /// Count the number of leaf `Block` nodes in this layout tree.
    pub fn block_count(&self) -> usize {
        match self {
            BlockTreeNode::Block { .. } => 1,
            BlockTreeNode::Horizontal { first, second, .. }
            | BlockTreeNode::Vertical { first, second, .. } => {
                first.block_count() + second.block_count()
            }
        }
    }

    /// Returns true if any leaf in the tree has flavor `omg.terminal`.
    pub fn has_terminal_block(&self) -> bool {
        match self {
            BlockTreeNode::Block { flavor, .. } => *flavor == BlockFlavor::Terminal,
            BlockTreeNode::Horizontal { first, second, .. }
            | BlockTreeNode::Vertical { first, second, .. } => {
                first.has_terminal_block() || second.has_terminal_block()
            }
        }
    }

    /// Returns true if any leaf is an `omg.terminal` block NOT backed by an `omgd` session.
    pub fn has_non_omgd_terminal_block(&self) -> bool {
        match self {
            BlockTreeNode::Block {
                flavor, options, ..
            } => *flavor == BlockFlavor::Terminal && !is_terminal_options_omgd(options.as_ref()),
            BlockTreeNode::Horizontal { first, second, .. }
            | BlockTreeNode::Vertical { first, second, .. } => {
                first.has_non_omgd_terminal_block() || second.has_non_omgd_terminal_block()
            }
        }
    }

    /// Validate split ratios, leaf block limit (`<= LAYER_MAX_BLOCKS`), and flavor-specific options.
    pub fn validate(&self) -> Result<(), String> {
        let mut count = 0usize;
        self.validate_inner(&mut count)
    }

    fn validate_inner(&self, count: &mut usize) -> Result<(), String> {
        match self {
            BlockTreeNode::Block {
                flavor,
                options,
                label,
            } => {
                *count += 1;
                if *count > LAYER_MAX_BLOCKS {
                    return Err(format!(
                        "layer layout exceeds maximum of {LAYER_MAX_BLOCKS} blocks"
                    ));
                }
                if let Some(lbl) = label {
                    check_text_len("block.label", lbl)?;
                }
                if let Some(opts) = options {
                    let Some(map) = opts.as_object() else {
                        return Err("block `options` must be a JSON object".to_owned());
                    };
                    match flavor {
                        BlockFlavor::Terminal => {
                            if let Some(session_val) = map.get("session") {
                                let Some(s) = session_val.as_str() else {
                                    return Err(
                                        "terminal option `session` must be a string".to_owned()
                                    );
                                };
                                if !matches!(s, "local" | "persistent" | "omgd" | "attach") {
                                    return Err(format!(
                                        "terminal option `session` must be one of local|persistent|omgd|attach, got `{s}`"
                                    ));
                                }
                                if s == "attach" {
                                    let valid_id = map
                                        .get("session_id")
                                        .and_then(Value::as_str)
                                        .is_some_and(|id| !id.trim().is_empty());
                                    if !valid_id {
                                        return Err(
                                            "terminal option `session = \"attach\"` requires non-empty `session_id`"
                                                .to_owned(),
                                        );
                                    }
                                }
                            }
                            if let Some(sid_val) = map.get("session_id") {
                                let Some(sid) = sid_val.as_str() else {
                                    return Err(
                                        "terminal option `session_id` must be a string".to_owned()
                                    );
                                };
                                if sid.trim().is_empty() {
                                    return Err(
                                        "terminal option `session_id` must not be empty".to_owned()
                                    );
                                }
                            }
                        }
                        BlockFlavor::Widget => {
                            if let Some(content_val) = map.get("content") {
                                let node: InspectorNode =
                                    serde_json::from_value(content_val.clone()).map_err(|e| {
                                        format!("invalid widget `content` node: {e}")
                                    })?;
                                node.validate()?;
                            }
                        }
                        BlockFlavor::Editor | BlockFlavor::Viewer => {}
                    }
                }
                Ok(())
            }
            BlockTreeNode::Horizontal {
                ratio,
                first,
                second,
            }
            | BlockTreeNode::Vertical {
                ratio,
                first,
                second,
            } => {
                if !ratio.is_finite() || *ratio <= 0.0 || *ratio >= 1.0 {
                    return Err(format!(
                        "layout split `ratio` ({ratio}) must be a finite number strictly between 0.0 and 1.0"
                    ));
                }
                first.validate_inner(count)?;
                second.validate_inner(count)?;
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayerEscapePolicy {
    #[default]
    Default,
    Close,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayerOutsideClickPolicy {
    #[default]
    Default,
    Close,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayerCloseBehavior {
    #[default]
    Terminate,
    Detach,
}

fn is_default_escape_policy(v: &LayerEscapePolicy) -> bool {
    *v == LayerEscapePolicy::Default
}

fn is_default_outside_click_policy(v: &LayerOutsideClickPolicy) -> bool {
    *v == LayerOutsideClickPolicy::Default
}

fn is_default_close_behavior(v: &LayerCloseBehavior) -> bool {
    *v == LayerCloseBehavior::Terminate
}

/// Options controlling floating layer behavior, close semantics, persistence, and idempotency.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerOptions {
    #[serde(default, skip_serializing_if = "is_false")]
    pub modal: bool,
    #[serde(default, skip_serializing_if = "is_default_escape_policy")]
    pub escape: LayerEscapePolicy,
    #[serde(default, skip_serializing_if = "is_default_outside_click_policy")]
    pub outside_click: LayerOutsideClickPolicy,
    #[serde(default, skip_serializing_if = "is_default_close_behavior")]
    pub on_close: LayerCloseBehavior,
    #[serde(default, skip_serializing_if = "is_false")]
    pub persist: bool,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub focus: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

impl Default for LayerOptions {
    fn default() -> Self {
        Self {
            modal: false,
            escape: LayerEscapePolicy::Default,
            outside_click: LayerOutsideClickPolicy::Default,
            on_close: LayerCloseBehavior::Terminate,
            persist: false,
            focus: true,
            key: None,
            idempotency_key: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LayerOpenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub bounds: LayerBounds,
    pub layout: BlockTreeNode,
    #[serde(flatten)]
    pub options: LayerOptions,
}

impl LayerOpenParams {
    pub fn validate(&self) -> Result<(), String> {
        self.bounds.validate()?;
        self.layout.validate()?;
        if self.options.persist && self.layout.has_non_omgd_terminal_block() {
            return Err(
                "layer with `persist = true` cannot contain non-omgd local exec terminal blocks"
                    .to_owned(),
            );
        }
        if self.options.on_close == LayerCloseBehavior::Detach
            && self.layout.has_non_omgd_terminal_block()
        {
            return Err(
                "layer with `on_close = \"detach\"` cannot contain non-omgd local exec terminal blocks"
                    .to_owned(),
            );
        }
        if let Some(ref k) = self.options.key {
            if k.trim().is_empty() {
                return Err("layer `key` must not be empty".to_owned());
            }
        }
        if let Some(ref k) = self.options.idempotency_key {
            if k.trim().is_empty() {
                return Err("layer `idempotency_key` must not be empty".to_owned());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LayerCloseParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_close: Option<LayerCloseBehavior>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct LayerUpdateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<LayerBounds>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<BlockTreeNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escape: Option<LayerEscapePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outside_click: Option<LayerOutsideClickPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_close: Option<LayerCloseBehavior>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persist: Option<bool>,
}

impl LayerUpdateParams {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(bounds) = &self.bounds {
            bounds.validate()?;
        }
        if let Some(layout) = &self.layout {
            layout.validate()?;
            if self.persist == Some(true) && layout.has_non_omgd_terminal_block() {
                return Err(
                    "layer with `persist = true` cannot contain non-omgd local exec terminal blocks"
                        .to_owned(),
                );
            }
            if self.on_close == Some(LayerCloseBehavior::Detach)
                && layout.has_non_omgd_terminal_block()
            {
                return Err(
                    "layer with `on_close = \"detach\"` cannot contain non-omgd local exec terminal blocks"
                        .to_owned(),
                );
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LayerTargetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LayerFocusParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LayerListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerBlockInfo {
    pub id: String,
    pub flavor: BlockFlavor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LayerInfo {
    pub id: String,
    pub tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    pub bounds: LayerBounds,
    pub z_index: usize,
    pub is_focused: bool,
    pub modal: bool,
    pub escape: LayerEscapePolicy,
    pub outside_click: LayerOutsideClickPolicy,
    pub on_close: LayerCloseBehavior,
    pub persist: bool,
    #[serde(default)]
    pub blocks: Vec<LayerBlockInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LayerListResult {
    pub layers: Vec<LayerInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerCloseResult {
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SessionListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_detached: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub state: String,
    pub attached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionListResult {
    pub sessions: Vec<SessionInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionAttachParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<LayerBounds>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub focus: bool,
}

impl SessionAttachParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.session_id.trim().is_empty() {
            return Err("session.attach requires a non-empty `session_id`".to_owned());
        }
        if let Some(ref target) = self.target {
            if !matches!(target.as_str(), "tab" | "split" | "layer") {
                return Err(format!(
                    "session.attach `target` must be one of tab|split|layer, got `{target}`"
                ));
            }
        }
        if let Some(ref dir) = self.direction {
            if !matches!(dir.as_str(), "left" | "right" | "up" | "down") {
                return Err(format!(
                    "session.attach `direction` must be one of left|right|up|down, got `{dir}`"
                ));
            }
        }
        if let Some(bounds) = &self.bounds {
            bounds.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTerminateParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub force: bool,
}

impl SessionTerminateParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.session_id.trim().is_empty() {
            return Err("session.terminate requires a non-empty `session_id`".to_owned());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTerminateResult {
    pub terminated: bool,
    pub session_id: String,
}

// MARK: - Control Plane v2 Phase 5 Unified Block & Remaining Section 5.3 Topology DTOs

fn validate_split_direction(dir: &str, context: &str) -> Result<(), String> {
    if matches!(dir, "left" | "right" | "up" | "down") {
        Ok(())
    } else {
        Err(format!(
            "{context} `direction` must be one of left|right|up|down, got `{dir}`"
        ))
    }
}

/// Container hosting a unified Block: either a Base split tree leaf/deck or a floating Layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BlockContainer {
    Base {
        tab_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pane_id: Option<String>,
    },
    Layer {
        tab_id: String,
        layer_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layer_key: Option<String>,
    },
}

/// Flavor-specific metadata describing the content backing a unified Block.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct BlockContentInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}

/// Unified Block descriptor returned by `block.list`, `block.describe`, `block.move`, `block.dock`,
/// and inside `BlockFloatResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockDescriptor {
    pub id: String,
    pub flavor: BlockFlavor,
    pub container: BlockContainer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub is_focused: bool,
    #[serde(default)]
    pub content: BlockContentInfo,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct BlockListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flavor: Option<BlockFlavor>,
}

impl BlockListParams {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(ref kind) = self.container_kind {
            if !matches!(kind.as_str(), "base" | "layer") {
                return Err(format!(
                    "block.list `container_kind` must be one of base|layer, got `{kind}`"
                ));
            }
        }
        if let Some(ref tab_id) = self.tab_id {
            if tab_id.trim().is_empty() {
                return Err("block.list `tab_id` must not be empty".to_owned());
            }
        }
        if let Some(ref layer_id) = self.layer_id {
            if layer_id.trim().is_empty() {
                return Err("block.list `layer_id` must not be empty".to_owned());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockListResult {
    pub blocks: Vec<BlockDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockDescribeParams {
    pub block_id: String,
}

impl BlockDescribeParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.block_id.trim().is_empty() {
            return Err("block.describe requires a non-empty `block_id`".to_owned());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockCallParams {
    pub block_id: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl BlockCallParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.block_id.trim().is_empty() {
            return Err("block.call requires a non-empty `block_id`".to_owned());
        }
        if self.method.trim().is_empty() {
            return Err("block.call requires a non-empty `method`".to_owned());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockCallResult {
    pub block_id: String,
    pub method: String,
    pub result: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockMoveParams {
    pub block_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_layer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub focus: bool,
}

impl BlockMoveParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.block_id.trim().is_empty() {
            return Err("block.move requires a non-empty `block_id`".to_owned());
        }
        if self.target_pane_id.is_some() && self.target_layer_id.is_some() {
            return Err(
                "block.move cannot specify both `target_pane_id` and `target_layer_id`".to_owned(),
            );
        }
        if self.target_tab_id.is_none()
            && self.target_pane_id.is_none()
            && self.target_layer_id.is_none()
            && self.direction.is_none()
        {
            return Err(
                "block.move requires at least one of `target_tab_id`, `target_pane_id`, `target_layer_id`, or `direction`"
                    .to_owned(),
            );
        }
        if let Some(ref tid) = self.target_tab_id {
            if tid.trim().is_empty() {
                return Err("block.move `target_tab_id` must not be empty".to_owned());
            }
        }
        if let Some(ref pid) = self.target_pane_id {
            if pid.trim().is_empty() {
                return Err("block.move `target_pane_id` must not be empty".to_owned());
            }
        }
        if let Some(ref lid) = self.target_layer_id {
            if lid.trim().is_empty() {
                return Err("block.move `target_layer_id` must not be empty".to_owned());
            }
        }
        if let Some(ref dir) = self.direction {
            validate_split_direction(dir, "block.move")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockFloatParams {
    pub block_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<LayerBounds>,
    #[serde(flatten)]
    pub options: LayerOptions,
}

impl BlockFloatParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.block_id.trim().is_empty() {
            return Err("block.float requires a non-empty `block_id`".to_owned());
        }
        if let Some(ref bounds) = self.bounds {
            bounds.validate()?;
        }
        if let Some(ref k) = self.options.key {
            if k.trim().is_empty() {
                return Err("block.float `key` must not be empty".to_owned());
            }
        }
        if let Some(ref k) = self.options.idempotency_key {
            if k.trim().is_empty() {
                return Err("block.float `idempotency_key` must not be empty".to_owned());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockFloatResult {
    pub block: BlockDescriptor,
    pub layer: LayerInfo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockDockParams {
    pub block_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub focus: bool,
}

impl BlockDockParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.block_id.trim().is_empty() {
            return Err("block.dock requires a non-empty `block_id`".to_owned());
        }
        if let Some(ref tid) = self.tab_id {
            if tid.trim().is_empty() {
                return Err("block.dock `tab_id` must not be empty".to_owned());
            }
        }
        if let Some(ref pid) = self.target_pane_id {
            if pid.trim().is_empty() {
                return Err("block.dock `target_pane_id` must not be empty".to_owned());
            }
        }
        if let Some(ref dir) = self.direction {
            validate_split_direction(dir, "block.dock")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TabMoveParams {
    pub tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

impl TabMoveParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.tab_id.trim().is_empty() {
            return Err("tab.move requires a non-empty `tab_id`".to_owned());
        }
        if self.window_id.is_none() && self.workspace_id.is_none() && self.index.is_none() {
            return Err(
                "tab.move requires at least one of `window_id`, `workspace_id`, or `index`"
                    .to_owned(),
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaneMoveParams {
    pub pane_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub focus: bool,
}

impl PaneMoveParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.pane_id.trim().is_empty() {
            return Err("pane.move requires a non-empty `pane_id`".to_owned());
        }
        if self.target_tab_id.is_none() && self.target_pane_id.is_none() && self.direction.is_none()
        {
            return Err(
                "pane.move requires at least one of `target_tab_id`, `target_pane_id`, or `direction`"
                    .to_owned(),
            );
        }
        if let Some(ref dir) = self.direction {
            validate_split_direction(dir, "pane.move")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaneSwapParams {
    pub pane_id: String,
    pub target_pane_id: String,
}

impl PaneSwapParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.pane_id.trim().is_empty() {
            return Err("pane.swap requires a non-empty `pane_id`".to_owned());
        }
        if self.target_pane_id.trim().is_empty() {
            return Err("pane.swap requires a non-empty `target_pane_id`".to_owned());
        }
        if self.pane_id == self.target_pane_id {
            return Err("pane.swap requires distinct `pane_id` and `target_pane_id`".to_owned());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaneResizeParams {
    pub pane_id: String,
    pub direction: String,
    pub amount: u32,
}

impl PaneResizeParams {
    pub fn validate(&self) -> Result<(), String> {
        if self.pane_id.trim().is_empty() {
            return Err("pane.resize requires a non-empty `pane_id`".to_owned());
        }
        validate_split_direction(&self.direction, "pane.resize")?;
        if self.amount == 0 {
            return Err("pane.resize `amount` must be greater than 0".to_owned());
        }
        Ok(())
    }
}
