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

    static let shared = OMGControlService()
    /// The Surface UUID, so a CLI run in a pane can name the pane it runs in.
    nonisolated static let paneEnvironmentKey = "OMG_PANE_ID"

    private static let logger = Logger(subsystem: "com.jischeng.omg", category: "control")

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

    private let server = OMGControlServer()
    private let opener: Opener
    private let backend: OMGControlHostBackend
    /// Serializes `editor.open` / `viewer.open` only; all other RPCs execute independently.
    private var openChain: Task<Void, Never>?
    private var editorWaiters: [UUID: EditorWaiter] = [:]
    /// Multi-observer registry keyed by `paneID -> [Token: Handler]`.
    private var paneObservers: [UUID: [UUID: (PaneObserverEvent) -> Void]] = [:]
    /// Active `pane.events` streaming subscribers keyed by token.
    private var eventSubscribers: [UUID: EventSubscriber] = [:]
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
        exitedCacheCapacity: Int = 200,
        exitedCacheTTL: TimeInterval = 600
    ) {
        self.opener = opener
        self.backend = backend
        self.exitedPanes = OMGControlExitedPaneCache(capacity: exitedCacheCapacity, ttl: exitedCacheTTL)
    }

    nonisolated static func configure(_ configuration: inout Ghostty.SurfaceConfiguration, pane: UUID) {
        configuration.environmentVariables[paneEnvironmentKey] = pane.uuidString
    }

    var waiterCount: Int { editorWaiters.count }
    var paneObserverCount: Int { paneObservers.values.reduce(0) { $0 + $1.count } }
    var eventSubscriberCount: Int { eventSubscribers.count }
    var exitedPaneCacheCount: Int { exitedPanes.count }

    func start(path: String = OMGControlSocketPath.path()) {
        do {
            try server.start(path: path) { [weak self] frame, connection in
                Task { @MainActor in self?.handle(frame, from: connection) }
            }
        } catch OMGControlServer.Failure.alreadyListening {
            Self.logger.info("control socket is owned by another running instance")
        } catch {
            Self.logger.error("control socket unavailable: \(String(describing: error), privacy: .public)")
        }
    }

    func stop() {
        server.stop()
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
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "command_finished",
            paneID: paneID.uuidString,
            tabID: backend.paneInfo(id: paneID.uuidString, callerPane: nil, callerTab: nil)?.tabID,
            timestampMs: Self.nowMs(),
            exitCode: decoded.exitCode,
            signal: decoded.signal,
            title: nil,
            cwd: nil
        ))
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
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "child_exited",
            paneID: paneID.uuidString,
            tabID: backend.paneInfo(id: paneID.uuidString, callerPane: nil, callerTab: nil)?.tabID,
            timestampMs: Self.nowMs(),
            exitCode: decoded.exitCode,
            signal: decoded.signal,
            title: nil,
            cwd: nil
        ))
    }

    func notifyPaneClosed(paneID: UUID) {
        guard closedPaneTokens.insert(paneID).inserted else { return }
        lastCommandExitCode.removeValue(forKey: paneID)
        let observers = paneObservers.removeValue(forKey: paneID) ?? [:]
        for (_, handler) in observers {
            handler(.closed)
        }
        emitPaneEvent(OMGControlPaneEventPayload(
            event: "closed",
            paneID: paneID.uuidString,
            tabID: nil,
            timestampMs: Self.nowMs(),
            exitCode: nil,
            signal: nil,
            title: nil,
            cwd: nil
        ))
    }

    // MARK: - Frame Dispatch

    func handle(_ frame: Data, from connection: OMGControlConnection) {
        let request: OMGControlRequest
        switch OMGControlFrame.decodeRequest(frame) {
        case .failure(let response):
            connection.send(response.frame())
            return
        case .success(let value):
            request = value
        }
        guard let method = request.typedMethod else {
            connection.send(OMGControlResponse.failure(request.id, .methodNotFound(request.method)).frame())
            return
        }

        // Keep `openChain` exclusively for `editor.open` / `viewer.open` so slow
        // file loads never block terminal automation RPCs.
        if method == .editorOpen || method == .viewerOpen {
            handleEditorOrViewerOpen(method: method, request: request, connection: connection)
            return
        }

        // All other RPCs run independently.
        Task { @MainActor [weak self] in
            await self?.dispatch(method: method, request: request, connection: connection)
        }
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
        connection: OMGControlConnection
    ) async {
        do {
            switch method {
            case .ping:
                let result = OMGControlPingResult(
                    ok: true,
                    protocolVersion: OMGControlProtocol.protocolVersion,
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
                    protocolVersion: OMGControlProtocol.protocolVersion,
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

            case .workspaceList:
                let workspaces = backend.listWorkspaces()
                connection.send(OMGControlResponse.success(request.id, ["workspaces": workspaces]).frame())

            case .workspaceSwitch:
                let params = try request.decodeParams(OMGControlWorkspaceSwitchParams.self)
                let ws = try backend.switchWorkspace(params.workspace)
                connection.send(OMGControlResponse.success(request.id, ["workspace": ws]).frame())

            case .workspaceNew:
                let params = try request.decodeParams(OMGControlWorkspaceNewParams.self)
                let ws = try backend.newWorkspace(name: params.name, switchToNew: params.switch ?? true)
                connection.send(OMGControlResponse.success(request.id, ["workspace": ws]).frame())

            case .windowList:
                let params = try request.decodeParams(OMGControlWindowListParams.self)
                let windows = backend.listWindows(workspace: params.workspace, allWorkspaces: params.allWorkspaces ?? false)
                connection.send(OMGControlResponse.success(request.id, ["windows": windows]).frame())

            case .windowNew:
                let params = try request.decodeParams(OMGControlWindowNewParams.self)
                let created = try backend.newWindow(params)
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
                connection.send(OMGControlResponse.success(request.id, ["window": win]).frame())

            case .windowClose:
                let params = try request.decodeParams(OMGControlWindowTargetParams.self)
                let id = try backend.closeWindow(params)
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
                connection.send(OMGControlResponse.success(request.id, ["tab": tab]).frame())

            case .tabClose:
                let params = try request.decodeParams(OMGControlTabTargetParams.self)
                let id = try backend.closeTab(params)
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
                let created = try backend.splitPane(params, waitAfterCommand: false)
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
                let pane = try backend.focusPane(id: paneID)
                connection.send(OMGControlResponse.success(request.id, ["pane": pane]).frame())

            case .paneClose:
                let params = try request.decodeParams(OMGControlPaneTargetParams.self)
                let id = try backend.closePane(params)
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
                let zoomed = try backend.zoomPane(params)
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
                let sent = try backend.sendToPane(params)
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
                let result = try backend.readPane(params)
                connection.send(OMGControlResponse.success(request.id, result).frame())

            case .paneWait:
                let params = try request.decodeParams(OMGControlPaneWaitParams.self)
                try handlePaneWait(params: params, id: request.id, connection: connection)

            case .paneEvents:
                let params = try request.decodeParams(OMGControlPaneEventsParams.self)
                try handlePaneEvents(params: params, id: request.id, connection: connection)

            case .run:
                let params = try request.decodeParams(OMGControlRunParams.self)
                try handleRun(params: params, id: request.id, connection: connection)

            case .quickTerminalToggle:
                let visible = try backend.quickTerminal(action: .toggle)
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .quickTerminalShow:
                let visible = try backend.quickTerminal(action: .show)
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .quickTerminalHide:
                let visible = try backend.quickTerminal(action: .hide)
                connection.send(OMGControlResponse.success(request.id, ["visible": visible]).frame())

            case .editorOpen, .viewerOpen:
                break
            }
        } catch let error as OMGControlError {
            connection.send(OMGControlResponse.failure(request.id, error).frame())
        } catch {
            connection.send(OMGControlResponse.failure(request.id, .failed(error.localizedDescription)).frame())
        }
    }

    // MARK: - pane.wait

    private func handlePaneWait(
        params: OMGControlPaneWaitParams,
        id: OMGControlID,
        connection: OMGControlConnection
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
            connection: connection
        ) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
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
        connection: OMGControlConnection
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
            connection: connection
        ) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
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
    }

    private func registerPaneWaiter(
        paneID: UUID,
        until: String,
        timeoutMs: Int?,
        connection: OMGControlConnection,
        completion: @escaping (PaneWaitOutcome) -> Void
    ) {
        let token = UUID()
        var finished = false
        var timeoutTask: Task<Void, Never>?

        let resolve: (PaneWaitOutcome) -> Void = { [weak self] outcome in
            guard !finished else { return }
            finished = true
            timeoutTask?.cancel()
            timeoutTask = nil
            self?.removePaneObserver(paneID: paneID, token: token)
            completion(outcome)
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

        connection.onClose { [weak self] in
            Task { @MainActor in
                finished = true
                timeoutTask?.cancel()
                timeoutTask = nil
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
            wait(for: document, in: workspace, connection: connection) {
                connection.send(OMGControlResponse.success(id, ["status": "closed", "path": document.path]).frame())
            }
        }
    }

    private func wait(
        for document: EditorDocumentID,
        in workspace: EditorWorkspace,
        connection: OMGControlConnection,
        finish: @escaping () -> Void
    ) {
        let token = UUID()
        let key = ObjectIdentifier(workspace)
        editorWaiters[token] = EditorWaiter(workspace: key, document: document, finish: finish)
        workspace.onDocumentRemoved = { [weak self] removed in
            self?.finishEditorWaiters(in: key) { $0 == removed.id }
        }
        workspace.onWorkspaceCleared = { [weak self] in
            self?.finishEditorWaiters(in: key) { _ in true }
        }
        connection.onClose { [weak self] in
            Task { @MainActor in self?.editorWaiters.removeValue(forKey: token) }
        }
    }

    private func finishEditorWaiters(in workspace: ObjectIdentifier, where matches: (EditorDocumentID) -> Bool) {
        for (token, waiter) in editorWaiters where waiter.workspace == workspace && matches(waiter.document) {
            editorWaiters.removeValue(forKey: token)
            waiter.finish()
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
