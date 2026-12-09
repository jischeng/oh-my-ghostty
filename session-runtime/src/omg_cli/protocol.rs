//! JSON-RPC 2.0 wire protocol types shared between `omg` CLI and the OMG macOS app,
//! re-exported from the platform-independent `control-protocol` crate.

pub use control_protocol::{
    capability, error_code, method, topic, DoctorResult, Pane, ReadResult, RpcError, RpcFrame,
    RpcId, RpcNotification, RpcRequest, RpcResponse, Tab, WaitResult, Window, Workspace,
    ALL_TOPICS, JSONRPC_VERSION, MAX_FRAME_BYTES, MAX_READ_BYTES, PROTOCOL_VERSION_V1,
    PROTOCOL_VERSION_V2,
};
