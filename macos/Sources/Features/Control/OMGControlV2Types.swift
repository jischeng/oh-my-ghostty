import Foundation

// MARK: - Capabilities & Principal

/// Control plane v2 capability identifiers (docs/omg-extensibility-design.md Section 13.2).
enum OMGControlCapability: String, Codable, CaseIterable, Hashable, Sendable {
    case events
    case actions
    case keymap
    case uiPrompt = "ui.prompt"
    case slots
    case layer
    case topologyWrite = "topology.write"
    case paneRead = "pane.read"
    case paneWrite = "pane.write"
    case processExec = "process.exec"

    var risk: String {
        switch self {
        case .events, .actions, .keymap, .uiPrompt, .slots:
            return "low"
        case .layer, .topologyWrite:
            return "medium"
        case .paneRead, .paneWrite:
            return "high"
        case .processExec:
            return "full_trust"
        }
    }

    var summary: String {
        switch self {
        case .events: "Subscribe to non-sensitive control-plane events"
        case .actions: "Register and invoke custom actions"
        case .keymap: "Manage user key bindings and modes"
        case .uiPrompt: "Present ui.pick, ui.input, and ui.notify"
        case .slots: "Provide Inspector panes, Tab decorations/menus, and status"
        case .layer: "Manage floating layers"
        case .topologyWrite: "Create, close, focus, or mutate workspaces, windows, tabs, and panes"
        case .paneRead: "Read terminal screen text"
        case .paneWrite: "Send input to a terminal PTY"
        case .processExec: "Execute host processes (equivalent to full trust)"
        }
    }
}

/// Authenticated identity of a control-plane connection, always decided by the host.
enum OMGControlPrincipal: Codable, Equatable, Hashable, Sendable {
    case user
    case plugin(id: String)

    enum CodingKeys: String, CodingKey {
        case kind
        case id
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "user":
            self = .user
        case "plugin":
            let id = try container.decode(String.self, forKey: .id)
            self = .plugin(id: id)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown principal kind `\(kind)`"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .user:
            try container.encode("user", forKey: .kind)
        case .plugin(let id):
            try container.encode("plugin", forKey: .kind)
            try container.encode(id, forKey: .id)
        }
    }

    var descriptionString: String {
        switch self {
        case .user: "user"
        case .plugin(let id): "plugin:\(id)"
        }
    }
}

/// Result returned by a host token + peer-PID verifier during `client.hello`.
struct OMGControlTokenAuthResult: Equatable, Sendable {
    var principal: OMGControlPrincipal
    var allowedCapabilities: Set<OMGControlCapability>
}

// MARK: - Event Topic Catalog (Section 5.5)

/// Complete registered event topic catalog for Control Plane v2.
enum OMGControlEventTopic: String, Codable, CaseIterable, Hashable, Sendable {
    // Pane lifecycle & state
    case paneOpened = "pane.opened"
    case paneClosed = "pane.closed"
    case paneFocused = "pane.focused"
    case paneTitleChanged = "pane.title_changed"
    case paneCwdChanged = "pane.cwd_changed"
    case paneBell = "pane.bell"
    case paneCommandFinished = "pane.command_finished"
    case paneChildExited = "pane.child_exited"
    case paneProgressChanged = "pane.progress_changed"
    case paneProcessChanged = "pane.process_changed"
    case paneInputBlockedChanged = "pane.input_blocked_changed"

    // Agent activity (5 states: idle|working|done|needsAttention|error)
    case agentActivityChanged = "agent.activity_changed"

    // Tab lifecycle & state
    case tabCreated = "tab.created"
    case tabClosed = "tab.closed"
    case tabSelected = "tab.selected"
    case tabTitleChanged = "tab.title_changed"
    case tabMoved = "tab.moved"
    case tabActivityChanged = "tab.activity_changed"

    // Workspace lifecycle & state
    case workspaceCreated = "workspace.created"
    case workspaceRenamed = "workspace.renamed"
    case workspaceDeleted = "workspace.deleted"
    case workspaceSwitched = "workspace.switched"

    // Window lifecycle & state
    case windowCreated = "window.created"
    case windowClosed = "window.closed"
    case windowFocused = "window.focused"

    // Layer (registered for Phase 4)
    case layerOpened = "layer.opened"
    case layerClosed = "layer.closed"
    case layerFocused = "layer.focused"
    case layerBoundsChanged = "layer.bounds_changed"

    // Block (registered for Phase 5)
    case blockCreated = "block.created"
    case blockClosed = "block.closed"
    case blockMoved = "block.moved"

    // Config (registered for Phase 1 supervisor)
    case configReloaded = "config.reloaded"
    case configFailed = "config.failed"

    // Keymap (registered for Phase 2 dispatcher)
    case keymapChanged = "keymap.changed"
    case keymapModeChanged = "keymap.mode_changed"

    /// Coalesceable topics keep only the latest value per `(topic, object_id)`
    /// while queued for a slow consumer (Section 5.6).
    var isCoalesceable: Bool {
        switch self {
        case .paneTitleChanged, .tabTitleChanged, .paneCwdChanged, .layerBoundsChanged, .paneProgressChanged:
            return true
        default:
            return false
        }
    }

    var family: String {
        String(rawValue.split(separator: ".").first ?? "")
    }

