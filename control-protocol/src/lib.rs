//! Platform-independent Control Plane v1/v2 wire protocol types, constants,
//! schema metadata, and bidirectional NDJSON codec shared by `omg` CLI and `omg-lua`.

pub mod codec;
pub mod constants;
pub mod keys;
pub mod schema;
pub mod types;

pub use codec::{decode_frame, encode_frame, encode_line, CodecError, LineFramer};
pub use constants::{
    capability, error_code, method, topic, ALL_CAPABILITIES, ALL_ERROR_CODES, ALL_METHODS,
    ALL_TOPICS, COALESCEABLE_TOPICS, INSPECTOR_MAX_DEPTH, INSPECTOR_MAX_NODES,
    INSPECTOR_MAX_TEXT_BYTES, JSONRPC_VERSION, LAYER_MAX_BLOCKS, LAYER_MAX_PER_TAB,
    MAX_FRAME_BYTES, MAX_PENDING_EVENTS, MAX_READ_BYTES, PROTOCOL_VERSION_V1, PROTOCOL_VERSION_V2,
    SEND_QUEUE_HARD_LIMIT_BYTES, SEND_QUEUE_MAX_BYTES, V1_METHODS, V2_METHODS,
};
pub use keys::{
    is_valid_mode_name, KeyBindingKind, KeyBindingSpec, KeyChord, KeyCode, KeyModifier,
    KeyParseError, KeyWhen,
};
pub use types::{
    AgentActivityState, ApiDescribeParams, ApiListParams, BlockCallParams, BlockCallResult,
    BlockContainer, BlockContentInfo, BlockDescribeParams, BlockDescriptor, BlockDockParams,
    BlockFlavor, BlockFloatParams, BlockFloatResult, BlockListParams, BlockListResult,
    BlockMoveParams, BlockTreeNode, CancelParams, ClientByeParams, ClientHelloParams, ClientInfo,
    ClientReadyParams, ClientWelcomeResult, DoctorResult, EventNotificationParams,
    EventsOverflowParams, EventsSnapshotParams, EventsSubscribeParams, EventsSubscribeResult,
    EventsUnsubscribeParams, HostInfo, InspectorActionRole, InspectorFieldItem, InspectorListItem,
    InspectorNode, InspectorRowAction, InspectorTextStyle, InspectorTextTone, KeyBindingEntry,
    KeyModeEntry, KeyUnbindEntry, KeybindingInvokeParams, KeymapApplyParams, LayerBlockInfo,
    LayerBounds, LayerCloseBehavior, LayerCloseParams, LayerCloseResult, LayerEscapePolicy,
    LayerFocusParams, LayerInfo, LayerListParams, LayerListResult, LayerOpenParams, LayerOptions,
    LayerOutsideClickPolicy, LayerTargetParams, LayerUpdateParams, ModeEnterParams, ModeExitParams,
    Pane, PaneMoveParams, PaneResizeParams, PaneSwapParams, Principal, ProtocolLimits,
    ProtocolRange, QuickInputInsertParams, ReadResult, RpcError, RpcFrame, RpcId, RpcNotification,
    RpcRequest, RpcResponse, SessionAttachParams, SessionInfo, SessionListParams,
    SessionListResult, SessionTerminateParams, SessionTerminateResult, SlotInspectorActionParams,
    SlotInspectorRegisterParams, SlotInspectorUnregisterParams, SlotInspectorUpdateParams,
    SlotInspectorVisibilityParams, SlotStatusClearParams, SlotStatusSetParams, SlotTabClearParams,
    SlotTabDecorateParams, SlotTabMenuParams, Tab, TabMenuItem, TabMoveParams, WaitResult, Window,
    Workspace,
};
