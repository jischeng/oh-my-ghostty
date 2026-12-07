//! JSON-RPC 2.0 v1 wire protocol types shared between `omg` CLI and the OMG macOS app.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const JSONRPC_VERSION: &str = "2.0";
pub const MAX_FRAME_BYTES: usize = 1 << 20; // 1 MiB
pub const MAX_READ_BYTES: usize = 786_432; // 768 KiB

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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RpcId {
    Number(i64),
    String(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcRequest {
    pub jsonrpc: String,
    pub id: RpcId,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl RpcRequest {
    pub fn new(id: i64, method: impl Into<String>, params: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id: RpcId::Number(id),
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcResponse {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<RpcId>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub is_active: bool,
    pub window_count: usize,
    pub tab_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadResult {
    pub pane_id: String,
    pub scope: String,
    pub text: String,
    pub truncated: bool,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