    var summary: String {
        switch self {
        case .paneOpened: "A terminal pane was opened"
        case .paneClosed: "A terminal pane was closed"
        case .paneFocused: "A terminal pane gained focus"
        case .paneTitleChanged: "A terminal pane title changed"
        case .paneCwdChanged: "A terminal pane working directory changed"
        case .paneBell: "A terminal pane rang the bell"
        case .paneCommandFinished: "A shell command finished (exit_code, duration_ms; no command text)"
        case .paneChildExited: "A terminal pane child process exited"
        case .paneProgressChanged: "A terminal pane OSC 9;4 progress state changed"
        case .paneProcessChanged: "A terminal pane foreground process changed"
        case .paneInputBlockedChanged: "A terminal pane secure/readonly input-blocked state changed"
        case .agentActivityChanged: "Agent activity changed (idle|working|done|needsAttention|error)"
        case .tabCreated: "A tab was created"
        case .tabClosed: "A tab was closed"
        case .tabSelected: "A tab became selected"
        case .tabTitleChanged: "A tab title changed"
        case .tabMoved: "A tab moved within or across groups"
        case .tabActivityChanged: "A tab aggregate activity state changed"
        case .workspaceCreated: "A workspace was created"
        case .workspaceRenamed: "A workspace was renamed"
        case .workspaceDeleted: "A workspace was deleted"
        case .workspaceSwitched: "The active workspace switched"
        case .windowCreated: "A window was created"
        case .windowClosed: "A window was closed"
        case .windowFocused: "A window gained focus"
        case .layerOpened: "A floating layer was opened"
        case .layerClosed: "A floating layer was closed"
        case .layerFocused: "A floating layer gained focus"
        case .layerBoundsChanged: "A floating layer bounds changed"
        case .blockCreated: "A block was created"
        case .blockClosed: "A block was closed"
        case .blockMoved: "A block was moved"
        case .configReloaded: "Lua configuration reloaded"
        case .configFailed: "Lua configuration reload failed"
        case .keymapChanged: "Keymap bindings changed"
        case .keymapModeChanged: "Active keymap mode changed"
        }
    }
}

// MARK: - Handshake & Session DTOs

struct OMGControlProtocolRange: Codable, Equatable, Sendable {
    var min: Int
    var max: Int
}

struct OMGControlClientIdentity: Codable, Equatable, Sendable {
    var kind: String
    var name: String
    var version: String?
    var instance: String?
}

struct OMGControlHostInfo: Codable, Equatable, Sendable {
    var appVersion: String
    var channel: String

    enum CodingKeys: String, CodingKey {
        case channel
        case appVersion = "app_version"
    }
}

struct OMGControlLimits: Codable, Equatable, Sendable {
    var maxFrameBytes: Int
    var maxPendingEvents: Int

    enum CodingKeys: String, CodingKey {
        case maxFrameBytes = "max_frame_bytes"
        case maxPendingEvents = "max_pending_events"
    }
}

struct OMGControlClientHelloParams: Codable, Equatable, Sendable {
    var `protocol`: OMGControlProtocolRange
    var client: OMGControlClientIdentity
    var token: String?
    var capabilities: [String]?
    var features: [String]?
}

struct OMGControlClientHelloResult: Codable, Equatable, Sendable {
    var `protocol`: Int
    var principal: OMGControlPrincipal
    var granted: [String]
    var host: OMGControlHostInfo
    var limits: OMGControlLimits
}

struct OMGControlClientReadyParams: Codable, Equatable, Sendable {
    var generation: UInt64?
}

struct OMGControlClientReadyResult: Codable, Equatable, Sendable {
    var ok: Bool
    var generation: UInt64?
}

struct OMGControlClientByeParams: Codable, Equatable, Sendable {
    var reason: String?
}

struct OMGControlClientByeResult: Codable, Equatable, Sendable {
    var ok: Bool
}

struct OMGControlCancelParams: Codable, Equatable, Sendable {
    var id: OMGControlID
}

// MARK: - Events DTOs

struct OMGControlEventFilter: Codable, Equatable, Sendable {
    var paneID: String?
    var tabID: String?
    var windowID: String?
    var workspaceID: String?
    var layerID: String?
    var blockID: String?

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case tabID = "tab_id"
        case windowID = "window_id"
        case workspaceID = "workspace_id"
        case layerID = "layer_id"
        case blockID = "block_id"
    }

    func matches(
        paneID: String? = nil,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil,
        layerID: String? = nil,
        blockID: String? = nil
    ) -> Bool {
        if let expected = self.paneID, paneID != expected { return false }
        if let expected = self.tabID, tabID != expected { return false }
        if let expected = self.windowID, windowID != expected { return false }
        if let expected = self.workspaceID, workspaceID != expected { return false }
        if let expected = self.layerID, layerID != expected { return false }
        if let expected = self.blockID, blockID != expected { return false }
        return true
    }
}

struct OMGControlTopologySnapshot: Codable, Equatable, Sendable {
    var workspaces: [OMGControlWorkspaceInfo]
    var windows: [OMGControlWindowInfo]
    var tabs: [OMGControlTabInfo]
    var panes: [OMGControlPaneInfo]
}

struct OMGControlEventsSubscribeParams: Codable, Equatable, Sendable {
    var topics: [String]
    var filter: OMGControlEventFilter?
    var snapshot: Bool?
}

