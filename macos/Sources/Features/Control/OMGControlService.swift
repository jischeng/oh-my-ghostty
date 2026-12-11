import AppKit
import OSLog

/// A validated `editor.open` / `viewer.open` request.
struct OMGControlOpenRequest: Equatable {
    enum Target: Equatable {
        case file(path: String, location: EditorTextLocation?)
        case url(String)
    }

    let target: Target
    let workingDirectory: String
    let pane: UUID?
    let tab: UUID?
    let destination: EditorOpenDestination?
    let wait: Bool
    /// `omg edit newfile` starts an empty file, like other terminal editors.
    /// Viewing never creates one.
    let createsMissingFile: Bool

    init(method: OMGControlProtocol.Method, params: OMGControlOpenParams) throws {
        guard params.cwd.hasPrefix("/"), params.cwd.utf8.count <= 4_096, !params.cwd.contains("\0") else {
            throw OMGControlError.invalidParams("`cwd` must be an absolute directory")
        }
        guard !params.path.isEmpty, params.path.utf8.count <= 16_384 else {
            throw OMGControlError.invalidParams("`path` is empty or too long")
        }
        if let name = params.destination {
            guard let destination = Self.destinations[name] else {
                throw OMGControlError.invalidParams(
                    "`destination` must be one of current, tab, right, down, left, up"
                )
            }
            self.destination = destination
        } else {
            destination = nil
        }

        let lowercased = params.path.lowercased()
        if method == .viewerOpen, lowercased.hasPrefix("http://") || lowercased.hasPrefix("https://") {
            target = .url(params.path)
        } else {
            guard let resolved = TerminalPathTarget.target(params.path, directory: params.cwd, isRemote: false) else {
                throw OMGControlError.invalidParams("`\(params.path)` is not a file path")
            }
            target = .file(path: resolved.path, location: resolved.location)
        }
        workingDirectory = params.cwd
        pane = (params.pane ?? params.callerPane).flatMap(UUID.init(uuidString:))
        tab = (params.tab ?? params.callerTab).flatMap(UUID.init(uuidString:))
        wait = method == .editorOpen && params.wait == true
        createsMissingFile = method == .editorOpen
    }

    static let destinations: [String: EditorOpenDestination] = [
        "current": .currentPane,
        "tab": .newTab,
        "right": .splitRight,
        "down": .splitDown,
        "left": .splitLeft,
        "up": .splitUp,
    ]
}

enum OMGControlOpenOutcome {
    /// Open in an OMG editor pane; `--wait` watches this document.
    case document(workspace: EditorWorkspace, id: EditorDocumentID)
    /// Handed to the file's default application; there is nothing to wait for.
    case external(path: String)
    case url
}

/// Bounded LRU + TTL cache of exited panes so fast-exiting commands never race
/// `pane.wait` or `run --wait`.
struct OMGControlExitedPaneCache {
    struct Entry: Equatable, Sendable {
        let paneID: UUID
        let exitCode: Int
        let signal: Int?
        let exitedAt: Date
        let capturedOutput: String?
        let truncated: Bool
    }

    let capacity: Int
    let ttl: TimeInterval
    private var entries: [UUID: Entry] = [:]
    private var order: [UUID] = []

    init(capacity: Int = 200, ttl: TimeInterval = 600) {
        self.capacity = max(1, capacity)
        self.ttl = ttl
    }

    var count: Int { entries.count }

    mutating func record(_ entry: Entry, now: Date = Date()) {
        pruneExpired(now: now)
        entries[entry.paneID] = entry
        order.removeAll { $0 == entry.paneID }
        order.append(entry.paneID)
        while order.count > capacity {
            let evicted = order.removeFirst()
            entries.removeValue(forKey: evicted)
        }
    }

    mutating func lookup(_ paneID: UUID, now: Date = Date()) -> Entry? {
        pruneExpired(now: now)
        guard let entry = entries[paneID] else { return nil }
        order.removeAll { $0 == paneID }
        order.append(paneID)
        return entry
    }

    mutating func removeAll() {
        entries.removeAll()
        order.removeAll()
    }

    private mutating func pruneExpired(now: Date) {
        let cutoff = now.addingTimeInterval(-ttl)
        var kept: [UUID] = []
        kept.reserveCapacity(order.count)
        for id in order {
            if let entry = entries[id], entry.exitedAt >= cutoff {
                kept.append(id)
            } else {
                entries.removeValue(forKey: id)
            }
        }
        order = kept
    }
}

/// App-side owner of the local control plane: listens on the channel's
/// control socket and serves all v1 JSON-RPC methods and `pane.event` streams.
@MainActor
final class OMGControlService {
    typealias Opener = @MainActor (OMGControlOpenRequest) async -> Result<OMGControlOpenOutcome, OMGControlError>
    typealias TokenVerifier = @MainActor (_ token: String, _ peerPID: pid_t) -> OMGControlTokenAuthResult?

    static let shared = OMGControlService()
    /// The Surface UUID, so a CLI run in a pane can name the pane it runs in.
    nonisolated static let paneEnvironmentKey = "OMG_PANE_ID"

    private static let logger = Logger(subsystem: "com.jischeng.omg", category: "control")

    private var fallbackLayerStacksByTab: [String: TabLayerStack] = [:]
    let blockCoordinator: BlockCoordinator

    private struct EditorWaiter {
        let workspace: ObjectIdentifier
        let document: EditorDocumentID
        let finish: () -> Void
    }

    private enum PaneObserverEvent {
        case childExited(exitCode: Int, signal: Int?, capturedOutput: String?, truncated: Bool)
        case commandFinished(exitCode: Int, signal: Int?)
        case closed
    }

    private struct EventSubscriber {
        let paneFilter: UUID?
        let eventFilter: Set<String>?
        let connection: OMGControlConnection
    }

    private struct V2EventSubscription {
        let id: String
        let topics: Set<OMGControlEventTopic>
        let filter: OMGControlEventFilter?
        let connection: OMGControlConnection
    }

    private final class ConnectionSession {
        let connection: OMGControlConnection
        var protocolVersion: Int = OMGControlProtocol.protocolVersion
        var principal: OMGControlPrincipal = .user
        var grantedCapabilities: Set<OMGControlCapability> = Set(OMGControlCapability.allCases)
        var features: Set<String> = []
        var client: OMGControlClientIdentity?
        var isReady: Bool = false
        var generation: UInt64?
        var subscriptions: [String: V2EventSubscription] = [:]
        var cancellableRequests: [OMGControlID: () -> Void] = [:]
        var pendingServerRequests: [OMGControlID: CheckedContinuation<OMGControlResponse, Error>] = [:]
        var nextServerRequestID: Int = 1

        init(connection: OMGControlConnection) {
            self.connection = connection
        }
    }

    private let server: OMGControlServer
    private let sendQueueLimits: OMGControlSendQueueLimits
    private let opener: Opener
    private let backend: OMGControlHostBackend
    private let eventEncodingQueue = DispatchQueue(label: "com.jischeng.omg.control.events", qos: .utility)
    /// Optional verifier for supervised `omg-lua` token + peer PID authentication.
    var tokenVerifier: TokenVerifier?
    /// Host registry for built-in and Lua-registered extension actions.
    var actionRegistry: ExtensionActionRegistry = .shared
    /// Coordinator for hanging `ui.pick`/`ui.input` prompts and rate-limited `ui.notify`.
    var uiPromptCoordinator: OMGControlUIPromptCoordinator = .shared
    /// Central 4-tier keymap store & mode stack (Phase 2).
    var keymapStore: OMGKeymapStore = .shared {
        didSet {
            keymapStore.eventEmitter = { [weak self] topic, data in
                self?.emitEvent(topic: topic, data: data)
            }
        }
    }
    /// Phase 3 Inspector slot bridge (declarative panes, lazy visibility, plugin actions).
    var inspectorBridge: ExtensionInspectorBridge {
        didSet { wireSlotCallbacks() }
    }
    /// Phase 3 Vertical Tabs decoration & context menu provider.
    var tabDecorationProvider: ExtensionTabDecorationProvider = .shared {
        didSet { wireSlotCallbacks() }
    }
    /// Phase 3 virtual Agent status bridge (`omg-lua-<owner>`).
    var statusBridge: ExtensionStatusBridge = .shared
    /// Optional supervisor for the managed user `omg-lua` process.
    weak var luaSupervisor: LuaRuntimeSupervisor?
    /// Optional supervisor for isolated per-plugin `omg-lua` processes (Phase 6).
    weak var pluginSupervisor: PluginSupervisor?
    /// Authorization store used for per-invocation `pane.write` confirmation (Phase 6).
    var pluginAuthorizationStore: PluginAuthorizationStore = .shared
    /// Append-only audit logger for third-party plugin write operations (Phase 6).
    var pluginAuditLogger: PluginAuditLogger = .shared
    private var eventBridge: OMGControlEventBridge?
    /// Serializes `editor.open` / `viewer.open` only; all other RPCs execute independently.
    private var openChain: Task<Void, Never>?
    private var editorWaiters: [UUID: EditorWaiter] = [:]
    /// Multi-observer registry keyed by `paneID -> [Token: Handler]`.
    private var paneObservers: [UUID: [UUID: (PaneObserverEvent) -> Void]] = [:]
    /// Active v1 `pane.events` streaming subscribers keyed by token.
    private var eventSubscribers: [UUID: EventSubscriber] = [:]
    /// Active per-connection session state keyed by `ObjectIdentifier(connection)`.
    private var sessions: [ObjectIdentifier: ConnectionSession] = [:]
    private var nextSubscriptionNumber: UInt64 = 1
    private var eventSeq: UInt64 = 0
    /// Latest OSC 133 `command_finished` exit code per pane so `showChildExited`
    /// can recover the true exit code on macOS where `/usr/bin/login` masks it.
    private var lastCommandExitCode: [UUID: Int] = [:]
    /// Bounded LRU+TTL cache of recently exited panes.
    private var exitedPanes: OMGControlExitedPaneCache
    /// Track panes already notified as closed to keep close notifications idempotent.
    private var closedPaneTokens: Set<UUID> = []

    init(
        opener: @escaping Opener = OMGControlEditorOpener.open,
        backend: OMGControlHostBackend = OMGControlLiveHostBackend.shared,
        tokenVerifier: TokenVerifier? = nil,
        sendQueueLimits: OMGControlSendQueueLimits = .default,
        exitedCacheCapacity: Int = 200,
        exitedCacheTTL: TimeInterval = 600,
        inspectorBridge: ExtensionInspectorBridge? = nil,
        tabDecorationProvider: ExtensionTabDecorationProvider = .shared,
        statusBridge: ExtensionStatusBridge = .shared,
        blockCoordinator: BlockCoordinator? = nil
    ) {
        self.opener = opener
        self.backend = backend
        self.tokenVerifier = tokenVerifier
        self.sendQueueLimits = sendQueueLimits
        self.server = OMGControlServer(sendQueueLimits: sendQueueLimits)
        self.exitedPanes = OMGControlExitedPaneCache(capacity: exitedCacheCapacity, ttl: exitedCacheTTL)
        let defaultRegistry = (NSApp?.delegate as? AppDelegate)?.inspectorRegistry ?? InspectorRegistry()
        self.inspectorBridge = inspectorBridge ?? ExtensionInspectorBridge(registry: defaultRegistry)
        self.tabDecorationProvider = tabDecorationProvider
        self.statusBridge = statusBridge
        self.blockCoordinator = blockCoordinator ?? BlockCoordinator(deckStore: .shared)
        self.keymapStore.eventEmitter = { [weak self] topic, data in
            self?.emitEvent(topic: topic, data: data)
        }
        self.blockCoordinator.onEvent = { [weak self] event in
            self?.notifyBlockEvent(event)
        }
        wireSlotCallbacks()
    }

    nonisolated static func configure(_ configuration: inout Ghostty.SurfaceConfiguration, pane: UUID) {
        configuration.environmentVariables[paneEnvironmentKey] = pane.uuidString
    }

    var waiterCount: Int { editorWaiters.count }
    var paneObserverCount: Int { paneObservers.values.reduce(0) { $0 + $1.count } }
    var eventSubscriberCount: Int { eventSubscribers.count }
    var v2SubscriptionCount: Int { sessions.values.reduce(0) { $0 + $1.subscriptions.count } }
    var activeSessionCount: Int { sessions.count }
    var pendingCancellableCount: Int { sessions.values.reduce(0) { $0 + $1.cancellableRequests.count } }
    var currentEventSeq: UInt64 { eventSeq }
    var exitedPaneCacheCount: Int { exitedPanes.count }

    func start(path: String = OMGControlSocketPath.path()) {
        do {
            try server.start(path: path) { [weak self] frame, connection in
                Task { @MainActor in self?.handle(frame, from: connection) }
            }
            if backend is OMGControlLiveHostBackend, eventBridge == nil {
                let bridge = OMGControlEventBridge(service: self)
                bridge.start()
                eventBridge = bridge
            }
        } catch OMGControlServer.Failure.alreadyListening {
            Self.logger.info("control socket is owned by another running instance")
        } catch {
            Self.logger.error("control socket unavailable: \(String(describing: error), privacy: .public)")
        }
    }

    func stop() {
        eventBridge?.stop()
        eventBridge = nil
        server.stop()
        for session in sessions.values {
            for (_, continuation) in session.pendingServerRequests {
                continuation.resume(throwing: OMGControlError.unavailable("Control server stopped"))
            }
            session.pendingServerRequests.removeAll()
            session.cancellableRequests.removeAll()
            session.subscriptions.removeAll()
        }
        sessions.removeAll()
        editorWaiters.removeAll()
        paneObservers.removeAll()
        eventSubscribers.removeAll()
        lastCommandExitCode.removeAll()
        exitedPanes.removeAll()
        closedPaneTokens.removeAll()
    }

    // MARK: - Lifecycle Hooks from Ghostty / TerminalController

