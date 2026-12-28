import AppKit
import Foundation
import GhosttyKit

/// A close request survives pane destruction and app exit. It is removed only
/// after the host confirms cleanup; a disconnected pane is never proof of exit.
struct SessionRuntimeCloseRequest: Codable, Equatable {
    let pane: UUID
    let descriptor: SessionRuntimeDescriptor
}

@MainActor
final class SessionRuntimeCloseQueue: ObservableObject {
    static let shared = SessionRuntimeCloseQueue(url: OMGApplicationEnvironment.isRunningTests ? nil :
        OMGApplicationEnvironment.applicationSupportURL().appendingPathComponent("session-runtime/pending-closes.json"))
    private let url: URL?
    @Published private(set) var requests: [SessionRuntimeCloseRequest] = []
    private var loadError: Error?
    private var timer: Timer?
    private var running = false
    private var stopped = false
    private var activeCloseProcess: Process?

    init(url: URL?) {
        self.url = url
        do {
            if let url, FileManager.default.fileExists(atPath: url.path) {
                requests = try JSONDecoder().decode([SessionRuntimeCloseRequest].self, from: Data(contentsOf: url))
            }
        } catch { loadError = error }
    }

    private func save(_ value: [SessionRuntimeCloseRequest]) throws {
        guard let url else {
            requests = value
            return
        }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let staging = url.deletingLastPathComponent().appendingPathComponent(".pending-close-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: staging) }
        try SessionRuntimeBridgeStorage.writePrivateFile(at: staging, data: JSONEncoder().encode(value), permissions: 0o600)
        guard rename(staging.path, url.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        requests = value
    }

    func enqueue(_ additions: [SessionRuntimeCloseRequest]) throws {
        if let loadError { throw loadError }
        var next = requests
        for request in additions where !next.contains(request) { next.append(request) }
        try save(next)
        for request in additions {
            SessionRuntimeHistoryStore.remove(for: request.descriptor, paneID: request.pane)
        }
    }

    func acknowledge(_ request: SessionRuntimeCloseRequest) throws {
        SessionRuntimeHistoryStore.remove(for: request.descriptor, paneID: request.pane)
        try save(requests.filter { $0 != request })
    }

    func start() {
        guard url != nil, timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
            Task { @MainActor in SessionRuntimeCloseQueue.shared.retry() }
        }
        retry()
        MobileAccessController.shared.resumeIfEnabled()
    }

    func stop() {
        stopped = true
        timer?.invalidate()
        timer = nil
        if let process = activeCloseProcess, process.isRunning { process.terminate() }
    }

    nonisolated static func effectiveDescriptorForClose(
        _ descriptor: SessionRuntimeDescriptor,
        applicationSupportRoot: URL? = nil,
        resources: URL? = Bundle.main.resourceURL
    ) -> SessionRuntimeDescriptor {
        guard descriptor.isLocal || descriptor.usesUnifiedRemoteHost else { return descriptor }
        let normalization = SessionRuntimeConnections.restoreNormalization(
            descriptor,
            applicationSupportRoot: applicationSupportRoot,
            resources: resources
        )
        return normalization.handoffSourceDescriptor == nil ? normalization.descriptor : descriptor
    }

    private func launchClose(_ request: SessionRuntimeCloseRequest, socket prepared: URL? = nil) throws -> Process {
        let effectiveDescriptor = Self.effectiveDescriptorForClose(request.descriptor)
        let socket = try prepared ?? SessionRuntimeConnections.shared.prepare(effectiveDescriptor, interactive: false)
        let process = Process()
        process.executableURL = SessionRuntimeConnections.resources.appendingPathComponent("omgd")
        process.arguments = ["close-local", socket.path, request.pane.uuidString.lowercased()]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        return process
    }

    /// Persist before calling. Every request is sent independently so one
    /// unreachable host cannot hold up cleanup on the other hosts.
    func finishForQuit(
        sockets: [UUID: URL] = [:],
        timeout: Duration = .seconds(2),
        launch: ((SessionRuntimeCloseRequest) throws -> Process)? = nil
    ) async {
        guard !requests.isEmpty else { return }
        stop()
        // End remote viewers before their local carriers. Password-authenticated
        // inline sessions can use the already authenticated relay socket.
        for local in [false, true] {
            await finishForQuit(requests.filter { $0.descriptor.isLocal == local },
                                sockets: sockets, timeout: timeout, launch: launch)
        }
    }

    private func finishForQuit(
        _ requests: [SessionRuntimeCloseRequest],
        sockets: [UUID: URL],
        timeout: Duration,
        launch: ((SessionRuntimeCloseRequest) throws -> Process)?
    ) async {
        var pending: [(SessionRuntimeCloseRequest, URL?)] = []
        for request in requests {
            if launch != nil {
                pending.append((request, nil))
            } else if let socket = sockets[request.pane], FileManager.default.fileExists(atPath: socket.path) {
                pending.append((request, socket))
            } else if let socket = try? SessionRuntimeConnections.shared.prepare(
                Self.effectiveDescriptorForClose(request.descriptor),
                interactive: false
            ) {
                pending.append((request, socket))
            }
        }
        var helpers: [(SessionRuntimeCloseRequest, Process)] = []
        var prepared: [UUID: URL] = [:]
        for (request, socket) in pending { prepared[request.pane] = socket }
        var attempts: [UUID: Int] = [:]
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: timeout)
        while !pending.isEmpty || !helpers.isEmpty {
            for (request, socket) in pending {
                guard helpers.count < 16 else { break }
                guard launch != nil || socket.map({ FileManager.default.fileExists(atPath: $0.path) }) == true else { continue }
                if let process = try? (launch.map { try $0(request) } ?? launchClose(request, socket: socket)) {
                    helpers.append((request, process))
                    attempts[request.pane, default: 0] += 1
                }
                pending.removeAll { $0.0 == request }
            }
            var waiting: [(SessionRuntimeCloseRequest, Process)] = []
            for (request, process) in helpers {
                if process.isRunning {
                    waiting.append((request, process))
                } else {
                    process.waitUntilExit()
                    if process.terminationStatus == 0 {
                        try? acknowledge(request)
                    } else if attempts[request.pane, default: 0] < 3 {
                        pending.append((request, prepared[request.pane]))
                    }
                }
            }
            helpers = waiting
            if pending.isEmpty && helpers.isEmpty || clock.now >= deadline { break }
            do { try await Task.sleep(for: .milliseconds(10)) } catch { break }
        }
        for (_, process) in helpers where process.isRunning {
            process.terminate()
        }
    }