struct OMGControlEventsSubscribeResult: Codable, Equatable, Sendable {
    var subscription: String
    var seq: UInt64
    var snapshot: OMGControlTopologySnapshot?
}

struct OMGControlEventsUnsubscribeParams: Codable, Equatable, Sendable {
    var subscription: String
}

struct OMGControlEventsUnsubscribeResult: Codable, Equatable, Sendable {
    var unsubscribed: Bool
    var subscription: String
}

struct OMGControlEventsSnapshotParams: Codable, Equatable, Sendable {
    var filter: OMGControlEventFilter?
}

struct OMGControlEventsSnapshotResult: Codable, Equatable, Sendable {
    var seq: UInt64
    var snapshot: OMGControlTopologySnapshot
}

struct OMGControlEventNotificationParams: Codable, Equatable, Sendable {
    var subscription: String
    var seq: UInt64
    var topic: String
    var tsMs: Int64
    var data: OMGControlJSON

    enum CodingKeys: String, CodingKey {
        case subscription, seq, topic, data
        case tsMs = "ts_ms"
    }
}

struct OMGControlEventsOverflowParams: Codable, Equatable, Sendable {
    var subscription: String
    var dropped: Int
    var lastSeq: UInt64

    enum CodingKeys: String, CodingKey {
        case subscription, dropped
        case lastSeq = "last_seq"
    }
}

// MARK: - API Discovery DTOs (`api.list` / `api.describe`)

struct OMGControlAPIMethodDescriptor: Codable, Equatable, Sendable {
    var name: String
    var family: String
    var capability: String?
    var summary: String
    var cancellable: Bool
}

struct OMGControlAPIEventDescriptor: Codable, Equatable, Sendable {
    var topic: String
    var family: String
    var capability: String
    var coalesceable: Bool
    var summary: String
}

struct OMGControlAPICapabilityDescriptor: Codable, Equatable, Sendable {
    var name: String
    var risk: String
    var summary: String
}

struct OMGControlAPIListParams: Codable, Equatable, Sendable {
    var family: String?
}

struct OMGControlAPIListResult: Codable, Equatable, Sendable {
    var `protocol`: Int
    var methods: [OMGControlAPIMethodDescriptor]
    var events: [OMGControlAPIEventDescriptor]
    var capabilities: [OMGControlAPICapabilityDescriptor]
}

struct OMGControlAPIDescribeParams: Codable, Equatable, Sendable {
    var name: String?
    var method: String?
    var topic: String?
}

struct OMGControlAPIDescribeResult: Codable, Equatable, Sendable {
    var kind: String
    var method: OMGControlAPIMethodDescriptor?
    var event: OMGControlAPIEventDescriptor?
    var capability: OMGControlAPICapabilityDescriptor?
}

// MARK: - Phase 3 Extension Slots & QuickInput DTOs

struct OMGControlSlotInspectorRegisterParams: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var icon: String?
    var preferredWidth: Double?
    var minimumWidth: Double?
    var generation: UInt64?

    enum CodingKeys: String, CodingKey {
        case id, title, icon, generation
        case preferredWidth = "preferred_width"
        case minimumWidth = "minimum_width"
    }
}

struct OMGControlSlotInspectorUnregisterParams: Codable, Equatable, Sendable {
    var id: String
}

struct OMGControlSlotInspectorUpdateParams: Codable, Equatable, Sendable {
    var paneID: String
    var tabID: String?
    var content: InspectorNode
    var revision: UInt64
    var ttlMs: UInt64?

    enum CodingKeys: String, CodingKey {
        case content, revision
        case paneID = "pane_id"
        case tabID = "tab_id"
        case ttlMs = "ttl_ms"
    }
}

struct OMGControlSlotInspectorVisibilityParams: Codable, Equatable, Sendable {
    var paneID: String
    var tabID: String?
    var visible: Bool
    var ctx: OMGControlJSON?

    enum CodingKeys: String, CodingKey {
        case visible, ctx
        case paneID = "pane_id"
        case tabID = "tab_id"
    }
}

struct OMGControlSlotInspectorActionParams: Codable, Equatable, Sendable {
    var paneID: String
    var tabID: String?
    var action: String
    var itemID: String?
    var payload: OMGControlJSON?
    var ctx: OMGControlJSON?

    enum CodingKeys: String, CodingKey {
        case action, payload, ctx
        case paneID = "pane_id"
        case tabID = "tab_id"
        case itemID = "item_id"
    }
}

struct OMGControlSlotTabDecorateParams: Codable, Equatable, Sendable {
    var tabID: String
    var revision: UInt64
    var ttlMs: UInt64?
    var icon: String?
    var badge: String?
    var subtitle: String?
    var tooltip: String?

    enum CodingKeys: String, CodingKey {
        case revision, icon, badge, subtitle, tooltip
        case tabID = "tab_id"
        case ttlMs = "ttl_ms"
    }
}

struct OMGControlSlotTabClearParams: Codable, Equatable, Sendable {
    var tabID: String?

    enum CodingKeys: String, CodingKey {
        case tabID = "tab_id"
    }
}

struct OMGControlSlotTabMenuItemParams: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var action: String
    var icon: String?
    var args: OMGControlJSON?
}