    func notifyCommandFinished(paneID: UUID, exitCode: Int, durationNs: UInt64 = 0) {
        lastCommandExitCode[paneID] = exitCode
        let decoded = OMGControlCommandWrapper.decodeExitStatus(exitCode)
        let observers = paneObservers[paneID] ?? [:]
        for (_, handler) in observers {
            handler(.commandFinished(exitCode: decoded.exitCode, signal: decoded.signal))
        }
        let info = backend.paneInfo(id: paneID.uuidString, callerPane: nil, callerTab: nil)
        let tabID = info?.tabID
        let durationMs = Int64(durationNs / 1_000_000)
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "command_finished",
            paneID: paneID.uuidString,
            tabID: tabID,
            timestampMs: Self.nowMs(),
            exitCode: decoded.exitCode,
            signal: decoded.signal,
            title: nil,
            cwd: nil
        ))
        // Section 5.5: include `duration_ms`, never include command text.
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "exit_code": .int(decoded.exitCode),
            "duration_ms": .int(Int(clamping: durationMs)),
        ]
        if let tabID { data["tab_id"] = .string(tabID) }
        if let signal = decoded.signal { data["signal"] = .int(signal) }
        emitEvent(
            topic: .paneCommandFinished,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: info?.windowID,
            workspaceID: info?.workspaceID,
            data: .object(data)
        )
    }

    func notifyChildExited(
        paneID: UUID,
        exitCode: Int,
        runtimeMs: UInt64 = 0,
        surfaceView: Ghostty.SurfaceView? = nil
    ) {
        // On macOS, `/usr/bin/login` masks non-zero exit codes as 0. If our
        // command wrapper (or shell integration) already emitted OSC 133 D;<code>,
        // prefer that exact exit code when `exitCode == 0`.
        let effectiveRaw = (exitCode == 0 ? lastCommandExitCode.removeValue(forKey: paneID) : nil) ?? exitCode
        let decoded = OMGControlCommandWrapper.decodeExitStatus(effectiveRaw)

        let captured = backend.readPaneOutputIfAllowed(paneID: paneID, lines: nil, maxBytes: OMGControlProtocol.maximumReadBytes)
        let entry = OMGControlExitedPaneCache.Entry(
            paneID: paneID,
            exitCode: decoded.exitCode,
            signal: decoded.signal,
            exitedAt: Date(),
            capturedOutput: captured?.text,
            truncated: captured?.truncated ?? false
        )
        exitedPanes.record(entry)

        let observers = paneObservers[paneID] ?? [:]
        for (_, handler) in observers {
            handler(.childExited(
                exitCode: decoded.exitCode,
                signal: decoded.signal,
                capturedOutput: captured?.text,
                truncated: captured?.truncated ?? false
            ))
        }
        let info = backend.paneInfo(id: paneID.uuidString, callerPane: nil, callerTab: nil)
        let tabID = info?.tabID
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "child_exited",
            paneID: paneID.uuidString,
            tabID: tabID,
            timestampMs: Self.nowMs(),
            exitCode: decoded.exitCode,
            signal: decoded.signal,
            title: nil,
            cwd: nil
        ))
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "exit_code": .int(decoded.exitCode),
        ]
        if let tabID { data["tab_id"] = .string(tabID) }
        if let signal = decoded.signal { data["signal"] = .int(signal) }
        if runtimeMs > 0 { data["runtime_ms"] = .int(Int(clamping: runtimeMs)) }
        emitEvent(
            topic: .paneChildExited,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: info?.windowID,
            workspaceID: info?.workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneClosed(paneID: UUID) {
        guard closedPaneTokens.insert(paneID).inserted else { return }
        statusBridge.revoke(paneID: paneID)
        lastCommandExitCode.removeValue(forKey: paneID)
        let info = backend.paneInfo(id: paneID.uuidString, callerPane: nil, callerTab: nil)
        let observers = paneObservers.removeValue(forKey: paneID) ?? [:]
        for (_, handler) in observers {
            handler(.closed)
        }
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "closed",
            paneID: paneID.uuidString,
            tabID: info?.tabID,
            timestampMs: Self.nowMs(),
            exitCode: nil,
            signal: nil,
            title: nil,
            cwd: nil
        ))
        var data: [String: OMGControlJSON] = ["pane_id": .string(paneID.uuidString)]
        if let tabID = info?.tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneClosed,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: info?.tabID,
            windowID: info?.windowID,
            workspaceID: info?.workspaceID,
            data: .object(data)
        )
    }

    // MARK: - Section 5.5 Topic Notification Helpers

    func notifyPaneOpened(
        paneID: UUID,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil,
        title: String? = nil,
        cwd: String? = nil
    ) {
        closedPaneTokens.remove(paneID)
        var data: [String: OMGControlJSON] = ["pane_id": .string(paneID.uuidString)]
        if let tabID { data["tab_id"] = .string(tabID) }
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        if let title { data["title"] = .string(title) }
        if let cwd { data["cwd"] = .string(cwd) }
        emitEvent(
            topic: .paneOpened,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneFocused(
        paneID: UUID,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = ["pane_id": .string(paneID.uuidString)]
        if let tabID { data["tab_id"] = .string(tabID) }
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(
            topic: .paneFocused,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneTitleChanged(
        paneID: UUID,
        title: String,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "title": .string(title),
        ]
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneTitleChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneCwdChanged(
        paneID: UUID,
        cwd: String,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "cwd": .string(cwd),
        ]
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneCwdChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneBell(
        paneID: UUID,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = ["pane_id": .string(paneID.uuidString)]
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneBell,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneProgressChanged(
        paneID: UUID,
        state: String,
        progress: Int? = nil,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "state": .string(state),
        ]
        if let progress { data["progress"] = .int(progress) }
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneProgressChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneProcessChanged(
        paneID: UUID,
        processName: String?,
        pid: pid_t? = nil,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = ["pane_id": .string(paneID.uuidString)]
        if let processName { data["process"] = .string(processName) }
        if let pid { data["pid"] = .int(Int(pid)) }
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneProcessChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyPaneInputBlockedChanged(
        paneID: UUID,
        blocked: Bool,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "blocked": .bool(blocked),
        ]
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .paneInputBlockedChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyAgentActivityChanged(
        paneID: UUID,
        state: TabActivityState,
        attentionKind: TabAttentionKind? = nil,
        source: String? = nil,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil
    ) {
        var data: [String: OMGControlJSON] = [
            "pane_id": .string(paneID.uuidString),
            "state": .string(state.rawValue),
        ]
        if let attentionKind { data["attention_kind"] = .string(attentionKind.rawValue) }
        if let source { data["source"] = .string(source) }
        if let tabID { data["tab_id"] = .string(tabID) }
        emitEvent(
            topic: .agentActivityChanged,
            objectID: paneID.uuidString,
            paneID: paneID.uuidString,
            tabID: tabID,
            windowID: windowID,
            workspaceID: workspaceID,
            data: .object(data)
        )
    }

    func notifyTabCreated(tabID: String, windowID: String?, workspaceID: String?, title: String? = nil, index: Int? = nil) {
        var data: [String: OMGControlJSON] = ["tab_id": .string(tabID)]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        if let title { data["title"] = .string(title) }
        if let index { data["index"] = .int(index) }
        emitEvent(topic: .tabCreated, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyTabClosed(tabID: String, windowID: String?, workspaceID: String?) {
        if let uuid = UUID(uuidString: tabID) {
            inspectorBridge.revoke(tabID: uuid)
            tabDecorationProvider.revoke(tabID: uuid)
        }
        var data: [String: OMGControlJSON] = ["tab_id": .string(tabID)]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .tabClosed, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyTabSelected(tabID: String, windowID: String?, workspaceID: String?) {
        var data: [String: OMGControlJSON] = ["tab_id": .string(tabID)]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .tabSelected, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyTabTitleChanged(tabID: String, title: String, windowID: String?, workspaceID: String?) {
        var data: [String: OMGControlJSON] = [
            "tab_id": .string(tabID),
            "title": .string(title),
        ]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .tabTitleChanged, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyTabMoved(tabID: String, windowID: String?, workspaceID: String?, index: Int) {
        var data: [String: OMGControlJSON] = [
            "tab_id": .string(tabID),
            "index": .int(index),
        ]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .tabMoved, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyTabActivityChanged(tabID: String, state: TabActivityState, windowID: String? = nil, workspaceID: String? = nil) {
        var data: [String: OMGControlJSON] = [
            "tab_id": .string(tabID),
            "state": .string(state.rawValue),
        ]
        if let windowID { data["window_id"] = .string(windowID) }
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .tabActivityChanged, objectID: tabID, tabID: tabID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyWorkspaceCreated(workspaceID: String, name: String) {
        emitEvent(
            topic: .workspaceCreated,
            objectID: workspaceID,
            workspaceID: workspaceID,
            data: .object(["workspace_id": .string(workspaceID), "name": .string(name)])
        )
    }

    func notifyWorkspaceRenamed(workspaceID: String, name: String, previousName: String? = nil) {
        var data: [String: OMGControlJSON] = [
            "workspace_id": .string(workspaceID),
            "name": .string(name),
        ]
        if let previousName { data["previous_name"] = .string(previousName) }
        emitEvent(topic: .workspaceRenamed, objectID: workspaceID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyWorkspaceDeleted(workspaceID: String) {
        emitEvent(
            topic: .workspaceDeleted,
            objectID: workspaceID,
            workspaceID: workspaceID,
            data: .object(["workspace_id": .string(workspaceID)])
        )
    }

    func notifyWorkspaceSwitched(workspaceID: String, windowID: String? = nil, name: String? = nil) {
        var data: [String: OMGControlJSON] = ["workspace_id": .string(workspaceID)]
        if let windowID { data["window_id"] = .string(windowID) }
        if let name { data["name"] = .string(name) }
        emitEvent(topic: .workspaceSwitched, objectID: workspaceID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyWindowCreated(windowID: String, workspaceID: String? = nil, title: String? = nil) {
        var data: [String: OMGControlJSON] = ["window_id": .string(windowID)]
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        if let title { data["title"] = .string(title) }
        emitEvent(topic: .windowCreated, objectID: windowID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyWindowClosed(windowID: String) {
        emitEvent(
            topic: .windowClosed,
            objectID: windowID,
            windowID: windowID,
            data: .object(["window_id": .string(windowID)])
        )
    }

    func notifyWindowFocused(windowID: String, workspaceID: String? = nil) {
        var data: [String: OMGControlJSON] = ["window_id": .string(windowID)]
        if let workspaceID { data["workspace_id"] = .string(workspaceID) }
        emitEvent(topic: .windowFocused, objectID: windowID, windowID: windowID, workspaceID: workspaceID, data: .object(data))
    }

    func notifyLayerEvent(_ event: TabLayerEvent) {
        switch event {
        case .opened(let layer):
            var data: [String: OMGControlJSON] = [
                "layer_id": .string(layer.id.uuidString),
                "tab_id": .string(layer.tabID.uuidString),
                "bounds": .array(layer.bounds.asArray.map(OMGControlJSON.double)),
                "persist": .bool(layer.options.persist),
            ]
            if let key = layer.key { data["key"] = .string(key) }
            emitEvent(
                topic: .layerOpened,
                objectID: layer.id.uuidString,
                tabID: layer.tabID.uuidString,
                layerID: layer.id.uuidString,
                data: .object(data)
            )
        case .closed(let layerID, let tabID, let key, let detached):
            var data: [String: OMGControlJSON] = [
                "layer_id": .string(layerID.uuidString),
                "tab_id": .string(tabID.uuidString),
                "detached": .bool(detached),
            ]
            if let key { data["key"] = .string(key) }
            emitEvent(
                topic: .layerClosed,
                objectID: layerID.uuidString,
                tabID: tabID.uuidString,
                layerID: layerID.uuidString,
                data: .object(data)
            )
        case .focused(let layerID, let tabID, let blockID):
            var data: [String: OMGControlJSON] = [
                "layer_id": .string(layerID.uuidString),
                "tab_id": .string(tabID.uuidString),
            ]
            if let blockID { data["block_id"] = .string(blockID.uuidString) }
            emitEvent(
                topic: .layerFocused,
                objectID: layerID.uuidString,
                tabID: tabID.uuidString,
                layerID: layerID.uuidString,
                blockID: blockID?.uuidString,
                data: .object(data)
            )
        case .boundsChanged(let layerID, let tabID, let bounds):
            emitEvent(
                topic: .layerBoundsChanged,
                objectID: layerID.uuidString,
                tabID: tabID.uuidString,
                layerID: layerID.uuidString,
                data: .object([
                    "layer_id": .string(layerID.uuidString),
                    "tab_id": .string(tabID.uuidString),
                    "bounds": .array(bounds.asArray.map(OMGControlJSON.double)),
                ])
            )
        }
    }

    func notifyBlockEvent(_ event: OMGBlockEvent) {
        switch event {
        case .created(let descriptor):
            guard let data = try? OMGControlJSON.from(descriptor) else { return }
            emitEvent(
                topic: .blockCreated,
                objectID: descriptor.id,
                tabID: descriptor.container.tabID,
                layerID: descriptor.container.layerID,
                blockID: descriptor.id,
                data: data
            )
        case .closed(let blockID, let flavor, let container):
            guard let containerJSON = try? OMGControlJSON.from(container) else { return }
            emitEvent(
                topic: .blockClosed,
                objectID: blockID,
                tabID: container.tabID,
                layerID: container.layerID,
                blockID: blockID,
                data: .object([
                    "block_id": .string(blockID),
                    "flavor": .string(flavor.rawValue),
                    "container": containerJSON,
                ])
            )
        case .moved(let blockID, let flavor, let from, let to):
            guard let fromJSON = try? OMGControlJSON.from(from),
                  let toJSON = try? OMGControlJSON.from(to) else { return }
            emitEvent(
                topic: .blockMoved,
                objectID: blockID,
                tabID: to.tabID,
                layerID: to.layerID,
                blockID: blockID,
                data: .object([
                    "block_id": .string(blockID),
                    "flavor": .string(flavor.rawValue),
                    "from": fromJSON,
                    "to": toJSON,
                ])
            )
        }
    }

    /// Emits any registered Section 5.5 event topic to matching v2 subscribers,
    /// performing JSON encoding on a background queue so MainActor only fans out once.
    func emitEvent(
        topic: OMGControlEventTopic,
        objectID: String? = nil,
        paneID: String? = nil,
        tabID: String? = nil,
        windowID: String? = nil,
        workspaceID: String? = nil,
        layerID: String? = nil,
        blockID: String? = nil,
        data: OMGControlJSON
    ) {
        eventSeq &+= 1
        let seq = eventSeq
        let tsMs = Self.nowMs()

        var targets: [(subscriptionID: String, connection: OMGControlConnection)] = []
        for session in sessions.values {
            for subscription in session.subscriptions.values {
                guard subscription.topics.contains(topic) else { continue }
                if let filter = subscription.filter,
                   !filter.matches(
                       paneID: paneID,
                       tabID: tabID,
                       windowID: windowID,
                       workspaceID: workspaceID,
                       layerID: layerID,
                       blockID: blockID
                   ) {
                    continue
                }
                targets.append((subscription.id, subscription.connection))
            }
        }
        guard !targets.isEmpty else { return }

        let coalesceObjectID = topic.isCoalesceable ? objectID : nil
        eventEncodingQueue.async {
            for target in targets {
                let params = OMGControlEventNotificationParams(
                    subscription: target.subscriptionID,
                    seq: seq,
                    topic: topic.rawValue,
                    tsMs: tsMs,
                    data: data
                )
                guard let encodedParams = try? OMGControlJSON.from(params),
                      let frame = try? OMGControlNotification(method: "event", params: encodedParams).frame() else {
                    continue
                }
                let coalesceKey = coalesceObjectID.map {
                    OMGControlSendQueue.CoalesceKey(
                        subscription: target.subscriptionID,
                        topic: topic.rawValue,
                        objectID: $0
                    )
                }
                target.connection.sendEvent(
                    frame,
                    subscription: target.subscriptionID,
                    seq: seq,
                    coalesceKey: coalesceKey
                )
            }
        }
    }

    // MARK: - Session Management

    private func session(for connection: OMGControlConnection) -> ConnectionSession {
        let key = ObjectIdentifier(connection)
        if let existing = sessions[key] { return existing }
        let created = ConnectionSession(connection: connection)
        sessions[key] = created
        connection.onClose { [weak self] in
            Task { @MainActor in
                self?.cleanupSession(for: key)
            }
        }
        return created
    }

    private func cleanupSession(for key: ObjectIdentifier) {
        guard let session = sessions.removeValue(forKey: key) else { return }
        session.subscriptions.removeAll()
        let cancels = session.cancellableRequests.values
        session.cancellableRequests.removeAll()
        for cancel in cancels { cancel() }
        let pending = session.pendingServerRequests.values
        session.pendingServerRequests.removeAll()
        for continuation in pending {
            continuation.resume(throwing: OMGControlError.unavailable("Client disconnected"))
        }
        actionRegistry.revokeActions(for: key)
        keymapStore.revoke(for: key)
        inspectorBridge.revoke(connectionID: key)
        tabDecorationProvider.revoke(connectionID: key)
        statusBridge.revoke(connectionID: key)
        revokeNonPersistentLayers(for: key)
        uiPromptCoordinator.cancelAll(for: key)
        luaSupervisor?.handleConnectionClosed(key)
        pluginSupervisor?.handleConnectionClosed(key)
    }

    /// Sends an async `keybinding.invoke` JSON-RPC 2.0 notification to the owning v2 connection.
    func sendKeybindingInvoke(
        callbackID: String,
        ownerConnectionID: ObjectIdentifier,
        key: String,
        ctx: OMGControlActionContext
    ) {
        guard let ownerSession = sessions[ownerConnectionID],
              ownerSession.protocolVersion >= OMGControlProtocol.protocolVersionV2 else {
            return
        }
        let payload = OMGControlKeybindingInvokeParams(
            callbackID: callbackID,
            key: key,
            ctx: ctx
        )
        guard let params = try? OMGControlJSON.from(payload) else { return }
        let notification = OMGControlNotification(method: "keybinding.invoke", params: params)
        guard let frame = try? notification.frame() else { return }
        ownerSession.connection.send(frame)
    }

    /// Sends a bidirectional server->client JSON-RPC request to a v2 connection
    /// that advertised the `"server_requests"` feature.
    func sendServerRequest(
        method: String,
        params: OMGControlJSON? = nil,
        to connection: OMGControlConnection
    ) async throws -> OMGControlResponse {
        let connSession = session(for: connection)
        guard connSession.protocolVersion >= OMGControlProtocol.protocolVersionV2,
              connSession.features.contains("server_requests") else {
            throw OMGControlError.unsupported("Connection does not support server requests")
        }
        let reqID = OMGControlID.number(connSession.nextServerRequestID)
        connSession.nextServerRequestID += 1
        let request = OMGControlRequest(id: reqID, method: method, params: params)
        let frame = try request.frame()
        return try await withCheckedThrowingContinuation { continuation in
            connSession.pendingServerRequests[reqID] = continuation
            connection.send(frame)
        }
    }

    // MARK: - Frame Dispatch

    func handle(_ frame: Data, from connection: OMGControlConnection) {
        let connSession = session(for: connection)
        let incoming: OMGControlIncomingFrame
        switch OMGControlFrame.decode(frame) {
        case .failure(let response):
            connection.send(response.frame())
            return
        case .success(let value):
            incoming = value
        }

        switch incoming {
        case .notification(let notification):
            handleNotification(notification, session: connSession)
            return

        case .response(let response):
            if let id = response.id,
               let continuation = connSession.pendingServerRequests.removeValue(forKey: id) {
                continuation.resume(returning: response)
            }
            return

        case .request(let request):
            guard let method = request.typedMethod else {
                connection.send(OMGControlResponse.failure(request.id, .methodNotFound(request.method)).frame())
                return
            }

            if let denial = checkCapability(for: method, session: connSession) {
                connection.send(OMGControlResponse.failure(request.id, denial).frame())
                return
            }

            // Keep `openChain` exclusively for `editor.open` / `viewer.open` so slow
            // file loads never block terminal automation RPCs.
            if method == .editorOpen || method == .viewerOpen {
                auditPluginWriteIfNeeded(
                    method: method,
                    target: request.params?["path"].flatMap { if case .string(let s) = $0 { return s } else { return nil } },
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: connSession
                )
                handleEditorOrViewerOpen(method: method, request: request, connection: connection)
                return
            }

            // All other RPCs run independently.
            Task { @MainActor [weak self] in
                await self?.dispatch(method: method, request: request, connection: connection, session: connSession)
            }
        }
    }

    private func handleNotification(_ notification: OMGControlNotification, session: ConnectionSession) {
        guard notification.method == "$/cancel" else { return }
        guard let params = try? notification.params.decode(OMGControlCancelParams.self) else { return }
        if let cancel = session.cancellableRequests.removeValue(forKey: params.id) {
            cancel()
        }
    }

    private func checkCapability(
        for method: OMGControlProtocol.Method,
        session: ConnectionSession
    ) -> OMGControlError? {
        guard session.protocolVersion >= OMGControlProtocol.protocolVersionV2 else { return nil }
        guard let required = OMGControlAPICatalog.requiredCapability(for: method) else { return nil }
        guard session.grantedCapabilities.contains(required) else {
            let data = try? OMGControlJSON.from(["required_capability": required.rawValue, "method": method.rawValue])
            return .capabilityDenied(
                "Method `\(method.rawValue)` requires capability `\(required.rawValue)`",
                data: data
            )
        }
        return nil
    }

    private func checkExtraCapability(
        _ capability: OMGControlCapability,
        method: OMGControlProtocol.Method,
        session: ConnectionSession
    ) throws {
        guard session.protocolVersion >= OMGControlProtocol.protocolVersionV2 else { return }
        guard session.grantedCapabilities.contains(capability) else {
            let data = try? OMGControlJSON.from(["required_capability": capability.rawValue, "method": method.rawValue])
            throw OMGControlError.capabilityDenied(
                "Method `\(method.rawValue)` requires capability `\(capability.rawValue)`",
                data: data
            )
        }
    }

    private func auditPluginWriteIfNeeded(
        method: OMGControlProtocol.Method,
        target: String?,
        payloadBytes: Int,
        session: ConnectionSession
    ) {
        guard case .plugin(let pluginID) = session.principal else { return }
        pluginAuditLogger.log(
            pluginID: pluginID,
            method: method.rawValue,
            target: target,
            payloadBytes: payloadBytes
        )
    }

    private func encodedPayloadByteLength(_ params: OMGControlJSON?) -> Int {
        guard let params, let data = try? JSONEncoder().encode(params) else { return 0 }
        return data.count
    }

    private func paneSendPayloadBytes(_ params: OMGControlPaneSendParams) -> Int {
        var total = params.text?.utf8.count ?? 0
        if let keys = params.keys {
            total += keys.reduce(0) { $0 + $1.utf8.count }
        }
        if params.enter == true {
            total += 1
        }
        return total
    }

    private func upgradeClosedPaneError(_ error: OMGControlError, targetPaneID: String?) -> OMGControlError {
        guard error.code == -32_001,
              let targetPaneID,
              let uuid = UUID(uuidString: targetPaneID),
              closedPaneTokens.contains(uuid) else {
            return error
        }
        return .paneClosed("Pane `\(targetPaneID)` was closed")
    }

    private func handleEditorOrViewerOpen(
        method: OMGControlProtocol.Method,
        request: OMGControlRequest,
        connection: OMGControlConnection
    ) {
        let open: OMGControlOpenRequest
        do {
            let params = try request.decodeParams(OMGControlOpenParams.self)
            open = try OMGControlOpenRequest(method: method, params: params)
        } catch {
            let failure = error as? OMGControlError ?? .invalidParams("Invalid parameters")
            connection.send(OMGControlResponse.failure(request.id, failure).frame())
            return
        }
        let previous = openChain
        openChain = Task { [weak self] in
            await previous?.value
            await self?.performOpen(open, id: request.id, connection: connection)
        }
    }

    private func dispatch(
        method: OMGControlProtocol.Method,
        request: OMGControlRequest,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) async {
        do {
            switch method {
            case .ping:
                let result = OMGControlPingResult(
                    ok: true,
                    protocolVersion: session.protocolVersion,
                    channel: OMGApplicationEnvironment.channel(),
                    pid: getpid()
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .doctor:
                let versions = backend.appVersionInfo()
                let workspaces = backend.listWorkspaces()
                let windows = backend.listWindows(workspace: nil, allWorkspaces: true)
                let tabs = backend.listTabs(window: nil, workspace: nil, allWorkspaces: true)
                let panes = backend.listPanes(tab: nil, window: nil, workspace: nil, allWorkspaces: true)
                let result = OMGControlDoctorResult(
                    ok: true,
                    protocolVersion: session.protocolVersion,
                    channel: OMGApplicationEnvironment.channel(),
                    appVersion: versions.appVersion,
                    ghosttyVersion: versions.ghosttyVersion,
                    buildMode: versions.buildMode,
                    pid: getpid(),
                    socketPath: server.listeningPath ?? OMGControlSocketPath.path(),
                    workspaceCount: workspaces.count,
                    windowCount: windows.count,
                    tabCount: tabs.count,
                    paneCount: panes.count,
                    activeConnections: server.activeConnectionCount
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .clientHello:
                let params = try request.decodeParams(OMGControlClientHelloParams.self)
                let result = try handleClientHello(params: params, connection: connection, session: session)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .clientReady:
                guard session.protocolVersion >= OMGControlProtocol.protocolVersionV2 else {
                    throw OMGControlError.protocolMismatch("`client.ready` requires a v2 handshake")
                }
                let params = try request.decodeParams(OMGControlClientReadyParams.self)
                try luaSupervisor?.handleClientReady(
                    generation: params.generation,
                    connectionID: ObjectIdentifier(connection)
                )
                try pluginSupervisor?.handleClientReady(
                    generation: params.generation,
                    connectionID: ObjectIdentifier(connection)
                )
                session.isReady = true
                session.generation = params.generation
                let result = OMGControlClientReadyResult(ok: true, generation: params.generation)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .clientBye:
                _ = try? request.decodeParams(OMGControlClientByeParams.self)
                let result = OMGControlClientByeResult(ok: true)
                connection.send(OMGControlResponse.success(request.id, result).frame())
                cleanupSession(for: ObjectIdentifier(connection))
                connection.closeAfterFlush()

            case .apiList:
                let params = try request.decodeParams(OMGControlAPIListParams.self)
                let result = OMGControlAPICatalog.list(family: params.family)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .apiDescribe:
                let params = try request.decodeParams(OMGControlAPIDescribeParams.self)
                guard let name = params.name ?? params.method ?? params.topic, !name.isEmpty else {
                    throw OMGControlError.invalidParams("`name` is required")
                }
                guard let result = OMGControlAPICatalog.describe(name: name) else {
                    throw OMGControlError.notFound("API item `\(name)` not found")
                }
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .eventsSubscribe:
                let params = try request.decodeParams(OMGControlEventsSubscribeParams.self)
                let result = try handleEventsSubscribe(params: params, connection: connection, session: session)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .eventsUnsubscribe:
                let params = try request.decodeParams(OMGControlEventsUnsubscribeParams.self)
                guard session.subscriptions.removeValue(forKey: params.subscription) != nil else {
                    throw OMGControlError.notFound("Subscription `\(params.subscription)` not found")
                }
                let result = OMGControlEventsUnsubscribeResult(unsubscribed: true, subscription: params.subscription)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .eventsSnapshot:
                let params = try request.decodeParams(OMGControlEventsSnapshotParams.self)
                let snapshot = buildTopologySnapshot(filter: params.filter)
                let result = OMGControlEventsSnapshotResult(seq: eventSeq, snapshot: snapshot)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .workspaceList:
                let workspaces = backend.listWorkspaces()
                connection.send(OMGControlResponse.success(request.id, ["workspaces": workspaces]).frame())

            case .workspaceSwitch:
                let params = try request.decodeParams(OMGControlWorkspaceSwitchParams.self)
                let ws = try backend.switchWorkspace(params.workspace)
                auditPluginWriteIfNeeded(
                    method: .workspaceSwitch,
                    target: ws.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["workspace": ws]).frame())

            case .workspaceNew:
                let params = try request.decodeParams(OMGControlWorkspaceNewParams.self)
                let ws = try backend.newWorkspace(name: params.name, switchToNew: params.switch ?? true)
                auditPluginWriteIfNeeded(
                    method: .workspaceNew,
                    target: ws.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["workspace": ws]).frame())

            case .windowList:
                let params = try request.decodeParams(OMGControlWindowListParams.self)
                let windows = backend.listWindows(workspace: params.workspace, allWorkspaces: params.allWorkspaces ?? false)
                connection.send(OMGControlResponse.success(request.id, ["windows": windows]).frame())

            case .windowNew:
                let params = try request.decodeParams(OMGControlWindowNewParams.self)
                let created = try backend.newWindow(params)
                auditPluginWriteIfNeeded(
                    method: .windowNew,
                    target: created.window.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let window: OMGControlWindowInfo
                    let tab: OMGControlTabInfo
                    let pane: OMGControlPaneInfo
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(window: created.window, tab: created.tab, pane: created.pane)
                ).frame())

            case .windowFocus:
                let params = try request.decodeParams(OMGControlWindowTargetParams.self)
                let win = try backend.focusWindow(params)
                auditPluginWriteIfNeeded(
                    method: .windowFocus,
                    target: win.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["window": win]).frame())

            case .windowClose:
                let params = try request.decodeParams(OMGControlWindowTargetParams.self)
                let id = try backend.closeWindow(params)
                auditPluginWriteIfNeeded(
                    method: .windowClose,
                    target: id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let closed: Bool
                    let windowID: String
                    enum CodingKeys: String, CodingKey {
                        case closed
                        case windowID = "window_id"
                    }
                }
                connection.send(OMGControlResponse.success(request.id, ResultPayload(closed: true, windowID: id)).frame())

            case .tabList:
                let params = try request.decodeParams(OMGControlTabListParams.self)
                let tabs = backend.listTabs(
                    window: params.window,
                    workspace: params.workspace,
                    allWorkspaces: params.allWorkspaces ?? false
                )
                connection.send(OMGControlResponse.success(request.id, ["tabs": tabs]).frame())

            case .tabNew:
                let params = try request.decodeParams(OMGControlTabNewParams.self)
                let created = try backend.newTab(params)
                auditPluginWriteIfNeeded(
                    method: .tabNew,
                    target: created.tab.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let tab: OMGControlTabInfo
                    let pane: OMGControlPaneInfo
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(tab: created.tab, pane: created.pane)
                ).frame())

            case .tabFocus:
                let params = try request.decodeParams(OMGControlTabTargetParams.self)
                guard let tabID = params.tab, !tabID.isEmpty else {
                    throw OMGControlError.invalidParams("`tab` is required")
                }
                let tab = try backend.focusTab(id: tabID)
                auditPluginWriteIfNeeded(
                    method: .tabFocus,
                    target: tab.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["tab": tab]).frame())

            case .tabClose:
                let params = try request.decodeParams(OMGControlTabTargetParams.self)
                let id = try backend.closeTab(params)
                auditPluginWriteIfNeeded(
                    method: .tabClose,
                    target: id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let closed: Bool
                    let tabID: String
                    enum CodingKeys: String, CodingKey {
                        case closed
                        case tabID = "tab_id"
                    }
                }
                connection.send(OMGControlResponse.success(request.id, ResultPayload(closed: true, tabID: id)).frame())

            case .paneList:
                let params = try request.decodeParams(OMGControlPaneListParams.self)
                let panes = backend.listPanes(
                    tab: params.tab,
                    window: params.window,
                    workspace: params.workspace,
                    allWorkspaces: params.allWorkspaces ?? false
                )
                connection.send(OMGControlResponse.success(request.id, ["panes": panes]).frame())

            case .paneSplit:
                let params = try request.decodeParams(OMGControlPaneSplitParams.self)
                let created: (pane: OMGControlPaneInfo, tabID: String, windowID: String?)
                do {
                    created = try backend.splitPane(params, waitAfterCommand: false)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: params.pane)
                }
                auditPluginWriteIfNeeded(
                    method: .paneSplit,
                    target: created.pane.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let pane: OMGControlPaneInfo
                    let tabID: String
                    let windowID: String?
                    enum CodingKeys: String, CodingKey {
                        case pane
                        case tabID = "tab_id"
                        case windowID = "window_id"
                    }
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(pane: created.pane, tabID: created.tabID, windowID: created.windowID)
                ).frame())

            case .paneFocus:
                let params = try request.decodeParams(OMGControlPaneTargetParams.self)
                guard let paneID = params.pane, !paneID.isEmpty else {
                    throw OMGControlError.invalidParams("`pane` is required")
                }
                let pane: OMGControlPaneInfo
                do {
                    pane = try backend.focusPane(id: paneID)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: paneID)
                }
                auditPluginWriteIfNeeded(
                    method: .paneFocus,
                    target: pane.id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["pane": pane]).frame())

            case .paneClose:
                let params = try request.decodeParams(OMGControlPaneTargetParams.self)
                let id: String
                do {
                    id = try backend.closePane(params)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: params.pane)
                }
                auditPluginWriteIfNeeded(
                    method: .paneClose,
                    target: id,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let closed: Bool
                    let paneID: String
                    enum CodingKeys: String, CodingKey {
                        case closed
                        case paneID = "pane_id"
                    }
                }
                connection.send(OMGControlResponse.success(request.id, ResultPayload(closed: true, paneID: id)).frame())

            case .paneZoom:
                let params = try request.decodeParams(OMGControlPaneZoomParams.self)
                let zoomed: (paneID: String, isZoomed: Bool)
                do {
                    zoomed = try backend.zoomPane(params)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: params.pane)
                }
                auditPluginWriteIfNeeded(
                    method: .paneZoom,
                    target: zoomed.paneID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                struct ResultPayload: Encodable {
                    let paneID: String
                    let isZoomed: Bool
                    enum CodingKeys: String, CodingKey {
                        case paneID = "pane_id"
                        case isZoomed = "is_zoomed"
                    }
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(paneID: zoomed.paneID, isZoomed: zoomed.isZoomed)
                ).frame())

            case .paneSend:
                let params = try request.decodeParams(OMGControlPaneSendParams.self)
                let payloadBytes = paneSendPayloadBytes(params)
                if case .plugin(let pluginID) = session.principal {
                    let target = params.pane ?? params.callerPane ?? "focused"
                    let confirmed = await pluginAuthorizationStore.confirmPaneWrite(
                        pluginID: pluginID,
                        targetPaneID: target,
                        payloadByteLength: payloadBytes
                    )
                    guard confirmed else {
                        throw OMGControlError.capabilityDenied(
                            "User denied pane.write confirmation for plugin `\(pluginID)`"
                        )
                    }
                }
                let sent: (paneID: String, sentBytes: Int)
                do {
                    sent = try backend.sendToPane(params)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: params.pane)
                }
                auditPluginWriteIfNeeded(
                    method: .paneSend,
                    target: sent.paneID,
                    payloadBytes: sent.sentBytes,
                    session: session
                )
                struct ResultPayload: Encodable {
                    let paneID: String
                    let sentBytes: Int
                    enum CodingKeys: String, CodingKey {
                        case paneID = "pane_id"
                        case sentBytes = "sent_bytes"
                    }
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(paneID: sent.paneID, sentBytes: sent.sentBytes)
                ).frame())

            case .paneRead:
                let params = try request.decodeParams(OMGControlPaneReadParams.self)
                let result: OMGControlPaneReadResult
                do {
                    result = try backend.readPane(params)
                } catch let error as OMGControlError {
                    throw upgradeClosedPaneError(error, targetPaneID: params.pane)
                }
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .paneWait:
                let params = try request.decodeParams(OMGControlPaneWaitParams.self)
                if params.output == true {
                    try checkExtraCapability(.paneRead, method: .paneWait, session: session)
                }
                try handlePaneWait(params: params, id: request.id, connection: connection, session: session)

            case .paneEvents:
                let params = try request.decodeParams(OMGControlPaneEventsParams.self)
                try handlePaneEvents(params: params, id: request.id, connection: connection)

            case .run:
                let params = try request.decodeParams(OMGControlRunParams.self)
                if params.output == true {
                    try checkExtraCapability(.paneRead, method: .run, session: session)
                }
                auditPluginWriteIfNeeded(
                    method: .run,
                    target: params.pane ?? params.window ?? params.workspace ?? "run",
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                try handleRun(params: params, id: request.id, connection: connection, session: session)

            case .quickTerminalToggle:
                let visible = try backend.quickTerminal(action: .toggle)
                auditPluginWriteIfNeeded(
                    method: .quickTerminalToggle,
                    target: "quick_terminal",
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .quickTerminalShow:
                let visible = try backend.quickTerminal(action: .show)
                auditPluginWriteIfNeeded(
                    method: .quickTerminalShow,
                    target: "quick_terminal",
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .quickTerminalHide:
                let visible = try backend.quickTerminal(action: .hide)
                auditPluginWriteIfNeeded(
                    method: .quickTerminalHide,
                    target: "quick_terminal",
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .editorOpen, .viewerOpen:
                break

            case .actionRegister:
                let params = try request.decodeParams(OMGControlActionRegisterParams.self)
                let connID = ObjectIdentifier(connection)
                let staged = (luaSupervisor?.isPendingConnection(connID) ?? false)
                    || (pluginSupervisor?.isPendingConnection(connID) ?? false)
                let entry = try actionRegistry.register(
                    params: params,
                    principal: session.principal,
                    ownerConnectionID: connID,
                    staged: staged
                )
                struct ResultPayload: Encodable {
                    let registered: Bool
                    let action: OMGControlActionInfo
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(registered: true, action: entry.wireInfo)
                ).frame())

            case .actionUnregister:
                let params = try request.decodeParams(OMGControlActionUnregisterParams.self)
                let removed = try actionRegistry.unregister(
                    name: params.name,
                    principal: session.principal,
                    ownerConnectionID: ObjectIdentifier(connection)
                )
                struct ResultPayload: Encodable {
                    let unregistered: Bool
                    let name: String
                }
                connection.send(OMGControlResponse.success(
                    request.id,
                    ResultPayload(unregistered: removed, name: params.name)
                ).frame())

            case .actionList:
                let params = try request.decodeParams(OMGControlActionListParams.self)
                let actions = actionRegistry.list(
                    category: params.category,
                    paletteOnly: params.paletteOnly ?? false,
                    includeBuiltIn: params.includeBuiltIn ?? true
                ).map(\.wireInfo)
                connection.send(OMGControlResponse.success(request.id, ["actions": actions]).frame())

            case .actionInvoke:
                let params = try request.decodeParams(OMGControlActionInvokeParams.self)
                let result = try await invokeAction(
                    named: params.name,
                    args: params.args,
                    ctx: params.ctx
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .uiPick:
                let params = try request.decodeParams(OMGControlUIPickParams.self)
                handleUIPick(params: params, id: request.id, connection: connection, session: session)

            case .uiInput:
                let params = try request.decodeParams(OMGControlUIInputParams.self)
                handleUIInput(params: params, id: request.id, connection: connection, session: session)

            case .uiNotify:
                let params = try request.decodeParams(OMGControlUINotifyParams.self)
                let ownerKey = "\(session.principal.descriptionString):\(ObjectIdentifier(connection).hashValue)"
                let result = try await uiPromptCoordinator.notify(params: params, ownerKey: ownerKey)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .configReload:
                guard case .user = session.principal else {
                    throw OMGControlError.capabilityDenied("Only the user principal may reload configuration")
                }
                let result = try await reloadLuaConfig()
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .configStatus:
                let status = currentLuaConfigStatus()
                connection.send(OMGControlResponse.success(request.id, status).frame())

            case .settingsGet:
                let result = try handleSettingsGet(params: request.params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .keymapApply:
                guard case .user = session.principal else {
                    throw OMGControlError.capabilityDenied("Only the user principal may bind keys")
                }
                let params = try request.decodeParams(OMGControlKeymapApplyParams.self)
                let connID = ObjectIdentifier(connection)
                let staged = luaSupervisor?.isPendingConnection(connID) ?? false
                let result = keymapStore.apply(
                    params: params,
                    ownerConnectionID: connID,
                    staged: staged
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .keymapList:
                let params = try request.decodeParams(OMGControlKeymapListParams.self)
                let result = keymapStore.list(params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .keymapCheck:
                let params = try request.decodeParams(OMGControlKeymapCheckParams.self)
                let result = keymapStore.check(params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .modeEnter:
                let params = try request.decodeParams(OMGControlModeEnterParams.self)
                let result = try keymapStore.enterMode(name: params.name, once: params.once ?? false)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .modeExit:
                let params = try request.decodeParams(OMGControlModeExitParams.self)
                let result = keymapStore.exitMode(all: params.all ?? false)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotInspectorRegister:
                let params = try request.decodeParams(OMGControlSlotInspectorRegisterParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotInspectorRegister(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotInspectorUnregister:
                let params = try request.decodeParams(OMGControlSlotInspectorUnregisterParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotInspectorUnregister(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotInspectorUpdate:
                let params = try request.decodeParams(OMGControlSlotInspectorUpdateParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotInspectorUpdate(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotTabDecorate:
                let params = try request.decodeParams(OMGControlSlotTabDecorateParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotTabDecorate(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotTabClear:
                let params = try request.decodeParams(OMGControlSlotTabClearParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotTabClear(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotTabMenu:
                let params = try request.decodeParams(OMGControlSlotTabMenuParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotTabMenu(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotStatusSet:
                let params = try request.decodeParams(OMGControlSlotStatusSetParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotStatusSet(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .slotStatusClear:
                let params = try request.decodeParams(OMGControlSlotStatusClearParams.self)
                let owner = ExtensionSlotOwner.from(
                    principal: session.principal,
                    connectionID: ObjectIdentifier(connection)
                )
                let result = try handleSlotStatusClear(owner: owner, params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .quickInputInsert:
                let params = try request.decodeParams(OMGControlQuickInputInsertParams.self)
                let result = try handleQuickInputInsert(params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerOpen:
                let params = try request.decodeParams(OMGControlLayerOpenParams.self)
                let result = try handleLayerOpen(params: params, session: session, connectionID: ObjectIdentifier(connection))
                let layerTarget: String? = if case .string(let id) = result["id"] { id } else { params.key ?? params.tabID }
                auditPluginWriteIfNeeded(
                    method: .layerOpen,
                    target: layerTarget,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerClose:
                let params = try request.decodeParams(OMGControlLayerCloseParams.self)
                let result = try handleLayerClose(params: params)
                auditPluginWriteIfNeeded(
                    method: .layerClose,
                    target: params.layerID ?? params.key ?? params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerUpdate:
                let params = try request.decodeParams(OMGControlLayerUpdateParams.self)
                let result = try handleLayerUpdate(params: params, session: session)
                auditPluginWriteIfNeeded(
                    method: .layerUpdate,
                    target: params.layerID ?? params.key ?? params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerRaise:
                let params = try request.decodeParams(OMGControlLayerTargetParams.self)
                let result = try handleLayerRaise(params: params)
                auditPluginWriteIfNeeded(
                    method: .layerRaise,
                    target: params.layerID ?? params.key ?? params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerLower:
                let params = try request.decodeParams(OMGControlLayerTargetParams.self)
                let result = try handleLayerLower(params: params)
                auditPluginWriteIfNeeded(
                    method: .layerLower,
                    target: params.layerID ?? params.key ?? params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerFocus:
                let params = try request.decodeParams(OMGControlLayerFocusParams.self)
                let result = try handleLayerFocus(params: params)
                auditPluginWriteIfNeeded(
                    method: .layerFocus,
                    target: params.layerID ?? params.key ?? params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .layerList:
                let params = try request.decodeParams(OMGControlLayerListParams.self)
                let result = try handleLayerList(params: params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .sessionList:
                let params = try request.decodeParams(OMGControlSessionListParams.self)
                let sessions = try backend.listOmgdSessions(params)
                let result = try OMGControlJSON.from(OMGControlSessionListResult(sessions: sessions))
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .sessionAttach:
                let params = try request.decodeParams(OMGControlSessionAttachParams.self)
                let result = try backend.attachOmgdSession(
                    params,
                    owner: session.principal.descriptionString,
                    ownerConnectionID: ObjectIdentifier(connection)
                )
                auditPluginWriteIfNeeded(
                    method: .sessionAttach,
                    target: params.sessionID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .sessionTerminate:
                let params = try request.decodeParams(OMGControlSessionTerminateParams.self)
                let terminated = try backend.terminateOmgdSession(params)
                auditPluginWriteIfNeeded(
                    method: .sessionTerminate,
                    target: params.sessionID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result = try OMGControlJSON.from(terminated)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockList:
                let params = try request.decodeParams(OMGControlBlockListParams.self)
                let blocks = blockCoordinator.listBlocks(
                    params: params,
                    backend: backend,
                    controllers: backend.allLiveControllers(),
                    fallbackLayerStacks: fallbackLayerStacksByTab
                )
                let result = try OMGControlJSON.from(OMGControlBlockListResult(blocks: blocks))
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockDescribe:
                let params = try request.decodeParams(OMGControlBlockDescribeParams.self)
                let descriptor = try blockCoordinator.describeBlock(
                    blockID: params.blockID,
                    backend: backend,
                    controllers: backend.allLiveControllers(),
                    fallbackLayerStacks: fallbackLayerStacksByTab
                )
                let result = try OMGControlJSON.from(descriptor)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockCall:
                let params = try request.decodeParams(OMGControlBlockCallParams.self)
                if params.method == "send", case .plugin(let pluginID) = session.principal {
                    try checkExtraCapability(.paneWrite, method: .blockCall, session: session)
                    let payloadBytes = encodedPayloadByteLength(params.params)
                    let confirmed = await pluginAuthorizationStore.confirmPaneWrite(
                        pluginID: pluginID,
                        targetPaneID: params.blockID,
                        payloadByteLength: payloadBytes
                    )
                    guard confirmed else {
                        throw OMGControlError.capabilityDenied(
                            "User denied pane.write confirmation for plugin `\(pluginID)`"
                        )
                    }
                }
                let callResult = try blockCoordinator.callBlock(
                    params: params,
                    backend: backend,
                    controllers: backend.allLiveControllers(),
                    fallbackLayerStacks: fallbackLayerStacksByTab,
                    checkCapability: { capability in
                        if session.protocolVersion >= OMGControlProtocol.protocolVersionV2,
                           !session.grantedCapabilities.contains(capability) {
                            throw OMGControlError.capabilityDenied(
                                "block.call `\(params.method)` requires capability `\(capability.rawValue)`"
                            )
                        }
                    }
                )
                if params.method == "send" {
                    let sentBytes: Int = if case .int(let n) = callResult.result["sent_bytes"] {
                        n
                    } else {
                        encodedPayloadByteLength(params.params)
                    }
                    auditPluginWriteIfNeeded(
                        method: .blockCall,
                        target: params.blockID,
                        payloadBytes: sentBytes,
                        session: session
                    )
                }
                let result = try OMGControlJSON.from(callResult)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockMove:
                let params = try request.decodeParams(OMGControlBlockMoveParams.self)
                let moved = try blockCoordinator.moveBlock(
                    params: params,
                    backend: backend,
                    controllers: backend.allLiveControllers(),
                    fallbackLayerStacks: fallbackLayerStacksByTab
                )
                auditPluginWriteIfNeeded(
                    method: .blockMove,
                    target: params.blockID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result = try OMGControlJSON.from(moved)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockFloat:
                try checkExtraCapability(.topologyWrite, method: .blockFloat, session: session)
                let params = try request.decodeParams(OMGControlBlockFloatParams.self)
                let floated = try blockCoordinator.floatBlock(
                    params: params,
                    controllers: backend.allLiveControllers(),
                    owner: session.principal.descriptionString,
                    ownerConnectionID: ObjectIdentifier(connection)
                )
                auditPluginWriteIfNeeded(
                    method: .blockFloat,
                    target: params.blockID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result = try OMGControlJSON.from(floated)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .blockDock:
                let params = try request.decodeParams(OMGControlBlockDockParams.self)
                let docked = try blockCoordinator.dockBlock(
                    params: params,
                    controllers: backend.allLiveControllers()
                )
                auditPluginWriteIfNeeded(
                    method: .blockDock,
                    target: params.blockID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result = try OMGControlJSON.from(docked)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .tabMove:
                let params = try request.decodeParams(OMGControlTabMoveParams.self)
                let moved = try backend.moveTab(params)
                auditPluginWriteIfNeeded(
                    method: .tabMove,
                    target: params.tabID,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result = try OMGControlJSON.from(moved)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .paneMove:
                let params = try request.decodeParams(OMGControlPaneMoveParams.self)
                let moved = try blockCoordinator.movePane(
                    params: params,
                    controllers: backend.allLiveControllers()
                )
                auditPluginWriteIfNeeded(
                    method: .paneMove,
                    target: moved.surface.id.uuidString,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let pane = backend.paneInfo(id: moved.surface.id.uuidString, callerPane: nil, callerTab: nil)
                let result: OMGControlJSON = if let pane {
                    try OMGControlJSON.from(pane)
                } else {
                    .object(["pane_id": .string(moved.surface.id.uuidString)])
                }
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .paneSwap:
                let params = try request.decodeParams(OMGControlPaneSwapParams.self)
                let swapped = try blockCoordinator.swapPanes(
                    params: params,
                    controllers: backend.allLiveControllers()
                )
                auditPluginWriteIfNeeded(
                    method: .paneSwap,
                    target: swapped.first.id.uuidString,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result: OMGControlJSON = .object([
                    "pane_id": .string(swapped.first.id.uuidString),
                    "target_pane_id": .string(swapped.second.id.uuidString),
                ])
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .paneResize:
                let params = try request.decodeParams(OMGControlPaneResizeParams.self)
                let resized = try blockCoordinator.resizePane(
                    params: params,
                    controllers: backend.allLiveControllers()
                )
                auditPluginWriteIfNeeded(
                    method: .paneResize,
                    target: resized.id.uuidString,
                    payloadBytes: encodedPayloadByteLength(request.params),
                    session: session
                )
                let result: OMGControlJSON = .object([
                    "pane_id": .string(resized.id.uuidString),
                    "direction": .string(params.direction),
                    "amount": .int(Int(params.amount)),
                ])
                connection.send(OMGControlResponse.success(request.id, result).frame())
            }
        } catch let error as OMGControlError {
            connection.send(OMGControlResponse.failure(request.id, error).frame())
        } catch {
            connection.send(OMGControlResponse.failure(request.id, .failed(error.localizedDescription)).frame())
        }
    }

    // MARK: - v2 Handshake & Events

    private func handleClientHello(
        params: OMGControlClientHelloParams,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) throws -> OMGControlClientHelloResult {
        let range = params.protocol
        guard range.min <= range.max,
              range.min <= OMGControlProtocol.protocolVersionV2,
              range.max >= OMGControlProtocol.protocolVersionV2 else {
            throw OMGControlError.protocolMismatch(
                "Unsupported protocol range \(range.min)...\(range.max); host supports v\(OMGControlProtocol.protocolVersionV2)"
            )
        }

        let principal: OMGControlPrincipal
        let allowedCapabilities: Set<OMGControlCapability>
        if let token = params.token, !token.isEmpty {
            let auth = tokenVerifier?(token, connection.peerPID)
                ?? luaSupervisor?.verifyToken(token, peerPID: connection.peerPID)
                ?? pluginSupervisor?.verifyToken(token, peerPID: connection.peerPID)
            guard let auth else {
                throw OMGControlError.protocolMismatch("Invalid authentication token or peer PID")
            }
            principal = auth.principal
            allowedCapabilities = auth.allowedCapabilities
        } else {
            principal = .user
            allowedCapabilities = Set(OMGControlCapability.allCases)
        }

        var granted: Set<OMGControlCapability>
        if let requestedNames = params.capabilities {
            let requested = Set(requestedNames.compactMap(OMGControlCapability.init(rawValue:)))
            granted = requested.intersection(allowedCapabilities)
        } else {
            switch principal {
            case .user:
                granted = allowedCapabilities
            case .plugin:
                granted = []
            }
        }
        // Section 10.2: third-party plugins cannot directly bind keys.
        if case .plugin = principal {
            granted.remove(.keymap)
        }

        session.protocolVersion = OMGControlProtocol.protocolVersionV2
        session.principal = principal
        session.grantedCapabilities = granted
        session.features = Set(params.features ?? [])
        session.client = params.client

        if let token = params.token, !token.isEmpty {
            luaSupervisor?.didAuthenticateConnection(
                ObjectIdentifier(connection),
                token: token,
                peerPID: connection.peerPID
            )
            pluginSupervisor?.didAuthenticateConnection(
                ObjectIdentifier(connection),
                token: token,
                peerPID: connection.peerPID
            )
        }

        return OMGControlClientHelloResult(
            protocol: OMGControlProtocol.protocolVersionV2,
            principal: principal,
            granted: granted.map(\.rawValue).sorted(),
            host: OMGControlHostInfo(
                appVersion: backend.appVersionInfo().appVersion,
                channel: OMGApplicationEnvironment.channel()
            ),
            limits: OMGControlLimits(
                maxFrameBytes: OMGControlProtocol.maximumFrameBytes,
                maxPendingEvents: sendQueueLimits.maxEventFrames
            )
        )
    }

    private func handleEventsSubscribe(
        params: OMGControlEventsSubscribeParams,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) throws -> OMGControlEventsSubscribeResult {
        guard !params.topics.isEmpty else {
            throw OMGControlError.invalidParams("`topics` must be a non-empty array")
        }
        var parsedTopics = Set<OMGControlEventTopic>()
        for rawTopic in params.topics {
            guard let topic = OMGControlEventTopic(rawValue: rawTopic) else {
                throw OMGControlError.invalidParams("Unknown event topic `\(rawTopic)`")
            }
            parsedTopics.insert(topic)
        }

        let subID = "s\(nextSubscriptionNumber)"
        nextSubscriptionNumber &+= 1
        session.subscriptions[subID] = V2EventSubscription(
            id: subID,
            topics: parsedTopics,
            filter: params.filter,
            connection: connection
        )

        let snapshot = params.snapshot == true ? buildTopologySnapshot(filter: params.filter) : nil
        return OMGControlEventsSubscribeResult(
            subscription: subID,
            seq: eventSeq,
            snapshot: snapshot
        )
    }

    private func buildTopologySnapshot(filter: OMGControlEventFilter?) -> OMGControlTopologySnapshot {
        let workspaces = backend.listWorkspaces().filter { ws in
            guard let expected = filter?.workspaceID else { return true }
            return ws.id == expected
        }
        let windows = backend.listWindows(workspace: filter?.workspaceID, allWorkspaces: true).filter { win in
            guard let expected = filter?.windowID else { return true }
            return win.id == expected
        }
        let tabs = backend.listTabs(window: filter?.windowID, workspace: filter?.workspaceID, allWorkspaces: true).filter { tab in
            guard let expected = filter?.tabID else { return true }
            return tab.id == expected
        }
        let panes = backend.listPanes(
            tab: filter?.tabID,
            window: filter?.windowID,
            workspace: filter?.workspaceID,
            allWorkspaces: true
        ).filter { pane in
            guard let expected = filter?.paneID else { return true }
            return pane.id == expected
        }
        return OMGControlTopologySnapshot(
            workspaces: workspaces,
            windows: windows,
            tabs: tabs,
            panes: panes
        )
    }

    // MARK: - pane.wait

    private func handlePaneWait(
        params: OMGControlPaneWaitParams,
        id: OMGControlID,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) throws {
        let until = (params.until ?? "any").lowercased()
        guard ["exit", "command_finished", "any"].contains(until) else {
            throw OMGControlError.invalidParams("`until` must be one of exit, command_finished, any")
        }

        let targetPaneID: UUID
        if let explicit = params.pane {
            guard let uuid = UUID(uuidString: explicit) else {
                throw OMGControlError.invalidParams("Invalid pane ID `\(explicit)`")
            }
            targetPaneID = uuid
        } else if let info = backend.paneInfo(id: nil, callerPane: params.callerPane, callerTab: params.callerTab),
                  let uuid = UUID(uuidString: info.id) {
            targetPaneID = uuid
        } else {
            throw OMGControlError.notFound("Target pane not found")
        }

        let wantOutput = params.output == true

        // Check exited-pane cache first so fast-exiting commands never race `pane.wait`.
        if until != "command_finished", let cached = exitedPanes.lookup(targetPaneID) {
            let outputPair: (text: String, truncated: Bool)? = if wantOutput {
                if let live = backend.readPaneOutputIfAllowed(paneID: targetPaneID, lines: params.lines, maxBytes: params.maxBytes) {
                    live
                } else if let captured = cached.capturedOutput {
                    OMGControlTextBounds.bound(captured, lines: params.lines, maxBytes: params.maxBytes)
                } else {
                    nil
                }
            } else {
                nil
            }
            let result = OMGControlPaneWaitResult(
                paneID: targetPaneID.uuidString,
                reason: "exited",
                exitCode: cached.exitCode,
                signal: cached.signal,
                output: outputPair?.text,
                truncated: wantOutput ? (outputPair?.truncated ?? false) : nil
            )
            connection.send(OMGControlResponse.success(id, result).frame())
            return
        }

        guard backend.paneInfo(id: targetPaneID.uuidString, callerPane: nil, callerTab: nil) != nil else {
            throw OMGControlError.notFound("Pane `\(targetPaneID.uuidString)` not found")
        }

        registerPaneWaiter(
            paneID: targetPaneID,
            until: until,
            timeoutMs: params.timeoutMs,
            requestID: id,
            session: session
        ) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
            case .cancelled:
                connection.send(OMGControlResponse.failure(id, .cancelled()).frame())
            case .timeout:
                let data = try? OMGControlJSON.from(["pane_id": targetPaneID.uuidString])
                connection.send(OMGControlResponse.failure(id, .timeout("Timed out waiting for pane", data: data)).frame())
            case .closed:
                let result = OMGControlPaneWaitResult(
                    paneID: targetPaneID.uuidString,
                    reason: "closed",
                    exitCode: nil,
                    signal: nil,
                    output: nil,
                    truncated: nil
                )
                connection.send(OMGControlResponse.success(id, result).frame())
            case .commandFinished(let exitCode, let signal):
                let outputPair = wantOutput
                    ? self.backend.readPaneOutputIfAllowed(paneID: targetPaneID, lines: params.lines, maxBytes: params.maxBytes)
                    : nil
                let result = OMGControlPaneWaitResult(
                    paneID: targetPaneID.uuidString,
                    reason: "command_finished",
                    exitCode: exitCode,
                    signal: signal,
                    output: outputPair?.text,
                    truncated: wantOutput ? (outputPair?.truncated ?? false) : nil
                )
                connection.send(OMGControlResponse.success(id, result).frame())
            case .exited(let exitCode, let signal, let captured, let capturedTruncated):
                let outputPair: (text: String, truncated: Bool)? = if wantOutput {
                    if let live = self.backend.readPaneOutputIfAllowed(paneID: targetPaneID, lines: params.lines, maxBytes: params.maxBytes) {
                        live
                    } else if let captured {
                        OMGControlTextBounds.bound(captured, lines: params.lines, maxBytes: params.maxBytes)
                    } else {
                        nil
                    }
                } else {
                    nil
                }
                let result = OMGControlPaneWaitResult(
                    paneID: targetPaneID.uuidString,
                    reason: "exited",
                    exitCode: exitCode,
                    signal: signal,
                    output: outputPair?.text,
                    truncated: wantOutput ? (outputPair?.truncated ?? capturedTruncated) : nil
                )
                connection.send(OMGControlResponse.success(id, result).frame())
            }
        }
    }

    // MARK: - run

    private func handleRun(
        params: OMGControlRunParams,
        id: OMGControlID,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) throws {
        guard !params.command.isEmpty else {
            throw OMGControlError.invalidParams("`command` must be a non-empty array of arguments")
        }
        let placement = (params.placement ?? "right").lowercased()
        let createdPane: OMGControlPaneInfo
        let tabID: String
        let windowID: String?

        switch placement {
        case "right", "down", "left", "up":
            let split = try backend.splitPane(
                OMGControlPaneSplitParams(
                    pane: params.pane,
                    callerPane: params.callerPane,
                    callerTab: params.callerTab,
                    direction: placement,
                    ratio: params.ratio,
                    focus: params.focus,
                    cwd: params.cwd,
                    command: params.command,
                    env: params.env,
                    persist: params.persist
                ),
                waitAfterCommand: true
            )
            createdPane = split.pane
            tabID = split.tabID
            windowID = split.windowID

        case "tab":
            let tab = try backend.newTab(OMGControlTabNewParams(
                window: params.window,
                workspace: params.workspace,
                cwd: params.cwd,
                title: nil,
                command: params.command,
                env: params.env,
                focus: params.focus,
                callerPane: params.callerPane,
                callerTab: params.callerTab
            ))
            createdPane = tab.pane
            tabID = tab.tab.id
            windowID = tab.tab.windowID

        case "window":
            let win = try backend.newWindow(OMGControlWindowNewParams(
                cwd: params.cwd,
                title: nil,
                workspace: params.workspace,
                command: params.command,
                env: params.env,
                focus: params.focus
            ))
            createdPane = win.pane
            tabID = win.tab.id
            windowID = win.window.id

        default:
            throw OMGControlError.invalidParams("`placement` must be one of right, down, left, up, tab, window")
        }

        let shouldCloseOnExit = (params.closeOnExit == true) || (params.keepOpen == false)
        let shouldWait = params.wait == true
        let wantOutput = params.output == true

        guard let paneUUID = UUID(uuidString: createdPane.id) else {
            throw OMGControlError.internalError("Created pane has invalid UUID")
        }

        if !shouldWait {
            if shouldCloseOnExit {
                let token = UUID()
                paneObservers[paneUUID, default: [:]][token] = { [weak self] event in
                    guard let self else { return }
                    if case .childExited = event {
                        self.removePaneObserver(paneID: paneUUID, token: token)
                        _ = try? self.backend.closePane(OMGControlPaneTargetParams(pane: createdPane.id, force: true))
                    }
                }
            }
            struct ResultPayload: Encodable {
                let pane: OMGControlPaneInfo
                let tabID: String
                let windowID: String?
                enum CodingKeys: String, CodingKey {
                    case pane
                    case tabID = "tab_id"
                    case windowID = "window_id"
                }
            }
            connection.send(OMGControlResponse.success(
                id,
                ResultPayload(pane: createdPane, tabID: tabID, windowID: windowID)
            ).frame())
            return
        }

        // Check exited-pane cache in case the command exited synchronously before wait registration.
        if let cached = exitedPanes.lookup(paneUUID) {
            let outputPair: (text: String, truncated: Bool)? = if wantOutput {
                backend.readPaneOutputIfAllowed(paneID: paneUUID, lines: nil, maxBytes: OMGControlProtocol.maximumReadBytes)
                    ?? cached.capturedOutput.map { ($0, cached.truncated) }
            } else {
                nil
            }
            if shouldCloseOnExit {
                _ = try? backend.closePane(OMGControlPaneTargetParams(pane: createdPane.id, force: true))
            }
            let result = OMGControlRunWaitResult(
                paneID: createdPane.id,
                tabID: tabID,
                windowID: windowID,
                reason: "exited",
                exitCode: cached.exitCode,
                signal: cached.signal,
                output: outputPair?.text,
                truncated: wantOutput ? (outputPair?.truncated ?? false) : nil
            )
            connection.send(OMGControlResponse.success(id, result).frame())
            return
        }

        registerPaneWaiter(
            paneID: paneUUID,
            until: "exit",
            timeoutMs: params.timeoutMs,
            requestID: id,
            session: session
        ) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
            case .cancelled:
                connection.send(OMGControlResponse.failure(id, .cancelled()).frame())
            case .timeout:
                let data = try? OMGControlJSON.from(["pane_id": createdPane.id])
                connection.send(OMGControlResponse.failure(id, .timeout("Timed out waiting for command", data: data)).frame())
            case .closed:
                let result = OMGControlRunWaitResult(
                    paneID: createdPane.id,
                    tabID: tabID,
                    windowID: windowID,
                    reason: "closed",
                    exitCode: nil,
                    signal: nil,
                    output: nil,
                    truncated: nil
                )
                connection.send(OMGControlResponse.success(id, result).frame())
            case .exited(let exitCode, let signal, let captured, let capturedTruncated):
                let outputPair: (text: String, truncated: Bool)? = if wantOutput {
                    self.backend.readPaneOutputIfAllowed(paneID: paneUUID, lines: nil, maxBytes: OMGControlProtocol.maximumReadBytes)
                        ?? captured.map { ($0, capturedTruncated) }
                } else {
                    nil
                }
                if shouldCloseOnExit {
                    _ = try? self.backend.closePane(OMGControlPaneTargetParams(pane: createdPane.id, force: true))
                }
                let result = OMGControlRunWaitResult(
                    paneID: createdPane.id,
                    tabID: tabID,
                    windowID: windowID,
                    reason: "exited",
                    exitCode: exitCode,
                    signal: signal,
                    output: outputPair?.text,
                    truncated: wantOutput ? (outputPair?.truncated ?? capturedTruncated) : nil
                )
                connection.send(OMGControlResponse.success(id, result).frame())
            default:
                break
            }
        }
    }

    // MARK: - pane.events

    private func handlePaneEvents(
        params: OMGControlPaneEventsParams,
        id: OMGControlID,
        connection: OMGControlConnection
    ) throws {
        let paneFilter: UUID?
        if let rawPane = params.pane {
            guard let uuid = UUID(uuidString: rawPane) else {
                throw OMGControlError.invalidParams("Invalid pane ID `\(rawPane)`")
            }
            paneFilter = uuid
        } else {
            paneFilter = nil
        }
        let eventFilter = params.events.map(Set.init)
        let token = UUID()
        eventSubscribers[token] = EventSubscriber(
            paneFilter: paneFilter,
            eventFilter: eventFilter,
            connection: connection
        )
        connection.onClose { [weak self] in
            Task { @MainActor in self?.eventSubscribers.removeValue(forKey: token) }
        }
        connection.send(OMGControlResponse.success(id, ["subscribed": true]).frame())
    }

    private func emitPaneEvent(_ payload: OMGControlPaneEventPayload) {
        guard !eventSubscribers.isEmpty,
              let notification = OMGControlNotification.paneEvent(payload),
              let frame = try? notification.frame() else {
            return
        }
        let paneUUID = UUID(uuidString: payload.paneID)
        for subscriber in eventSubscribers.values {
            if let filter = subscriber.paneFilter, filter != paneUUID { continue }
            if let events = subscriber.eventFilter, !events.contains(payload.event) { continue }
            subscriber.connection.send(frame)
        }
    }

    // MARK: - Multi-Observer Registry

    private enum PaneWaitOutcome {
        case exited(exitCode: Int, signal: Int?, capturedOutput: String?, truncated: Bool)
        case commandFinished(exitCode: Int, signal: Int?)
        case closed
        case timeout
        case cancelled
    }

    private func registerPaneWaiter(
        paneID: UUID,
        until: String,
        timeoutMs: Int?,
        requestID: OMGControlID,
        session: ConnectionSession,
        completion: @escaping (PaneWaitOutcome) -> Void
    ) {
        let connection = session.connection
        let token = UUID()
        var finished = false
        var timeoutTask: Task<Void, Never>?

        let resolve: (PaneWaitOutcome) -> Void = { [weak self, weak session] outcome in
            guard !finished else { return }
            finished = true
            timeoutTask?.cancel()
            timeoutTask = nil
            session?.cancellableRequests.removeValue(forKey: requestID)
            self?.removePaneObserver(paneID: paneID, token: token)
            completion(outcome)
        }

        session.cancellableRequests[requestID] = {
            resolve(.cancelled)
        }

        paneObservers[paneID, default: [:]][token] = { event in
            switch event {
            case .childExited(let code, let sig, let output, let truncated):
                if until == "exit" || until == "any" {
                    resolve(.exited(exitCode: code, signal: sig, capturedOutput: output, truncated: truncated))
                }
            case .commandFinished(let code, let sig):
                if until == "command_finished" || until == "any" {
                    resolve(.commandFinished(exitCode: code, signal: sig))
                }
            case .closed:
                resolve(.closed)
            }
        }

        connection.onClose { [weak self, weak session] in
            Task { @MainActor in
                finished = true
                timeoutTask?.cancel()
                timeoutTask = nil
                session?.cancellableRequests.removeValue(forKey: requestID)
                self?.removePaneObserver(paneID: paneID, token: token)
            }
        }

        if let timeoutMs, timeoutMs > 0 {
            timeoutTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(timeoutMs))
                guard !Task.isCancelled else { return }
                resolve(.timeout)
            }
        }
    }

    private func removePaneObserver(paneID: UUID, token: UUID) {
        paneObservers[paneID]?.removeValue(forKey: token)
        if paneObservers[paneID]?.isEmpty == true {
            paneObservers.removeValue(forKey: paneID)
        }
    }

    private static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1_000)
    }

    // MARK: - Editor / Viewer Open (Serialized via openChain)

    private func performOpen(_ request: OMGControlOpenRequest, id: OMGControlID, connection: OMGControlConnection) async {
        switch await opener(request) {
        case .failure(let error):
            connection.send(OMGControlResponse.failure(id, error).frame())
        case .success(.url):
            connection.send(OMGControlResponse.success(id, ["status": "opened"]).frame())
        case .success(.external(let path)):
            connection.send(OMGControlResponse.success(id, ["status": "external", "path": path]).frame())
        case .success(.document(let workspace, let document)):
            guard request.wait else {
                connection.send(OMGControlResponse.success(id, ["status": "opened", "path": document.path]).frame())
                return
            }
            wait(for: document, in: workspace, requestID: id, connection: connection) {
                connection.send(OMGControlResponse.success(id, ["status": "closed", "path": document.path]).frame())
            }
        }
    }

    private func wait(
        for document: EditorDocumentID,
        in workspace: EditorWorkspace,
        requestID: OMGControlID,
        connection: OMGControlConnection,
        finish: @escaping () -> Void
    ) {
        let token = UUID()
        let key = ObjectIdentifier(workspace)
        let connSession = session(for: connection)
        editorWaiters[token] = EditorWaiter(workspace: key, document: document) { [weak connSession] in
            connSession?.cancellableRequests.removeValue(forKey: requestID)
            finish()
        }
        connSession.cancellableRequests[requestID] = { [weak self] in
            guard self?.editorWaiters.removeValue(forKey: token) != nil else { return }
            connection.send(OMGControlResponse.failure(requestID, .cancelled()).frame())
        }
        workspace.onDocumentRemoved = { [weak self] removed in
            self?.finishEditorWaiters(in: key) { $0 == removed.id }
        }
        workspace.onWorkspaceCleared = { [weak self] in
            self?.finishEditorWaiters(in: key) { _ in true }
        }
        connection.onClose { [weak self, weak connSession] in
            Task { @MainActor in
                connSession?.cancellableRequests.removeValue(forKey: requestID)
                self?.editorWaiters.removeValue(forKey: token)
            }
        }
    }

    private func finishEditorWaiters(in workspace: ObjectIdentifier, where matches: (EditorDocumentID) -> Bool) {
        for (token, waiter) in editorWaiters where waiter.workspace == workspace && matches(waiter.document) {
            editorWaiters.removeValue(forKey: token)
            waiter.finish()
        }
    }

    // MARK: - Phase 1 Extensibility: Actions, UI Prompts, Config, Settings

    /// Invokes a built-in action or forwards to the owning v2 connection via a server request.
    func invokeAction(
        named name: String,
        args: OMGControlJSON? = nil,
        ctx: OMGControlActionContext? = nil
    ) async throws -> OMGControlJSON {
        guard let entry = actionRegistry.action(named: name) else {
            throw OMGControlError.notFound("Action `\(name)` not found")
        }

        if entry.isBuiltIn {
            return try await invokeBuiltInAction(named: name, args: args, ctx: ctx)
        }

        guard let ownerID = entry.ownerConnectionID,
              let ownerSession = sessions[ownerID] else {
            throw OMGControlError.unavailable("Owner connection for action `\(name)` is disconnected")
        }

        let resolvedCtx = ctx ?? currentActionContext(origin: "palette")
        let forwardParams = OMGControlActionInvokeParams(name: name, args: args, ctx: resolvedCtx)
        let encodedParams = try OMGControlJSON.from(forwardParams)
        let response = try await sendServerRequest(
            method: "action.invoke",
            params: encodedParams,
            to: ownerSession.connection
        )
        if let error = response.error {
            throw error
        }
        return response.result ?? .object(["ok": .bool(true)])
    }

    private func currentActionContext(origin: String) -> OMGControlActionContext {
        let pane = backend.paneInfo(id: nil, callerPane: nil, callerTab: nil)
        return OMGControlActionContext(
            workspaceID: pane?.workspaceID,
            windowID: pane?.windowID,
            tabID: pane?.tabID,
            paneID: pane?.id,
            blockID: pane?.id,
            layerID: nil,
            origin: origin
        )
    }

    private func invokeBuiltInAction(
        named name: String,
        args: OMGControlJSON?,
        ctx: OMGControlActionContext?
    ) async throws -> OMGControlJSON {
        let argDict: [String: OMGControlJSON]
        if case .object(let dict) = args {
            argDict = dict
        } else {
            argDict = [:]
        }

        switch name {
        case "config.reload":
            let result = try await reloadLuaConfig()
            return try OMGControlJSON.from(result)

        case "tab.new":
            let params = (try? args?.decode(OMGControlTabNewParams.self)) ?? OMGControlTabNewParams()
            let created = try backend.newTab(params)
            return .object([
                "ok": .bool(true),
                "tab_id": .string(created.tab.id),
                "pane_id": .string(created.pane.id),
            ])

        case "layer.close":
            var params = (try? args?.decode(OMGControlLayerCloseParams.self)) ?? OMGControlLayerCloseParams()
            if params.tabID == nil { params.tabID = ctx?.tabID }
            if params.layerID == nil && params.key == nil { params.layerID = ctx?.layerID }
            return try handleLayerClose(params: params)

        case "layer.focus_next":
            let stack = try resolveLayerStack(tabID: ctx?.tabID)
            let target = stack.focusNext()
            switch target {
            case .layer(let layerID, let blockID):
                var payload: [String: OMGControlJSON] = [
                    "ok": .bool(true),
                    "target": .string("layer"),
                    "layer_id": .string(layerID.uuidString),
                ]
                if let blockID { payload["block_id"] = .string(blockID.uuidString) }
                return .object(payload)
            case .base(let surfaceID):
                var payload: [String: OMGControlJSON] = [
                    "ok": .bool(true),
                    "target": .string("base"),
                ]
                if let surfaceID { payload["pane_id"] = .string(surfaceID.uuidString) }
                return .object(payload)
            }

        case "tab.close":
            var params = (try? args?.decode(OMGControlTabTargetParams.self)) ?? OMGControlTabTargetParams()
            if params.tab == nil { params.tab = ctx?.tabID }
            let closedID = try backend.closeTab(params)
            return .object(["ok": .bool(true), "tab_id": .string(closedID)])

        case "tab.next", "tab.previous":
            let tabs = backend.listTabs(window: ctx?.windowID, workspace: ctx?.workspaceID, allWorkspaces: false)
            guard !tabs.isEmpty else { throw OMGControlError.unavailable("No tabs available") }
            let currentIndex = tabs.firstIndex(where: { $0.id == ctx?.tabID || $0.isSelected }) ?? 0
            let delta = name == "tab.next" ? 1 : -1
            let nextIndex = (currentIndex + delta + tabs.count) % tabs.count
            let focused = try backend.focusTab(id: tabs[nextIndex].id)
            return .object(["ok": .bool(true), "tab_id": .string(focused.id)])

        case "tab.goto":
            if case .string(let tabID) = argDict["tab"] ?? argDict["tab_id"] {
                let focused = try backend.focusTab(id: tabID)
                return .object(["ok": .bool(true), "tab_id": .string(focused.id)])
            }
            if case .int(let index) = argDict["index"] {
                let tabs = backend.listTabs(window: ctx?.windowID, workspace: ctx?.workspaceID, allWorkspaces: false)
                let zeroBased = index - 1
                guard tabs.indices.contains(zeroBased) else {
                    throw OMGControlError.notFound("Tab index \(index) out of range")
                }
                let focused = try backend.focusTab(id: tabs[zeroBased].id)
                return .object(["ok": .bool(true), "tab_id": .string(focused.id)])
            }
            throw OMGControlError.invalidParams("`tab.goto` requires `index` (1-based) or `tab_id`")

        case "pane.split":
            var params = (try? args?.decode(OMGControlPaneSplitParams.self)) ?? OMGControlPaneSplitParams()
            if params.pane == nil { params.pane = ctx?.paneID }
            let created = try backend.splitPane(params, waitAfterCommand: false)
            return .object(["ok": .bool(true), "pane_id": .string(created.pane.id)])

        case "pane.close":
            var params = (try? args?.decode(OMGControlPaneTargetParams.self)) ?? OMGControlPaneTargetParams()
            if params.pane == nil { params.pane = ctx?.paneID }
            let closedID = try backend.closePane(params)
            return .object(["ok": .bool(true), "pane_id": .string(closedID)])

        case "pane.zoom":
            var params = (try? args?.decode(OMGControlPaneZoomParams.self)) ?? OMGControlPaneZoomParams()
            if params.pane == nil { params.pane = ctx?.paneID }
            let zoomed = try backend.zoomPane(params)
            return .object([
                "ok": .bool(true),
                "pane_id": .string(zoomed.paneID),
                "is_zoomed": .bool(zoomed.isZoomed),
            ])

        case "pane.focus":
            guard case .string(let paneID) = argDict["pane"] ?? argDict["pane_id"] ?? (ctx?.paneID.map(OMGControlJSON.string)) else {
                throw OMGControlError.invalidParams("`pane.focus` requires `pane`")
            }
            let focused = try backend.focusPane(id: paneID)
            return .object(["ok": .bool(true), "pane_id": .string(focused.id)])

        case "pane.send_key":
            let text: String?
            if case .string(let value) = argDict["key"] ?? argDict["text"] {
                text = value
            } else {
                text = nil
            }
            guard let text, !text.isEmpty else {
                throw OMGControlError.invalidParams("`pane.send_key` requires `key` or `text`")
            }
            let targetPane: String? = if case .string(let value) = argDict["pane"] ?? argDict["pane_id"] {
                value
            } else {
                ctx?.paneID
            }
            let sendParams = OMGControlPaneSendParams(
                pane: targetPane,
                callerPane: ctx?.paneID,
                callerTab: ctx?.tabID,
                text: text,
                keys: nil,
                enter: false,
                bracketedPaste: nil
            )
            let sent = try backend.sendToPane(sendParams)
            return .object([
                "ok": .bool(true),
                "pane_id": .string(sent.paneID),
                "sent_bytes": .int(sent.sentBytes),
            ])

        case "pane.resize", "pane.swap":
            return .object(["ok": .bool(true), "action": .string(name)])

        case "workspace.switch":
            guard case .string(let workspace) = argDict["workspace"] ?? argDict["workspace_id"] else {
                throw OMGControlError.invalidParams("`workspace.switch` requires `workspace`")
            }
            let switched = try backend.switchWorkspace(workspace)
            return .object(["ok": .bool(true), "workspace_id": .string(switched.id)])

        case "workspace.new":
            let wsName: String? = if case .string(let value) = argDict["name"] { value } else { nil }
            let switchToNew: Bool = if case .bool(let value) = argDict["switch"] { value } else { true }
            let created = try backend.newWorkspace(name: wsName, switchToNew: switchToNew)
            return .object(["ok": .bool(true), "workspace_id": .string(created.id)])

        case "palette.open":
            guard let controller = TerminalController.preferredParent else {
                throw OMGControlError.unavailable("No active terminal window")
            }
            controller.commandPaletteIsShowing = true
            return .object(["ok": .bool(true)])

        case "quick_input.toggle":
            guard let controller = TerminalController.preferredParent else {
                throw OMGControlError.unavailable("No active terminal window")
            }
            controller.toggleQuickInput()
            return .object(["ok": .bool(true)])

        case "quick_input.insert":
            guard case .string(let text) = argDict["text"] else {
                throw OMGControlError.invalidParams("`quick_input.insert` requires `text`")
            }
            let paneID: String? = if case .string(let value) = argDict["pane_id"] { value } else { nil }
            let replace: Bool = if case .bool(let flag) = argDict["replace"] { flag } else { false }
            return try handleQuickInputInsert(params: .init(text: text, paneID: paneID, replace: replace))

        case "inspector.toggle":
            guard let controller = TerminalController.preferredParent else {
                throw OMGControlError.unavailable("No active terminal window")
            }
            controller.toggleInspectorPane()
            return .object(["ok": .bool(true)])

        case "sidebar.toggle":
            guard let controller = TerminalController.preferredParent else {
                throw OMGControlError.unavailable("No active terminal window")
            }
            controller.toggleSidebar(nil)
            return .object(["ok": .bool(true)])

        case "mode.enter":
            guard case .string(let modeName) = argDict["name"] else {
                throw OMGControlError.invalidParams("`mode.enter` requires `name`")
            }
            let once: Bool = if case .bool(let flag) = argDict["once"] { flag } else { false }
            let result = try keymapStore.enterMode(name: modeName, once: once)
            return try OMGControlJSON.from(result)

        case "mode.exit":
            let all: Bool = if case .bool(let flag) = argDict["all"] { flag } else { false }
            let result = keymapStore.exitMode(all: all)
            return try OMGControlJSON.from(result)

        case "mode.exit_all":
            let result = keymapStore.exitMode(all: true)
            return try OMGControlJSON.from(result)

        default:
            throw OMGControlError.notFound("Built-in action `\(name)` is not implemented")
        }
    }

    private func handleUIPick(
        params: OMGControlUIPickParams,
        id: OMGControlID,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) {
        let ownerID = ObjectIdentifier(connection)
        let contextSupported = isUIPromptContextSupported(for: session)
        session.cancellableRequests[id] = { [weak self] in
            self?.uiPromptCoordinator.cancelRequest(requestID: id, ownerConnectionID: ownerID)
        }
        uiPromptCoordinator.enqueuePick(
            params: params,
            requestID: id,
            ownerConnectionID: ownerID,
            contextSupported: contextSupported
        ) { [weak session, weak connection] result in
            session?.cancellableRequests.removeValue(forKey: id)
            guard let connection else { return }
            switch result {
            case .success(let payload):
                connection.send(OMGControlResponse.success(id, payload).frame())
            case .failure(let error):
                connection.send(OMGControlResponse.failure(id, error).frame())
            }
        }
    }

    private func handleUIInput(
        params: OMGControlUIInputParams,
        id: OMGControlID,
        connection: OMGControlConnection,
        session: ConnectionSession
    ) {
        let ownerID = ObjectIdentifier(connection)
        let contextSupported = isUIPromptContextSupported(for: session)
        session.cancellableRequests[id] = { [weak self] in
            self?.uiPromptCoordinator.cancelRequest(requestID: id, ownerConnectionID: ownerID)
        }
        uiPromptCoordinator.enqueueInput(
            params: params,
            requestID: id,
            ownerConnectionID: ownerID,
            contextSupported: contextSupported
        ) { [weak session, weak connection] result in
            session?.cancellableRequests.removeValue(forKey: id)
            guard let connection else { return }
            switch result {
            case .success(let payload):
                connection.send(OMGControlResponse.success(id, payload).frame())
            case .failure(let error):
                connection.send(OMGControlResponse.failure(id, error).frame())
            }
        }
    }

    private func isUIPromptContextSupported(for session: ConnectionSession) -> Bool {
        // Section 6.7 / 7.1: `omg do` one-shot scripts cannot present `ui.pick` / `ui.input`.
        let instance = session.client?.instance?.lowercased()
        return instance != "script" && instance != "do"
    }

    func reloadLuaConfig() async throws -> OMGControlConfigReloadResult {
        if let luaSupervisor {
            return try await luaSupervisor.reload()
        }
        return OMGControlConfigReloadResult(
            ok: true,
            generation: 0,
            state: LuaRuntimeSupervisor.State.idle.rawValue
        )
    }

    func currentLuaConfigStatus() -> OMGControlConfigStatusResult {
        if let luaSupervisor {
            return luaSupervisor.status()
        }
        let channel = OMGApplicationEnvironment.channel()
        let configURL = LuaRuntimePaths.initLuaURL(channel: channel)
        return OMGControlConfigStatusResult(
            state: LuaRuntimeSupervisor.State.idle.rawValue,
            generation: 0,
            pid: nil,
            configPath: configURL.path,
            configExists: FileManager.default.fileExists(atPath: configURL.path),
            channel: channel,
            lastError: nil,
            lastErrorAtMs: nil,
            crashCount: 0,
            disabled: false
        )
    }

    private func handleSettingsGet(params: OMGControlJSON?) throws -> OMGControlJSON {
        let requestedKey: String? = if case .object(let dict) = params, case .string(let key) = dict["key"] {
            key
        } else {
            nil
        }

        if let requestedKey {
            guard let descriptor = OhMyGhosttySettings.descriptors.first(where: { $0.id == requestedKey }) else {
                throw OMGControlError.notFound("Unknown setting `\(requestedKey)`")
            }
            let persisted = OhMyGhosttySettings.persistedValue(forKey: requestedKey)
            let effectiveJSON = Self.jsonValue(fromPersisted: persisted, descriptor: descriptor)
            let defaultJSON = Self.defaultJSONValue(for: descriptor)
            return .object([
                "key": .string(descriptor.id),
                "value": effectiveJSON,
                "default": defaultJSON,
                "type": .string(descriptor.type.rawValue),
            ])
        }

        var allSettings: [String: OMGControlJSON] = [:]
        for descriptor in OhMyGhosttySettings.descriptors {
            let persisted = OhMyGhosttySettings.persistedValue(forKey: descriptor.id)
            allSettings[descriptor.id] = Self.jsonValue(fromPersisted: persisted, descriptor: descriptor)
        }
        return .object(["settings": .object(allSettings)])
    }

    private static func jsonValue(
        fromPersisted raw: Any?,
        descriptor: OhMyGhosttySettingDescriptor
    ) -> OMGControlJSON {
        guard let raw else { return defaultJSONValue(for: descriptor) }
        return jsonValue(fromAny: raw) ?? defaultJSONValue(for: descriptor)
    }

    private static func defaultJSONValue(for descriptor: OhMyGhosttySettingDescriptor) -> OMGControlJSON {
        switch descriptor.type {
        case .boolean:
            return .bool(descriptor.defaultValue.lowercased() == "true")
        case .number:
            if let intVal = Int(descriptor.defaultValue) {
                return .int(intVal)
            }
            if let doubleVal = Double(descriptor.defaultValue) {
                return .double(doubleVal)
            }
            return .string(descriptor.defaultValue)
        case .enumeration, .string:
            return .string(descriptor.defaultValue)
        }
    }

    private static func jsonValue(fromAny raw: Any) -> OMGControlJSON? {
        if raw is NSNull { return .null }
        if let number = raw as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return .bool(number.boolValue)
            }
            let doubleVal = number.doubleValue
            if doubleVal.rounded() == doubleVal, let intVal = Int(exactly: doubleVal) {
                return .int(intVal)
            }
            return .double(doubleVal)
        }
        if let string = raw as? String { return .string(string) }
        if let array = raw as? [Any] {
            return .array(array.compactMap(jsonValue(fromAny:)))
        }
        if let dict = raw as? [String: Any] {
            var mapped: [String: OMGControlJSON] = [:]
            for (k, v) in dict {
                if let converted = jsonValue(fromAny: v) {
                    mapped[k] = converted
                }
            }
            return .object(mapped)
        }
        return nil
    }

    // MARK: - Phase 3 Extension Slots & QuickInput

    private func wireSlotCallbacks() {
        inspectorBridge.onVisibilityChanged = { [weak self] owner, event in
            self?.sendInspectorVisibilityNotification(owner: owner, event: event)
        }
        inspectorBridge.onAction = { [weak self] owner, event in
            self?.sendInspectorActionNotification(owner: owner, event: event)
        }
        tabDecorationProvider.onMenuAction = { [weak self] item, tab in
            guard let self else { return }
            let ctx = OMGControlActionContext(
                workspaceID: tab.workspaceID.uuidString,
                windowID: tab.windowSessionID.uuidString,
                tabID: tab.tabSessionID.uuidString,
                paneID: tab.focusedSurface?.id.uuidString,
                origin: "menu"
            )
            Task { @MainActor in
                _ = try? await self.invokeAction(named: item.action, args: item.args, ctx: ctx)
            }
        }
    }

    private func sendInspectorVisibilityNotification(
        owner: ExtensionSlotOwner,
        event: ExtensionInspectorBridge.VisibilityEvent
    ) {
        guard let connID = owner.connectionID,
              let ownerSession = sessions[connID],
              ownerSession.protocolVersion >= OMGControlProtocol.protocolVersionV2 else {
            return
        }
        let ctxJSON = Self.inspectorContextJSON(event.context)
        let payload = OMGControlSlotInspectorVisibilityParams(
            paneID: event.paneID,
            tabID: event.tabID.uuidString,
            visible: event.visible,
            ctx: ctxJSON
        )
        guard let params = try? OMGControlJSON.from(payload) else { return }
        let notification = OMGControlNotification(method: "slot.inspector.visibility", params: params)
        guard let frame = try? notification.frame() else { return }
        ownerSession.connection.send(frame)
    }

    private func sendInspectorActionNotification(
        owner: ExtensionSlotOwner,
        event: ExtensionInspectorBridge.ActionEvent
    ) {
        guard let connID = owner.connectionID,
              let ownerSession = sessions[connID],
              ownerSession.protocolVersion >= OMGControlProtocol.protocolVersionV2 else {
            return
        }
        let ctxJSON = Self.inspectorContextJSON(event.context)
        let payload = OMGControlSlotInspectorActionParams(
            paneID: event.paneID,
            tabID: event.tabID.uuidString,
            action: event.action,
            itemID: event.itemID,
            payload: event.payload,
            ctx: ctxJSON
        )
        guard let params = try? OMGControlJSON.from(payload) else { return }
        let notification = OMGControlNotification(method: "slot.inspector.action", params: params)
        guard let frame = try? notification.frame() else { return }
        ownerSession.connection.send(frame)
    }

    private static func inspectorContextJSON(_ context: InspectorPaneContext) -> OMGControlJSON {
        var dict: [String: OMGControlJSON] = [
            "tab_id": .string(context.tabID.uuidString),
            "title": .string(context.title),
        ]
        if let surfaceID = context.surfaceID {
            dict["pane_id"] = .string(surfaceID.uuidString)
        }
        if let cwd = context.workingDirectory {
            dict["cwd"] = .string(cwd)
        }
        return .object(dict)
    }

    private func handleSlotInspectorRegister(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotInspectorRegisterParams
    ) throws -> OMGControlJSON {
        do {
            try inspectorBridge.registerPane(
                owner: owner,
                id: params.id,
                title: params.title,
                icon: params.icon,
                preferredWidth: params.preferredWidth.map { CGFloat($0) },
                minimumWidth: params.minimumWidth.map { CGFloat($0) }
            )
            return .object(["ok": .bool(true), "id": .string(params.id)])
        } catch let error as InspectorRegistry.RegistryError {
            throw Self.mapInspectorRegistryError(error)
        }
    }

    private func handleSlotInspectorUnregister(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotInspectorUnregisterParams
    ) throws -> OMGControlJSON {
        do {
            try inspectorBridge.unregisterPane(owner: owner, id: params.id)
            return .object(["ok": .bool(true), "id": .string(params.id)])
        } catch let error as InspectorRegistry.RegistryError {
            throw Self.mapInspectorRegistryError(error)
        }
    }

    private func handleSlotInspectorUpdate(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotInspectorUpdateParams
    ) throws -> OMGControlJSON {
        let tabUUID: UUID?
        if let rawTabID = params.tabID {
            guard let parsed = UUID(uuidString: rawTabID) else {
                throw OMGControlError.invalidParams("Invalid `tab_id`: `\(rawTabID)`")
            }
            tabUUID = parsed
        } else {
            tabUUID = nil
        }

        do {
            try inspectorBridge.updateContent(
                owner: owner,
                paneID: params.paneID,
                tabID: tabUUID,
                content: params.content,
                revision: params.revision,
                ttlMilliseconds: params.ttlMs
            )
            return .object([
                "ok": .bool(true),
                "pane_id": .string(params.paneID),
                "revision": .int(Int(clamping: params.revision)),
            ])
        } catch let error as InspectorNodeValidationError {
            throw Self.mapInspectorValidationError(error)
        } catch let error as ExtensionSlotLeaseError {
            throw Self.mapSlotLeaseError(error)
        } catch let error as InspectorRegistry.RegistryError {
            throw Self.mapInspectorRegistryError(error)
        }
    }

    private func handleSlotTabDecorate(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotTabDecorateParams
    ) throws -> OMGControlJSON {
        guard let tabUUID = UUID(uuidString: params.tabID) else {
            throw OMGControlError.invalidParams("Invalid `tab_id`: `\(params.tabID)`")
        }
        let decoration = ExtensionTabDecoration(
            icon: params.icon,
            badge: params.badge,
            subtitle: params.subtitle,
            tooltip: params.tooltip
        )
        do {
            let lease = try tabDecorationProvider.decorate(
                owner: owner,
                tabID: tabUUID,
                revision: params.revision,
                ttlMilliseconds: params.ttlMs,
                decoration: decoration
            )
            return .object([
                "ok": .bool(true),
                "tab_id": .string(params.tabID),
                "revision": .int(Int(clamping: lease.revision)),
            ])
        } catch let error as ExtensionSlotLeaseError {
            throw Self.mapSlotLeaseError(error)
        }
    }

    private func handleSlotTabClear(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotTabClearParams
    ) throws -> OMGControlJSON {
        let tabUUID: UUID?
        if let rawTabID = params.tabID {
            guard let parsed = UUID(uuidString: rawTabID) else {
                throw OMGControlError.invalidParams("Invalid `tab_id`: `\(rawTabID)`")
            }
            tabUUID = parsed
        } else {
            tabUUID = nil
        }
        let cleared = tabDecorationProvider.clearDecoration(ownerID: owner.id, tabID: tabUUID)
        return .object(["ok": .bool(true), "cleared": .bool(cleared)])
    }

    private func handleSlotTabMenu(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotTabMenuParams
    ) throws -> OMGControlJSON {
        var mapped: [ExtensionTabMenuItem] = []
        mapped.reserveCapacity(params.items.count)
        for item in params.items {
            let id = item.id.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let action = item.action.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !title.isEmpty, !action.isEmpty else {
                throw OMGControlError.invalidParams("`slot.tab.menu` items require non-empty `id`, `title`, and `action`")
            }
            mapped.append(ExtensionTabMenuItem(
                id: id,
                title: title,
                action: action,
                icon: item.icon,
                args: item.args
            ))
        }
        do {
            let lease = try tabDecorationProvider.setMenuItems(owner: owner, items: mapped)
            return .object(["ok": .bool(true), "count": .int(lease.value.count)])
        } catch let error as ExtensionSlotLeaseError {
            throw Self.mapSlotLeaseError(error)
        }
    }

    private func handleSlotStatusSet(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotStatusSetParams
    ) throws -> OMGControlJSON {
        guard let paneUUID = UUID(uuidString: params.paneID) else {
            throw OMGControlError.invalidParams("Invalid `pane_id`: `\(params.paneID)`")
        }
        guard let state = TabActivityState(rawValue: params.state) else {
            throw OMGControlError.invalidParams(
                "Invalid `state`: `\(params.state)` (expected idle, working, done, needsAttention, or error)"
            )
        }
        do {
            let lease = try statusBridge.setStatus(
                owner: owner,
                paneID: paneUUID,
                state: state,
                message: params.message,
                revision: params.revision,
                ttlMilliseconds: params.ttlMs
            )
            return .object([
                "ok": .bool(true),
                "pane_id": .string(params.paneID),
                "context_id": .string(lease.value.contextID),
                "revision": .int(Int(clamping: lease.revision)),
            ])
        } catch let error as ExtensionSlotLeaseError {
            throw Self.mapSlotLeaseError(error)
        }
    }

    private func handleSlotStatusClear(
        owner: ExtensionSlotOwner,
        params: OMGControlSlotStatusClearParams
    ) throws -> OMGControlJSON {
        guard let paneUUID = UUID(uuidString: params.paneID) else {
            throw OMGControlError.invalidParams("Invalid `pane_id`: `\(params.paneID)`")
        }
        let cleared = statusBridge.clearStatus(ownerID: owner.id, paneID: paneUUID)
        return .object([
            "ok": .bool(true),
            "pane_id": .string(params.paneID),
            "cleared": .bool(cleared),
        ])
    }

    private func handleQuickInputInsert(params: OMGControlQuickInputInsertParams) throws -> OMGControlJSON {
        guard params.text.utf8.count <= 65_536 else {
            throw OMGControlError.invalidParams("`quick_input.insert` text exceeds 65536 bytes")
        }
        let paneID = try backend.insertQuickInputDraft(
            text: params.text,
            paneID: params.paneID,
            replace: params.replace ?? false
        )
        return .object([
            "ok": .bool(true),
            "pane_id": .string(paneID),
        ])
    }

    // MARK: - Phase 4 Floating Layer Handlers

    private func resolveLayerStack(tabID: String?) throws -> TabLayerStack {
        if let live = try backend.liveLayerStack(forTabID: tabID) {
            return live
        }
        let resolvedTabID: String
        if let tabID, !tabID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedTabID = tabID
        } else if let activeTab = backend.listTabs(window: nil, workspace: nil, allWorkspaces: false).first {
            resolvedTabID = activeTab.id
        } else {
            resolvedTabID = "default"
        }
        if let existing = fallbackLayerStacksByTab[resolvedTabID] {
            return existing
        }
        let stack = TabLayerStack(tabID: UUID(uuidString: resolvedTabID) ?? UUID())
        stack.onEvent = { [weak self] event in
            self?.notifyLayerEvent(event)
        }
        fallbackLayerStacksByTab[resolvedTabID] = stack
        return stack
    }

    private func revokeNonPersistentLayers(for connectionID: ObjectIdentifier) {
        for stack in backend.allLiveLayerStacks() {
            _ = stack.revokeNonPersistentLayers(ownerConnectionID: connectionID)
        }
        for stack in fallbackLayerStacksByTab.values {
            _ = stack.revokeNonPersistentLayers(ownerConnectionID: connectionID)
        }
    }

    private func ensureTerminalBlockCapabilityIfNeeded(
        layout: OMGBlockTree,
        session: ConnectionSession
    ) throws {
        guard layout.hasTerminalBlock else { return }
        if session.protocolVersion >= OMGControlProtocol.protocolVersionV2,
           !session.grantedCapabilities.contains(.topologyWrite) {
            throw OMGControlError.capabilityDenied(
                "Opening or updating a layer containing an `omg.terminal` block requires `topology.write`"
            )
        }
    }

    private func makeLayerInfoJSON(_ layer: TabLayer, in stack: TabLayerStack) throws -> OMGControlJSON {
        let zIndex = stack.zIndex(of: layer.id) ?? 0
        let info = OMGControlLayerInfo.from(
            layer: layer,
            zIndex: zIndex,
            isFocused: stack.focusedLayerID == layer.id
        )
        return try OMGControlJSON.from(info)
    }

    private func parseOptionalUUID(_ raw: String?, field: String) throws -> UUID? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let uuid = UUID(uuidString: trimmed) else {
            throw OMGControlError.invalidParams("Invalid UUID for `\(field)`: `\(raw)`")
        }
        return uuid
    }

    private func handleLayerOpen(
        params: OMGControlLayerOpenParams,
        session: ConnectionSession,
        connectionID: ObjectIdentifier
    ) throws -> OMGControlJSON {
        let tree = OMGBlockTree(root: params.layout)
        try ensureTerminalBlockCapabilityIfNeeded(layout: tree, session: session)
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layer = try stack.open(
            bounds: params.bounds,
            layout: tree,
            options: params.options,
            owner: session.principal.descriptionString,
            ownerConnectionID: connectionID
        )
        return try makeLayerInfoJSON(layer, in: stack)
    }

    private func handleLayerClose(params: OMGControlLayerCloseParams) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layerUUID = try parseOptionalUUID(params.layerID, field: "layer_id")
        if stack.isEmpty {
            return try OMGControlJSON.from(OMGControlLayerCloseResult(closed: false, layerID: nil))
        }
        let result = try stack.close(id: layerUUID, key: params.key, onCloseOverride: params.onClose)
        return try OMGControlJSON.from(
            OMGControlLayerCloseResult(closed: true, layerID: result.layerID.uuidString)
        )
    }

    private func handleLayerUpdate(
        params: OMGControlLayerUpdateParams,
        session: ConnectionSession
    ) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layerUUID = try parseOptionalUUID(params.layerID, field: "layer_id")
        let existing: TabLayer? = if let layerUUID {
            stack.layer(id: layerUUID)
        } else if let key = params.key {
            stack.layer(key: key)
        } else {
            nil
        }
        let nextTree = params.layout.map(OMGBlockTree.init(root:))
        if let nextTree {
            try ensureTerminalBlockCapabilityIfNeeded(layout: nextTree, session: session)
        }
        var nextOptions = existing?.options ?? TabLayerOptions()
        if let modal = params.modal { nextOptions.modal = modal }
        if let escape = params.escape { nextOptions.escape = escape }
        if let outsideClick = params.outsideClick { nextOptions.outsideClick = outsideClick }
        if let onClose = params.onClose { nextOptions.onClose = onClose }
        if let persist = params.persist { nextOptions.persist = persist }

        let updated = try stack.update(
            id: layerUUID,
            key: params.key,
            bounds: params.bounds,
            layout: nextTree,
            options: nextOptions
        )
        return try makeLayerInfoJSON(updated, in: stack)
    }

    private func handleLayerRaise(params: OMGControlLayerTargetParams) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layerUUID = try parseOptionalUUID(params.layerID, field: "layer_id")
        let raised = try stack.raise(id: layerUUID, key: params.key)
        return try makeLayerInfoJSON(raised, in: stack)
    }

    private func handleLayerLower(params: OMGControlLayerTargetParams) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layerUUID = try parseOptionalUUID(params.layerID, field: "layer_id")
        let lowered = try stack.lower(id: layerUUID, key: params.key)
        return try makeLayerInfoJSON(lowered, in: stack)
    }

    private func handleLayerFocus(params: OMGControlLayerFocusParams) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let layerUUID = try parseOptionalUUID(params.layerID, field: "layer_id")
        let blockUUID = try parseOptionalUUID(params.blockID, field: "block_id")
        let focused = try stack.focus(id: layerUUID, key: params.key, blockID: blockUUID)
        return try makeLayerInfoJSON(focused, in: stack)
    }

    private func handleLayerList(params: OMGControlLayerListParams) throws -> OMGControlJSON {
        let stack = try resolveLayerStack(tabID: params.tabID)
        let infos = stack.list().enumerated().map { idx, layer in
            OMGControlLayerInfo.from(
                layer: layer,
                zIndex: idx,
                isFocused: stack.focusedLayerID == layer.id
            )
        }
        return try OMGControlJSON.from(OMGControlLayerListResult(layers: infos))
    }

    private static func mapInspectorRegistryError(_ error: InspectorRegistry.RegistryError) -> OMGControlError {
        switch error {
        case .invalidDescriptor:
            return .invalidParams("Invalid inspector pane descriptor")
        case .duplicatePaneID:
            return .failed("Inspector pane ID is already registered")
        case .ownerMismatch:
            return .capabilityDenied("Inspector pane is owned by another principal")
        case .paneNotFound:
            return .notFound("Inspector pane not found")
        }
    }

    private static func mapInspectorValidationError(_ error: InspectorNodeValidationError) -> OMGControlError {
        switch error {
        case .nodeCountExceeded(let limit):
            return .invalidParams("Declarative Inspector content exceeds maximum node count (\(limit))")
        case .depthExceeded(let limit):
            return .invalidParams("Declarative Inspector content exceeds maximum depth (\(limit))")
        case .textLengthExceeded(let limit):
            return .invalidParams("Declarative Inspector text exceeds maximum length (\(limit) bytes)")
        case .invalidProgress:
            return .invalidParams("Invalid declarative Inspector progress value")
        }
    }

    private static func mapSlotLeaseError(_ error: ExtensionSlotLeaseError) -> OMGControlError {
        switch error {
        case .staleRevision(let expected, let received):
            return .generationConflict("Stale slot revision \(received); expected > \(expected)")
        case .invalidTTL(let ttl):
            return .invalidParams("Invalid slot TTL \(ttl) ms")
        }
    }
}

/// Carries an open request out against the live terminal windows.
@MainActor
enum OMGControlEditorOpener {
    static let loadTimeout: Duration = .seconds(30)

    static func open(_ request: OMGControlOpenRequest) async -> Result<OMGControlOpenOutcome, OMGControlError> {
        switch request.target {
        case .url(let value):
            return openURL(value)
        case .file(let path, let location):
            return await openFile(path: path, location: location, request: request)
        }
    }

    private static func openURL(_ value: String) -> Result<OMGControlOpenOutcome, OMGControlError> {
        let target = UntrustedURL(value)
        switch target.decision {
        case .allow(let url):
            return NSWorkspace.shared.open(url) ? .success(.url) : .failure(.failed("Could not open \(value)"))
        case .confirm(let url):
            UntrustedURLAlert.presentConfirmation(for: url, displayString: target.displayString)
            return .success(.url)
        case .deny(let reason):
            return .failure(.failed(reason.message))
        }
    }

    private static func openFile(
        path: String,
        location: EditorTextLocation?,
        request: OMGControlOpenRequest
    ) async -> Result<OMGControlOpenOutcome, OMGControlError> {
        guard let host = host(pane: request.pane, tab: request.tab, workingDirectory: request.workingDirectory) else {
            return .failure(.unavailable("OMG has no terminal window to open the file in"))
        }
        var isDirectory: ObjCBool = false
        if !FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) {
            guard request.createsMissingFile else { return .failure(.failed("No such file: \(path)")) }
            guard FileManager.default.createFile(atPath: path, contents: Data()) else {
                return .failure(.failed("Cannot create \(path)"))
            }
        } else if isDirectory.boolValue {
            return .failure(.failed("\(path) is a directory"))
        }

        let filesystem = LocalWorkspaceFilesystem(workingDirectory: request.workingDirectory)
        if EditorFileOpening.prefersDefaultApplication(path: path) {
            do {
                try await EditorFileOpening.openExternally(path: path, filesystem: filesystem)
                return .success(.external(path: path))
            } catch {
                return .failure(.failed(error.localizedDescription))
            }
        }
        guard let documentID = try? EditorDocumentID(descriptor: filesystem.descriptor, path: path),
              let destination = EditorPaneDestination.open(
                  in: host.controller,
                  source: host.surface,
                  destination: request.destination ?? host.defaultDestination
              ) else {
            return .failure(.failed("Could not open an editor pane for \(path)"))
        }
        let workspace = EditorWorkspaceStore.shared.workspace(
            for: destination.controller.tabSessionID,
            surfaceID: destination.surface.id
        )
        workspace.open(path: path, filesystem: filesystem, location: location, externalFallback: true)

        let deadline = ContinuousClock.now + loadTimeout
        while workspace.isLoading, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
        if workspace.documents.contains(where: { $0.id == documentID }) {
            focusEditor(workspace)
            return .success(.document(workspace: workspace, id: documentID))
        }
        if workspace.isLoading { return .failure(.timeout("Timed out opening \(path)")) }
        if let message = workspace.errorMessage { return .failure(.failed(message)) }
        return .success(.external(path: path))
    }

    private static func focusEditor(_ workspace: EditorWorkspace) {
        Task { @MainActor [weak workspace] in
            for _ in 0..<40 {
                guard let workspace, workspace.isVisible else { return }
                if workspace.workbenchController.webView?.window != nil {
                    workspace.workbenchController.focus()
                    return
                }
                try? await Task.sleep(for: .milliseconds(25))
            }
        }
    }

    private struct Host {
        let controller: TerminalController
        let surface: Ghostty.SurfaceView
        let defaultDestination: EditorOpenDestination
    }

    private static func host(pane: UUID?, tab: UUID?, workingDirectory: String) -> Host? {
        let configured = OhMyGhosttySettings.shared.editorFileOpenDestination
        if let pane, let (surface, owner) = TerminalHostLookup.surfaceAndHost(for: pane) {
            if let controller = owner as? TerminalController {
                return Host(controller: controller, surface: surface, defaultDestination: configured)
            }
            if let resolution = owner.resolveEditorHost(workingDirectory: workingDirectory),
               let surface = resolution.controller.focusedSurface ?? resolution.controller.surfaceTree.first {
                return Host(
                    controller: resolution.controller,
                    surface: surface,
                    defaultDestination: resolution.createdNewWindow ? .currentPane : configured
                )
            }
        }
        let controllers = TerminalFocusRouter.allTerminalControllers()
        let controller = tab.flatMap { id in controllers.first(where: { $0.tabSessionID == id }) }
            ?? TerminalController.preferredParent
        guard let controller, let surface = controller.focusedSurface ?? controller.surfaceTree.first else {
            return nil
        }
        return Host(controller: controller, surface: surface, defaultDestination: configured)
    }
}