    func retry() {
        guard url != nil, !stopped, !running, !requests.isEmpty else { return }
        running = true
        Task { @MainActor in
            defer { running = false }
            for request in requests {
                guard !stopped else { break }
                do {
                    let process = try launchClose(request)
                    activeCloseProcess = process
                    let success = await Task.detached {
                        process.waitUntilExit()
                        return process.terminationStatus == 0
                    }.value
                    activeCloseProcess = nil
                    if success { try acknowledge(request) }
                } catch {
                    // Keep durable intent. A later retry/startup can authenticate
                    // using the normal connection path without silently dropping it.
                }
            }
        }
    }
}

@MainActor
final class SessionRuntimeDeferredCloseRegistry: ObservableObject {
    static let shared = SessionRuntimeDeferredCloseRegistry()

    struct Pending {
        let requests: [SessionRuntimeCloseRequest]
        let surfaces: [Weak<Ghostty.SurfaceView>]
    }

    @Published private var pending: [UUID: Pending] = [:]

    var pendingCount: Int { pending.count }
    var pendingRequests: [SessionRuntimeCloseRequest] { pending.values.flatMap(\.requests) }
    var pendingPaneIDs: Set<UUID> {
        Set(pendingRequests.map(\.pane))
    }

    func register(
        requests: [SessionRuntimeCloseRequest],
        surfaces: [Ghostty.SurfaceView]
    ) -> UUID {
        let token = UUID()
        pending[token] = Pending(
            requests: requests,
            surfaces: surfaces.map(Weak.init)
        )
        return token
    }

    func take(_ token: UUID) -> Pending? {
        pending.removeValue(forKey: token)
    }

    func takeAll() -> [Pending] {
        let all = Array(pending.values)
        pending.removeAll()
        return all
    }
}

enum SessionRuntimeClose {
    @MainActor
    private static func requests(
        for node: SplitTree<Ghostty.SurfaceView>.Node
    ) -> [SessionRuntimeCloseRequest] {
        node.leaves().flatMap { view -> [SessionRuntimeCloseRequest] in
            guard view.pendingRevisionHandoff == nil else { return [] }
            var result = view.runtimeDescriptor.map { [SessionRuntimeCloseRequest(pane: view.id, descriptor: $0)] } ?? []
            if let inline = view.runtimeInlineSession {
                result.append(.init(pane: inline.pane, descriptor: inline.descriptor))
            }
            return result
        }
    }