struct OMGControlSlotTabMenuParams: Codable, Equatable, Sendable {
    var items: [OMGControlSlotTabMenuItemParams]
    var generation: UInt64?
}

struct OMGControlSlotStatusSetParams: Codable, Equatable, Sendable {
    var paneID: String
    var state: String
    var message: String?
    var revision: UInt64?
    var ttlMs: UInt64?

    enum CodingKeys: String, CodingKey {
        case state, message, revision
        case paneID = "pane_id"
        case ttlMs = "ttl_ms"
    }
}

struct OMGControlSlotStatusClearParams: Codable, Equatable, Sendable {
    var paneID: String

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
    }
}

struct OMGControlQuickInputInsertParams: Codable, Equatable, Sendable {
    var text: String
    var paneID: String?
    var replace: Bool?

    enum CodingKeys: String, CodingKey {
        case text, replace
        case paneID = "pane_id"
    }
}

// MARK: - Phase 4 Floating Layer & Session DTOs (aligned with control-protocol)

struct OMGControlLayerOpenParams: Codable, Equatable, Sendable {
    var tabID: String?
    var bounds: TabLayerBounds
    var layout: OMGBlockTreeNode
    var modal: Bool?
    var escape: TabLayerEscapePolicy?
    var outsideClick: TabLayerOutsideClickPolicy?
    var onClose: TabLayerCloseBehavior?
    var persist: Bool?
    var focus: Bool?
    var key: String?
    var idempotencyKey: String?

    enum CodingKeys: String, CodingKey {
        case tabID = "tab_id"
        case bounds
        case layout
        case modal
        case escape
        case outsideClick = "outside_click"
        case onClose = "on_close"
        case persist
        case focus
        case key
        case idempotencyKey = "idempotency_key"
    }

    var options: TabLayerOptions {
        TabLayerOptions(
            modal: modal ?? false,
            escape: escape ?? .default,
            outsideClick: outsideClick ?? .default,
            onClose: onClose ?? .terminate,
            persist: persist ?? false,
            focus: focus ?? true,
            key: key,
            idempotencyKey: idempotencyKey
        )
    }
}

struct OMGControlLayerCloseParams: Codable, Equatable, Sendable {
    var layerID: String?
    var key: String?
    var tabID: String?
    var onClose: TabLayerCloseBehavior?

    enum CodingKeys: String, CodingKey {
        case layerID = "layer_id"
        case key
        case tabID = "tab_id"
        case onClose = "on_close"
    }
}

struct OMGControlLayerCloseResult: Codable, Equatable, Sendable {
    var closed: Bool
    var layerID: String?

    enum CodingKeys: String, CodingKey {
        case closed
        case layerID = "layer_id"
    }
}

struct OMGControlLayerUpdateParams: Codable, Equatable, Sendable {
    var layerID: String?
    var key: String?
    var tabID: String?
    var bounds: TabLayerBounds?
    var layout: OMGBlockTreeNode?
    var modal: Bool?
    var escape: TabLayerEscapePolicy?
    var outsideClick: TabLayerOutsideClickPolicy?
    var onClose: TabLayerCloseBehavior?
    var persist: Bool?

    enum CodingKeys: String, CodingKey {
        case layerID = "layer_id"
        case key
        case tabID = "tab_id"
        case bounds
        case layout
        case modal
        case escape
        case outsideClick = "outside_click"
        case onClose = "on_close"
        case persist
    }
}

struct OMGControlLayerTargetParams: Codable, Equatable, Sendable {
    var layerID: String?
    var key: String?
    var tabID: String?

    enum CodingKeys: String, CodingKey {
        case layerID = "layer_id"
        case key
        case tabID = "tab_id"
    }
}

struct OMGControlLayerFocusParams: Codable, Equatable, Sendable {
    var layerID: String?
    var key: String?
    var tabID: String?
    var blockID: String?

    enum CodingKeys: String, CodingKey {
        case layerID = "layer_id"
        case key
        case tabID = "tab_id"
        case blockID = "block_id"
    }
}

struct OMGControlLayerListParams: Codable, Equatable, Sendable {
    var tabID: String?

    enum CodingKeys: String, CodingKey {
        case tabID = "tab_id"
    }
}

struct OMGControlLayerBlockInfo: Codable, Equatable, Sendable {
    var id: String
    var flavor: OMGBlockFlavor
    var label: String?
    var paneID: String?
    var sessionID: String?

    enum CodingKeys: String, CodingKey {
        case id
        case flavor
        case label
        case paneID = "pane_id"
        case sessionID = "session_id"
    }
}

struct OMGControlLayerInfo: Codable, Equatable, Sendable {
    var id: String
    var tabID: String
    var key: String?
    var owner: String?
    var bounds: TabLayerBounds
    var zIndex: Int
    var isFocused: Bool
    var modal: Bool
    var escape: TabLayerEscapePolicy
    var outsideClick: TabLayerOutsideClickPolicy
    var onClose: TabLayerCloseBehavior
    var persist: Bool
    var blocks: [OMGControlLayerBlockInfo]

    enum CodingKeys: String, CodingKey {
        case id
        case tabID = "tab_id"
        case key
        case owner
        case bounds
        case zIndex = "z_index"
        case isFocused = "is_focused"
        case modal
        case escape
        case outsideClick = "outside_click"
        case onClose = "on_close"
        case persist
        case blocks
    }

