//! Machine-readable Control Plane v2 schema definitions loaded from
//! `control-protocol/schema/*.json`.

use serde::{Deserialize, Serialize};

pub const PROTOCOL_SCHEMA_JSON: &str = include_str!("../schema/protocol.json");
pub const METHODS_SCHEMA_JSON: &str = include_str!("../schema/methods.json");
pub const EVENTS_SCHEMA_JSON: &str = include_str!("../schema/events.json");
pub const CAPABILITIES_SCHEMA_JSON: &str = include_str!("../schema/capabilities.json");
pub const ERRORS_SCHEMA_JSON: &str = include_str!("../schema/errors.json");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolLimitsSchema {
    pub max_frame_bytes: usize,
    pub max_read_bytes: usize,
    pub max_pending_events: usize,
    pub send_queue_max_bytes: usize,
    pub send_queue_hard_limit_bytes: usize,
    pub default_ui_timeout_ms: u64,
    pub max_ui_timeout_ms: u64,
    pub ui_queue_limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolSchema {
    pub schema_version: u32,
    pub jsonrpc_version: String,
    pub protocol_version: u32,
    pub min_protocol_version: u32,
    pub max_protocol_version: u32,
    pub socket_filename: String,
    pub framing: String,
    pub limits: ProtocolLimitsSchema,
    pub features: Vec<String>,
    pub principal_kinds: Vec<String>,
    pub agent_activity_states: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MethodSchema {
    pub name: String,
    pub family: String,
    pub since_protocol: u32,
    pub direction: String,
    pub kind: String,
    pub capability: Option<String>,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MethodsDocument {
    pub schema_version: u32,
    pub methods: Vec<MethodSchema>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventTopicSchema {
    pub topic: String,
    pub prefix: String,
    pub coalesceable: bool,
    #[serde(default)]
    pub coalesce_key: Option<String>,
    pub description: String,
    pub data_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventsDocument {
    pub schema_version: u32,
    pub topics: Vec<EventTopicSchema>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitySchema {
    pub name: String,
    pub risk: String,
    pub default_policy: String,
    pub requires_explicit_confirmation: bool,
    pub description: String,
    pub legacy_mappings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitiesDocument {
    pub schema_version: u32,
    pub capabilities: Vec<CapabilitySchema>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorCodeSchema {
    pub code: i64,
    pub name: String,
    pub since_protocol: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorsDocument {
    pub schema_version: u32,
    pub errors: Vec<ErrorCodeSchema>,
}

pub fn load_protocol_schema() -> ProtocolSchema {
    serde_json::from_str(PROTOCOL_SCHEMA_JSON).expect("valid protocol.json")
}

pub fn load_methods_schema() -> MethodsDocument {
    serde_json::from_str(METHODS_SCHEMA_JSON).expect("valid methods.json")
}

pub fn load_events_schema() -> EventsDocument {
    serde_json::from_str(EVENTS_SCHEMA_JSON).expect("valid events.json")
}

pub fn load_capabilities_schema() -> CapabilitiesDocument {
    serde_json::from_str(CAPABILITIES_SCHEMA_JSON).expect("valid capabilities.json")
}

pub fn load_errors_schema() -> ErrorsDocument {
    serde_json::from_str(ERRORS_SCHEMA_JSON).expect("valid errors.json")
}