    @MainActor
    static func close(_ node: SplitTree<Ghostty.SurfaceView>.Node) -> Bool {
        let requests = requests(for: node)
        guard !requests.isEmpty else { return true }
        do {
            try commitRequests(requests, surfaces: node.leaves())
            return true
        } catch {
            NSAlert(error: error).runModal()
            return false
        }
    }

    /// Suspends runtime attachment without closing the underlying session so an
    /// undo within `undo-timeout` can reattach seamlessly. Call `cancelDeferredClose`
    /// on undo or `commitDeferredClose` when the undo expires.
    @MainActor
    static func deferClose(_ node: SplitTree<Ghostty.SurfaceView>.Node) -> UUID? {
        let requests = requests(for: node)
        guard !requests.isEmpty else { return nil }
        let leaves = node.leaves()
        for view in leaves where view.runtimeDescriptor != nil {
            view.suspendRuntimeAttachment()
        }
        SessionRuntimeBackgroundStore.shared.suppressClosing(paneIDs: requests.map(\.pane))
        return SessionRuntimeDeferredCloseRegistry.shared.register(
            requests: requests,
            surfaces: leaves
        )
    }

    @MainActor
    static func cancelDeferredClose(_ token: UUID?) {
        guard let token,
              let pending = SessionRuntimeDeferredCloseRegistry.shared.take(token) else { return }
        SessionRuntimeBackgroundStore.shared.unsuppressClosing(
            paneIDs: pending.requests.map(\.pane)
        )
    }

    @MainActor
    static func commitDeferredClose(_ token: UUID?) {
        guard let token,
              let pending = SessionRuntimeDeferredCloseRegistry.shared.take(token) else { return }
        commit(pending)
    }

    @MainActor
    static func flushDeferredCloses() {
        for pending in SessionRuntimeDeferredCloseRegistry.shared.takeAll() { commit(pending) }
    }

    @MainActor
    private static func commit(_ pending: SessionRuntimeDeferredCloseRegistry.Pending) {
        do {
            try commitRequests(pending.requests, surfaces: pending.surfaces.compactMap(\.value))
        } catch {
            SessionRuntimeBackgroundStore.shared.unsuppressClosing(paneIDs: pending.requests.map(\.pane))
            SessionRuntimeBackgroundStore.shared.refresh()
            Ghostty.logger.error("Failed to queue deferred session close: \(error.localizedDescription, privacy: .private)")
        }
    }

    @MainActor
    private static func commitRequests(
        _ requests: [SessionRuntimeCloseRequest],
        surfaces: [Ghostty.SurfaceView]
    ) throws {
        guard !requests.isEmpty else { return }
        try SessionRuntimeCloseQueue.shared.enqueue(requests)
        SessionRuntimeBackgroundStore.shared.suppressClosing(paneIDs: requests.map(\.pane))
        // Compatibility: older pinned hosts understand only the existing
        // attached Close frame. Keep intent pending until a host can confirm.
        for view in surfaces where view.runtimeDescriptor != nil {
            if let surface = view.surface { ghostty_surface_close_session(surface) }
        }
        SessionRuntimeCloseQueue.shared.start()
        SessionRuntimeCloseQueue.shared.retry()
    }
}

struct ClosedTabReopenEntry {
    let workingDirectory: String?
    let workspaceID: UUID
    let windowSessionID: UUID
    let workspaceGroupID: UUID
    let tabIndex: Int?
    let frame: NSRect
    let tabColor: TerminalTabColor
    let tabLayout: Ghostty.Config.MacOSTabLayout
    weak var workspaceCoordinator: TerminalWorkspaceCoordinator?
}

/// Keeps lightweight reopen metadata after a closed tab/split's live-session
/// undo window expires so a subsequent Cmd+Shift+T / Cmd+Z opens a fresh
/// terminal in the same directory and workspace.
@MainActor
final class ClosedTabReopenHistory {
    static let shared = ClosedTabReopenHistory()
    static let maxEntries = 20

    private(set) var entries: [ClosedTabReopenEntry] = []

    var canReopen: Bool { !entries.isEmpty }

    func record(_ entry: ClosedTabReopenEntry) {
        entries.append(entry)
        if entries.count > Self.maxEntries {
            entries.removeFirst(entries.count - Self.maxEntries)
        }
    }

    func clear() {
        entries.removeAll()
    }

    @discardableResult
    func reopenLast(ghostty: Ghostty.App) -> Bool {
        guard let entry = entries.popLast() else { return false }
        guard TerminalController.reopenClosedTerminal(ghostty, from: entry) != nil else {
            // A refused or rolled-back reopen (for example during a native
            // fullscreen handoff) keeps the entry so the user can retry.
            entries.append(entry)
            return false
        }
        return true
    }
}