    static func from(layer: TabLayer, zIndex: Int, isFocused: Bool) -> Self {
        OMGControlLayerInfo(
            id: layer.id.uuidString,
            tabID: layer.tabID.uuidString,
            key: layer.key,
            owner: layer.owner,
            bounds: layer.bounds,
            zIndex: zIndex,
            isFocused: isFocused,
            modal: layer.options.modal,
            escape: layer.options.escape,
            outsideClick: layer.options.outsideClick,
            onClose: layer.options.onClose,
            persist: layer.options.persist,
            blocks: layer.layout.leaves.map { leaf in
                OMGControlLayerBlockInfo(
                    id: leaf.id.uuidString,
                    flavor: leaf.flavor,
                    label: leaf.label,
                    paneID: leaf.flavor == .terminal ? leaf.id.uuidString : nil,
                    sessionID: leaf.sessionID
                )
            }
        )
    }
}

struct OMGControlLayerListResult: Codable, Equatable, Sendable {
    var layers: [OMGControlLayerInfo]
}

struct OMGControlSessionListParams: Codable, Equatable, Sendable {
    var includeDetached: Bool?
    var state: String?

    enum CodingKeys: String, CodingKey {
        case includeDetached = "include_detached"
        case state
    }
}

struct OMGControlSessionInfo: Codable, Equatable, Sendable {
    var id: String
    var title: String?
    var cwd: String?
    var command: String?
    var state: String
    var attached: Bool
    var paneID: String?
    var tabID: String?
    var layerID: String?
    var pid: Int?
    var createdAtMs: UInt64?

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case cwd
        case command
        case state
        case attached
        case paneID = "pane_id"
        case tabID = "tab_id"
        case layerID = "layer_id"
        case pid
        case createdAtMs = "created_at_ms"
    }
}

struct OMGControlSessionListResult: Codable, Equatable, Sendable {
    var sessions: [OMGControlSessionInfo]
}

struct OMGControlSessionAttachParams: Codable, Equatable, Sendable {
    var sessionID: String
    var target: String?
    var tabID: String?
    var paneID: String?
    var direction: String?
    var bounds: TabLayerBounds?
    var key: String?
    var focus: Bool?

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
        case target
        case tabID = "tab_id"
        case paneID = "pane_id"
        case direction
        case bounds
        case key
        case focus
    }
}

struct OMGControlSessionTerminateParams: Codable, Equatable, Sendable {
    var sessionID: String
    var force: Bool?

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
        case force
    }
}

struct OMGControlSessionTerminateResult: Codable, Equatable, Sendable {
    var terminated: Bool
    var sessionID: String

    enum CodingKeys: String, CodingKey {
        case terminated
        case sessionID = "session_id"
    }
}

// MARK: - Phase 5 Unified Block & Topology DTOs (aligned with control-protocol)

enum OMGControlBlockContainer: Codable, Equatable, Sendable {
    case base(tabID: String, paneID: String?)
    case layer(tabID: String, layerID: String, layerKey: String?)

    enum CodingKeys: String, CodingKey {
        case kind
        case tabID = "tab_id"
        case paneID = "pane_id"
        case layerID = "layer_id"
        case layerKey = "layer_key"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        let tabID = try container.decode(String.self, forKey: .tabID)
        switch kind {
        case "base":
            let paneID = try container.decodeIfPresent(String.self, forKey: .paneID)
            self = .base(tabID: tabID, paneID: paneID)
        case "layer":
            let layerID = try container.decode(String.self, forKey: .layerID)
            let layerKey = try container.decodeIfPresent(String.self, forKey: .layerKey)
            self = .layer(tabID: tabID, layerID: layerID, layerKey: layerKey)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown block container kind `\(kind)`"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .base(let tabID, let paneID):
            try container.encode("base", forKey: .kind)
            try container.encode(tabID, forKey: .tabID)
            try container.encodeIfPresent(paneID, forKey: .paneID)
        case .layer(let tabID, let layerID, let layerKey):
            try container.encode("layer", forKey: .kind)
            try container.encode(tabID, forKey: .tabID)
            try container.encode(layerID, forKey: .layerID)
            try container.encodeIfPresent(layerKey, forKey: .layerKey)
        }
    }

    var kindString: String {
        switch self {
        case .base: "base"
        case .layer: "layer"
        }
    }

    var tabID: String {
        switch self {
        case .base(let tabID, _), .layer(let tabID, _, _): tabID
        }
    }

    var layerID: String? {
        switch self {
        case .base: nil
        case .layer(_, let layerID, _): layerID
        }
    }
}

struct OMGControlBlockContentInfo: Codable, Equatable, Sendable {
    var paneID: String?
    var sessionID: String?
    var path: String?
    var line: UInt32?
    var title: String?
    var cwd: String?
    var owner: String?

    init(
        paneID: String? = nil,
        sessionID: String? = nil,
        path: String? = nil,
        line: UInt32? = nil,
        title: String? = nil,
        cwd: String? = nil,
        owner: String? = nil
    ) {
        self.paneID = paneID
        self.sessionID = sessionID
        self.path = path
        self.line = line
        self.title = title
        self.cwd = cwd
        self.owner = owner
    }

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case sessionID = "session_id"
        case path
        case line
        case title
        case cwd
        case owner
    }
}

struct OMGControlBlockDescriptor: Codable, Equatable, Sendable {
    var id: String
    var flavor: OMGBlockFlavor
    var container: OMGControlBlockContainer
    var label: String?
    var isFocused: Bool
    var content: OMGControlBlockContentInfo

    enum CodingKeys: String, CodingKey {
        case id
        case flavor
        case container
        case label
        case isFocused = "is_focused"
        case content
    }
}

struct OMGControlBlockListParams: Codable, Equatable, Sendable {
    var tabID: String?
    var containerKind: String?
    var layerID: String?
    var flavor: OMGBlockFlavor?

    init(
        tabID: String? = nil,
        containerKind: String? = nil,
        layerID: String? = nil,
        flavor: OMGBlockFlavor? = nil
    ) {
        self.tabID = tabID
        self.containerKind = containerKind
        self.layerID = layerID
        self.flavor = flavor
    }

    enum CodingKeys: String, CodingKey {
        case tabID = "tab_id"
        case containerKind = "container_kind"
        case layerID = "layer_id"
        case flavor
    }
}

struct OMGControlBlockListResult: Codable, Equatable, Sendable {
    var blocks: [OMGControlBlockDescriptor]
}

struct OMGControlBlockDescribeParams: Codable, Equatable, Sendable {
    var blockID: String

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
    }
}

struct OMGControlBlockCallParams: Codable, Equatable, Sendable {
    var blockID: String
    var method: String
    var params: OMGControlJSON?

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
        case method
        case params
    }
}

struct OMGControlBlockCallResult: Codable, Equatable, Sendable {
    var blockID: String
    var method: String
    var result: OMGControlJSON

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
        case method
        case result
    }
}

struct OMGControlBlockMoveParams: Codable, Equatable, Sendable {
    var blockID: String
    var targetTabID: String?
    var targetPaneID: String?
    var targetLayerID: String?
    var direction: String?
    var focus: Bool?

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
        case targetTabID = "target_tab_id"
        case targetPaneID = "target_pane_id"
        case targetLayerID = "target_layer_id"
        case direction
        case focus
    }
}

struct OMGControlBlockFloatParams: Codable, Equatable, Sendable {
    var blockID: String
    var bounds: TabLayerBounds?
    var modal: Bool?
    var escape: TabLayerEscapePolicy?
    var outsideClick: TabLayerOutsideClickPolicy?
    var onClose: TabLayerCloseBehavior?
    var persist: Bool?
    var focus: Bool?
    var key: String?
    var idempotencyKey: String?

    init(
        blockID: String,
        bounds: TabLayerBounds? = nil,
        modal: Bool? = nil,
        escape: TabLayerEscapePolicy? = nil,
        outsideClick: TabLayerOutsideClickPolicy? = nil,
        onClose: TabLayerCloseBehavior? = nil,
        persist: Bool? = nil,
        focus: Bool? = nil,
        key: String? = nil,
        idempotencyKey: String? = nil
    ) {
        self.blockID = blockID
        self.bounds = bounds
        self.modal = modal
        self.escape = escape
        self.outsideClick = outsideClick
        self.onClose = onClose
        self.persist = persist
        self.focus = focus
        self.key = key
        self.idempotencyKey = idempotencyKey
    }

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
        case bounds
        case modal
        case escape
        case outsideClick = "outside_click"
        case onClose = "on_close"
        case persist
        case focus
        case key
        case idempotencyKey = "idempotency_key"
    }

    var layerOptions: TabLayerOptions {
        TabLayerOptions(
            modal: modal ?? false,
            escape: escape ?? .default,
            outsideClick: outsideClick ?? .default,
            onClose: onClose ?? .terminate,
            persist: persist ?? false,
            focus: focus ?? true,
            key: key,
            idempotencyKey: idempotencyKey
        )
    }
}

struct OMGControlBlockFloatResult: Codable, Equatable, Sendable {
    var block: OMGControlBlockDescriptor
    var layer: OMGControlLayerInfo
}

struct OMGControlBlockDockParams: Codable, Equatable, Sendable {
    var blockID: String
    var tabID: String?
    var targetPaneID: String?
    var direction: String?
    var focus: Bool?

    init(
        blockID: String,
        tabID: String? = nil,
        targetPaneID: String? = nil,
        direction: String? = nil,
        focus: Bool? = nil
    ) {
        self.blockID = blockID
        self.tabID = tabID
        self.targetPaneID = targetPaneID
        self.direction = direction
        self.focus = focus
    }

    enum CodingKeys: String, CodingKey {
        case blockID = "block_id"
        case tabID = "tab_id"
        case targetPaneID = "target_pane_id"
        case direction
        case focus
    }
}

struct OMGControlTabMoveParams: Codable, Equatable, Sendable {
    var tabID: String
    var windowID: String?
    var workspaceID: String?
    var index: Int?

    enum CodingKeys: String, CodingKey {
        case tabID = "tab_id"
        case windowID = "window_id"
        case workspaceID = "workspace_id"
        case index
    }
}

struct OMGControlPaneMoveParams: Codable, Equatable, Sendable {
    var paneID: String
    var targetTabID: String?
    var targetPaneID: String?
    var direction: String?
    var focus: Bool?

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case targetTabID = "target_tab_id"
        case targetPaneID = "target_pane_id"
        case direction
        case focus
    }
}

struct OMGControlPaneSwapParams: Codable, Equatable, Sendable {
    var paneID: String
    var targetPaneID: String

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case targetPaneID = "target_pane_id"
    }
}

struct OMGControlPaneResizeParams: Codable, Equatable, Sendable {
    var paneID: String
    var direction: String
    var amount: UInt32

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case direction
        case amount
    }
}

// MARK: - Method Capability & API Catalog

enum OMGControlAPICatalog {
    /// Required capability for a v2 connection to invoke `method`, or `nil` if
    /// always allowed on an authenticated connection.
    static func requiredCapability(for method: OMGControlProtocol.Method) -> OMGControlCapability? {
        switch method {
        case .ping, .doctor, .clientHello, .clientReady, .clientBye, .apiList, .apiDescribe,
             .workspaceList, .windowList, .tabList, .paneList, .sessionList,
             .blockList, .blockDescribe, .blockCall,
             .actionList, .configReload, .configStatus, .settingsGet,
             .keymapApply, .keymapList, .keymapCheck, .modeEnter, .modeExit:
            return nil
        case .actionRegister, .actionUnregister, .actionInvoke:
            return .actions
        case .uiPick, .uiInput, .uiNotify, .quickInputInsert:
            return .uiPrompt
        case .slotInspectorRegister, .slotInspectorUnregister, .slotInspectorUpdate,
             .slotTabDecorate, .slotTabClear, .slotTabMenu,
             .slotStatusSet, .slotStatusClear:
            return .slots
        case .layerOpen, .layerClose, .layerUpdate, .layerRaise, .layerLower, .layerFocus, .layerList,
             .blockFloat:
            return .layer
        case .eventsSubscribe, .eventsUnsubscribe, .eventsSnapshot, .paneEvents:
            return .events
        case .workspaceSwitch, .workspaceNew,
             .windowNew, .windowFocus, .windowClose,
             .tabNew, .tabFocus, .tabClose, .tabMove,
             .paneSplit, .paneFocus, .paneClose, .paneZoom, .paneMove, .paneSwap, .paneResize,
             .blockMove, .blockDock,
             .sessionAttach, .sessionTerminate,
             .quickTerminalToggle, .quickTerminalShow, .quickTerminalHide,
             .editorOpen, .viewerOpen:
            return .topologyWrite
        case .paneRead:
            return .paneRead
        case .paneWait:
            return .events
        case .paneSend:
            return .paneWrite
        case .run:
            return .topologyWrite
        }
    }

    static func methodDescriptor(for method: OMGControlProtocol.Method) -> OMGControlAPIMethodDescriptor {
        let name = method.rawValue
        let family = name.contains(".") ? String(name.split(separator: ".").first ?? "") : name
        let cancellable = (
            method == .paneWait ||
                method == .run ||
                method == .editorOpen ||
                method == .uiPick ||
                method == .uiInput
        )
        return OMGControlAPIMethodDescriptor(
            name: name,
            family: family,
            capability: requiredCapability(for: method)?.rawValue,
            summary: methodSummary(for: method),
            cancellable: cancellable
        )
    }

    static func eventDescriptor(for topic: OMGControlEventTopic) -> OMGControlAPIEventDescriptor {
        OMGControlAPIEventDescriptor(
            topic: topic.rawValue,
            family: topic.family,
            capability: OMGControlCapability.events.rawValue,
            coalesceable: topic.isCoalesceable,
            summary: topic.summary
        )
    }

    static func capabilityDescriptor(for capability: OMGControlCapability) -> OMGControlAPICapabilityDescriptor {
        OMGControlAPICapabilityDescriptor(
            name: capability.rawValue,
            risk: capability.risk,
            summary: capability.summary
        )
    }

    static func list(family: String? = nil) -> OMGControlAPIListResult {
        let allMethods = OMGControlProtocol.Method.allCases.map(methodDescriptor(for:))
        let allEvents = OMGControlEventTopic.allCases.map(eventDescriptor(for:))
        let allCapabilities = OMGControlCapability.allCases.map(capabilityDescriptor(for:))

        let filteredMethods = family.map { fam in allMethods.filter { $0.family == fam } } ?? allMethods
        let filteredEvents = family.map { fam in allEvents.filter { $0.family == fam } } ?? allEvents

        return OMGControlAPIListResult(
            protocol: OMGControlProtocol.protocolVersionV2,
            methods: filteredMethods,
            events: filteredEvents,
            capabilities: allCapabilities
        )
    }

    static func describe(name: String) -> OMGControlAPIDescribeResult? {
        if let method = OMGControlProtocol.Method(rawValue: name) {
            return OMGControlAPIDescribeResult(
                kind: "method",
                method: methodDescriptor(for: method),
                event: nil,
                capability: nil
            )
        }
        if let topic = OMGControlEventTopic(rawValue: name) {
            return OMGControlAPIDescribeResult(
                kind: "event",
                method: nil,
                event: eventDescriptor(for: topic),
                capability: nil
            )
        }
        if let cap = OMGControlCapability(rawValue: name) {
            return OMGControlAPIDescribeResult(
                kind: "capability",
                method: nil,
                event: nil,
                capability: capabilityDescriptor(for: cap)
            )
        }
        return nil
    }

    private static func methodSummary(for method: OMGControlProtocol.Method) -> String {
        switch method {
        case .ping: "Check control-plane liveness and protocol version"
        case .doctor: "Inspect host diagnostics, counts, and socket info"
        case .clientHello: "Negotiate protocol v2, principal, capabilities, and limits"
        case .clientReady: "Commit a loaded configuration generation"
        case .clientBye: "Gracefully close a v2 control connection"
        case .apiList: "List v2 methods, event topics, and capabilities"
        case .apiDescribe: "Describe a v2 method, event topic, or capability"
        case .eventsSubscribe: "Subscribe to control-plane event topics with optional filter and snapshot"
        case .eventsUnsubscribe: "Cancel an active event subscription"
        case .eventsSnapshot: "Fetch a topology snapshot and current event sequence number"
        case .workspaceList: "List workspaces"
        case .workspaceSwitch: "Switch the active workspace"
        case .workspaceNew: "Create a new workspace"
        case .windowList: "List terminal windows"
        case .windowNew: "Create a new terminal window"
        case .windowFocus: "Focus a terminal window"
        case .windowClose: "Close a terminal window"
        case .tabList: "List tabs"
        case .tabNew: "Create a new tab"
        case .tabFocus: "Focus a tab"
        case .tabClose: "Close a tab"
        case .paneList: "List terminal panes"
        case .paneSplit: "Split a terminal pane"
        case .paneFocus: "Focus a terminal pane"
        case .paneClose: "Close a terminal pane"
        case .paneZoom: "Toggle or set pane zoom state"
        case .paneSend: "Send text or keys to a terminal pane"
        case .paneRead: "Read terminal pane text"
        case .paneWait: "Wait for a pane command finish, exit, or close"
        case .paneEvents: "Legacy v1 pane event stream alias"
        case .run: "Run a command in a new split, tab, or window"
        case .quickTerminalToggle: "Toggle the quick terminal"
        case .quickTerminalShow: "Show the quick terminal"
        case .quickTerminalHide: "Hide the quick terminal"
        case .editorOpen: "Open a file in the OMG editor"
        case .viewerOpen: "Open a file or URL in the OMG viewer"
        case .actionRegister: "Register a custom Lua or plugin action"
        case .actionUnregister: "Unregister a previously registered custom action"
        case .actionList: "List built-in and registered extension actions"
        case .actionInvoke: "Invoke a built-in or registered extension action"
        case .uiPick: "Present an interactive picker in the command palette"
        case .uiInput: "Present a text input prompt in the command palette"
        case .uiNotify: "Post a non-blocking system notification"
        case .configReload: "Atomically reload init.lua configuration"
        case .configStatus: "Inspect Lua runtime supervisor status and last error"
        case .settingsGet: "Read OMG settings (read-only)"
        case .keymapApply: "Apply or stage user Lua keymap bindings, unbinds, and modes"
        case .keymapList: "List merged key bindings and active modes with sources"
        case .keymapCheck: "Check keymap conflicts across all 4 tiers and unknown actions"
        case .modeEnter: "Push a named key mode onto the active mode stack"
        case .modeExit: "Pop the current key mode or clear the mode stack"
        case .slotInspectorRegister: "Register a declarative extension Inspector pane"
        case .slotInspectorUnregister: "Unregister an extension Inspector pane"
        case .slotInspectorUpdate: "Push declarative content to an extension Inspector pane"
        case .slotTabDecorate: "Set an extension decoration lease for a vertical tab"
        case .slotTabClear: "Clear extension decoration lease(s) for vertical tabs"
        case .slotTabMenu: "Register extension menu items for vertical tab context menus"
        case .slotStatusSet: "Set a virtual Agent status lease for a terminal pane"
        case .slotStatusClear: "Clear a virtual Agent status lease for a terminal pane"
        case .quickInputInsert: "Insert draft text into QuickInput without submitting to the PTY"
        case .layerOpen: "Open a floating layer above the center workspace"
        case .layerClose: "Close a floating layer by id, key, or topmost focus"
        case .layerUpdate: "Update a floating layer's bounds, layout, or options"
        case .layerRaise: "Raise a floating layer to the top of the tab Z-order"
        case .layerLower: "Lower a floating layer to the bottom of the tab Z-order"
        case .layerFocus: "Focus a floating layer and optional block inside it"
        case .layerList: "List floating layers in a tab in Z-order"
        case .sessionList: "List persistent omgd sessions"
        case .sessionAttach: "Attach an existing omgd session into a tab, split, or layer"
        case .sessionTerminate: "Terminate a persistent omgd session"
        case .blockList: "List unified blocks across Base split trees, PaneContentDeck overlays, and floating layers"
        case .blockDescribe: "Describe a single block by ID"
        case .blockCall: "Invoke a flavor-specific method on a block"
        case .blockMove: "Move a block within Base or across containers without recreating its surface"
        case .blockFloat: "Float a Base terminal block into a new floating layer without recreating its surface"
        case .blockDock: "Dock a floating layer terminal block back into Base without recreating its surface"
        case .tabMove: "Move a tab within or across windows and workspaces"
        case .paneMove: "Move a Base terminal pane to another split position or tab"
        case .paneSwap: "Swap two Base terminal panes in place"
        case .paneResize: "Resize a Base terminal pane in a direction"
        }
    }
}
