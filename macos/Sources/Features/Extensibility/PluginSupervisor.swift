import Combine
import Foundation
import OSLog

// MARK: - Plugin Runtime Status

/// Runtime supervision state of a single third-party plugin instance.
enum PluginRuntimeState: String, Codable, Equatable, Sendable {
    case idle
    case starting
    case running
    case backoff
    case disabled
}

/// Snapshot of a single discovered third-party plugin's runtime status.
struct PluginRuntimeStatus: Equatable, Sendable, Identifiable {
    var id: String { plugin.manifest.id }
    let plugin: DiscoveredPluginV2
    let enabled: Bool
    let state: PluginRuntimeState
    let generation: UInt64
    let pid: Int32?
    let lastError: String?
    let lastErrorAtMs: Int64?
    let crashCount: Int
    let disabledByCrash: Bool
}

// MARK: - Configuration

struct PluginSupervisorConfiguration: Sendable {
    var channel: String
    var pluginsDirectoryURL: URL?
    var pluginDataRootURL: URL?
    var stateDirURL: URL?
    var resourcesLuaURL: URL?
    var hostVersion: String
    var readyTimeoutSeconds: TimeInterval
    var baseBackoffSeconds: TimeInterval
    var maxBackoffSeconds: TimeInterval
    var maxCrashesInWindow: Int
    var crashWindowSeconds: TimeInterval

    init(
        channel: String = OMGApplicationEnvironment.channel(),
        pluginsDirectoryURL: URL? = nil,
        pluginDataRootURL: URL? = nil,
        stateDirURL: URL? = nil,
        resourcesLuaURL: URL? = nil,
        hostVersion: String = PluginManifestV2Loader.currentHostAppVersion(),
        readyTimeoutSeconds: TimeInterval = LuaRuntimeSupervisor.defaultReadyTimeoutSeconds,
        baseBackoffSeconds: TimeInterval = LuaRuntimeSupervisor.defaultBaseBackoffSeconds,
        maxBackoffSeconds: TimeInterval = LuaRuntimeSupervisor.defaultMaxBackoffSeconds,
        maxCrashesInWindow: Int = LuaRuntimeSupervisor.defaultMaxCrashesInWindow,
        crashWindowSeconds: TimeInterval = LuaRuntimeSupervisor.defaultCrashWindowSeconds
    ) {
        self.channel = OMGControlSocketPath.normalizedChannel(channel)
        self.pluginsDirectoryURL = pluginsDirectoryURL
        self.pluginDataRootURL = pluginDataRootURL
        self.stateDirURL = stateDirURL
        self.resourcesLuaURL = resourcesLuaURL
        self.hostVersion = hostVersion
        self.readyTimeoutSeconds = max(0.05, readyTimeoutSeconds)
        self.baseBackoffSeconds = max(0.001, baseBackoffSeconds)
        self.maxBackoffSeconds = max(baseBackoffSeconds, maxBackoffSeconds)
        self.maxCrashesInWindow = max(1, maxCrashesInWindow)
        self.crashWindowSeconds = max(1.0, crashWindowSeconds)
    }
}

// MARK: - Plugin Supervisor

/// Supervises isolated per-plugin `omg-lua` child processes (`docs/omg-extensibility-design.md` Section 13.3):
/// - Spawns zero processes when no third-party plugins are enabled.
/// - Runs each enabled plugin in its own `omg-lua serve --instance plugin:<id> --plugin-dir <dir>` process.
/// - Authenticates each process with a one-time token + peer PID check and binds its `granted` capabilities
///   to `manifest ∩ user grant` via `PluginAuthorizationStore`.
/// - Isolates crashes per plugin: 5 crashes within 2 minutes disables ONLY the crashing plugin while
///   sibling plugins and the `user` `init.lua` instance continue running unaffected.
@MainActor
final class PluginSupervisor: ObservableObject {
    typealias EventEmitter = @MainActor (_ topic: OMGControlEventTopic, _ data: OMGControlJSON) -> Void

    static let shared = PluginSupervisor()
    private static let logger = Logger(subsystem: "com.jischeng.omg", category: "plugin-supervisor")

    private final class ManagedPluginProcess {
        let pluginID: String
        let generation: UInt64
        let token: String
        let process: LuaProcessHandle
        var connectionID: ObjectIdentifier?
        var intentionallyTerminated = false

        init(pluginID: String, generation: UInt64, token: String, process: LuaProcessHandle) {
            self.pluginID = pluginID
            self.generation = generation
            self.token = token
            self.process = process
        }
    }

    private final class PluginSlot {
        var plugin: DiscoveredPluginV2
        var state: PluginRuntimeState = .idle
        var activeGeneration: UInt64 = 0
        var nextGeneration: UInt64 = 1
        var activeProcess: ManagedPluginProcess?
        var pendingProcess: ManagedPluginProcess?
        var readinessTimeoutTask: Task<Void, Never>?
        var backoffTask: Task<Void, Never>?
        var crashTimestamps: [Date] = []
        var consecutiveCrashCount = 0
        var lastError: String?
        var lastErrorAtMs: Int64?

        init(plugin: DiscoveredPluginV2) {
            self.plugin = plugin
        }
    }

    @Published private(set) var discoveredPlugins: [DiscoveredPluginV2] = []
    @Published private(set) var discoveryFailures: [PluginDiscoveryFailure] = []
    @Published private(set) var statuses: [String: PluginRuntimeStatus] = [:]

    let configuration: PluginSupervisorConfiguration
    let authorizationStore: PluginAuthorizationStore

    private let pluginsDirectoryURL: URL
    private let pluginDataRootURL: URL
    private let stateDirURL: URL
    private let resourcesLuaURL: URL?
    private let socketPathProvider: () -> String
    private let binaryPathProvider: () -> String?
    private let launcher: LuaProcessLauncher
    private let fileManager: FileManager
    private let actionRegistry: ExtensionActionRegistry
    private let uiPromptCoordinator: OMGControlUIPromptCoordinator
    private let nowProvider: () -> Date
    private var eventEmitter: EventEmitter?

    private var slots: [String: PluginSlot] = [:]
    private var isStopped = false

    init(
        configuration: PluginSupervisorConfiguration = PluginSupervisorConfiguration(),
        authorizationStore: PluginAuthorizationStore = .shared,
        launcher: LuaProcessLauncher = FoundationLuaProcessLauncher(),
        socketPathProvider: (() -> String)? = nil,
        binaryPathProvider: (() -> String?)? = nil,
        nowProvider: @escaping () -> Date = Date.init
    ) {
        self.configuration = configuration
        self.authorizationStore = authorizationStore
        self.pluginsDirectoryURL = configuration.pluginsDirectoryURL
            ?? PluginManifestV2Loader.pluginsDirectoryURL(channel: configuration.channel)
        self.pluginDataRootURL = configuration.pluginDataRootURL
            ?? PluginManifestV2Loader.pluginDataRootURL(channel: configuration.channel)
        self.stateDirURL = configuration.stateDirURL
            ?? LuaRuntimePaths.stateDirectoryURL(channel: configuration.channel)
        self.resourcesLuaURL = configuration.resourcesLuaURL
            ?? LuaRuntimePaths.bundledLuaResourcesURL()
        self.socketPathProvider = socketPathProvider
            ?? { OMGControlSocketPath.path(channel: configuration.channel) }
        self.binaryPathProvider = binaryPathProvider
            ?? { LuaRuntimePaths.executableBinaryPath() }
        self.launcher = launcher
        self.fileManager = .default
        self.actionRegistry = .shared
        self.uiPromptCoordinator = .shared
        self.nowProvider = nowProvider
    }

    /// Attaches this supervisor to `service` so plugin tokens, readiness, and disconnects are routed here.
    func attach(to service: OMGControlService) {
        service.pluginSupervisor = self
        eventEmitter = { [weak service] topic, data in
            service?.emitEvent(topic: topic, data: data)
        }
    }

    /// Re-scans `<AppSupport>/<channel>/Plugins/` for manifest v2 packages.
    @discardableResult
    func refreshDiscovery() -> PluginDiscoveryReport {
        let report = PluginManifestV2Loader.discover(
            pluginsDirectoryURL: pluginsDirectoryURL,
            dataRootURL: pluginDataRootURL,
            hostVersion: configuration.hostVersion,
            fileManager: fileManager
        )
        discoveredPlugins = report.plugins
        discoveryFailures = report.failures

        let discoveredByID = Dictionary(uniqueKeysWithValues: report.plugins.map { ($0.manifest.id, $0) })

        // Stop and remove slots for plugins removed from disk.
        for existingID in Array(slots.keys) where discoveredByID[existingID] == nil {
            stopSlot(pluginID: existingID)
            slots.removeValue(forKey: existingID)
        }

        // Add or update discovered slots.
        for plugin in report.plugins {
            if let slot = slots[plugin.manifest.id] {
                slot.plugin = plugin
            } else {
                slots[plugin.manifest.id] = PluginSlot(plugin: plugin)
            }
        }

        publishStatuses()
        return report
    }

    /// Starts supervised `omg-lua` instances for all enabled third-party plugins.
    /// Spawns zero processes when no plugins are enabled.
    func startIfNeeded() {
        isStopped = false
        refreshDiscovery()
        for plugin in discoveredPlugins {
            let id = plugin.manifest.id
            guard authorizationStore.isEnabled(id) else { continue }
            guard let slot = slots[id], slot.state != .disabled else { continue }
            guard slot.activeProcess == nil, slot.pendingProcess == nil else { continue }
            launchPlugin(slot)
        }
        publishStatuses()
    }

    /// Stops all managed third-party plugin processes.
    func stop() {
        isStopped = true
        for id in Array(slots.keys) {
            stopSlot(pluginID: id)
        }
        publishStatuses()
    }

    /// Enables or disables a plugin and starts/stops ONLY that plugin's isolated process.
    func setPluginEnabled(_ enabled: Bool, pluginID: String) throws {
        try authorizationStore.setEnabled(enabled, for: pluginID)
        if enabled {
            isStopped = false
            if slots[pluginID] == nil {
                refreshDiscovery()
            }
            if let slot = slots[pluginID] {
                if slot.state == .disabled {
                    slot.crashTimestamps.removeAll()
                    slot.consecutiveCrashCount = 0
                }
                if slot.activeProcess == nil, slot.pendingProcess == nil {
                    launchPlugin(slot)
                }
            }
        } else {
            stopSlot(pluginID: pluginID)
        }
        publishStatuses()
    }

    /// Re-enables a crash-disabled plugin (clearing its crash history) and launches it.
    func reEnablePlugin(_ pluginID: String) throws {
        try authorizationStore.setEnabled(true, for: pluginID)
        isStopped = false
        if slots[pluginID] == nil {
            refreshDiscovery()
        }
        guard let slot = slots[pluginID] else { return }
        stopSlot(pluginID: pluginID)
        slot.crashTimestamps.removeAll()
        slot.consecutiveCrashCount = 0
        slot.lastError = nil
        slot.lastErrorAtMs = nil
        launchPlugin(slot)
        publishStatuses()
    }

    /// Restarts an already-enabled plugin (e.g. after capability grants changed).
    func reloadPlugin(_ pluginID: String) {
        guard authorizationStore.isEnabled(pluginID),
              let slot = slots[pluginID],
              slot.state != .disabled else {
            return
        }
        stopSlot(pluginID: pluginID)
        launchPlugin(slot)
        publishStatuses()
    }

    /// Returns the runtime status snapshot for a single plugin, if discovered.
    func status(for pluginID: String) -> PluginRuntimeStatus? {
        guard let slot = slots[pluginID] else { return nil }
        return makeStatus(for: slot)
    }

    /// Returns all discovered plugin statuses sorted by plugin ID.
    func allStatuses() -> [PluginRuntimeStatus] {
        discoveredPlugins.compactMap { statuses[$0.manifest.id] }
    }

    /// Active PID for a specific plugin, if running.
    func activePID(for pluginID: String) -> pid_t? {
        slots[pluginID]?.activeProcess?.process.pid
    }

    /// Pending PID for a specific plugin, if starting.
    func pendingPID(for pluginID: String) -> pid_t? {
        slots[pluginID]?.pendingProcess?.process.pid
    }

    /// Computes exponential crash backoff delay: `min(base * 2^(attempt - 1), max)`.
    func backoffDelay(forCrashAttempt attempt: Int) -> TimeInterval {
        let exponent = max(0, attempt - 1)
        let raw = configuration.baseBackoffSeconds * pow(2.0, Double(exponent))
        return min(raw, configuration.maxBackoffSeconds)
    }

    // MARK: - Control Service Hooks

    /// Verifies `(token, peerPID)` presented in `client.hello` for any managed plugin process.
    func verifyToken(_ token: String, peerPID: pid_t) -> OMGControlTokenAuthResult? {
        guard !token.isEmpty, peerPID > 0 else { return nil }
        for slot in slots.values {
            let matchesPending = slot.pendingProcess?.token == token && slot.pendingProcess?.process.pid == peerPID
            let matchesActive = slot.activeProcess?.token == token && slot.activeProcess?.process.pid == peerPID
            if matchesPending || matchesActive {
                let allowed = authorizationStore.grantedControlCapabilities(for: slot.plugin.manifest)
                return OMGControlTokenAuthResult(
                    principal: .plugin(id: slot.plugin.manifest.id),
                    allowedCapabilities: allowed
                )
            }
        }
        return nil
    }

    /// Associates a freshly authenticated control connection with its managed plugin process.
    func didAuthenticateConnection(
        _ connectionID: ObjectIdentifier,
        token: String,
        peerPID: pid_t
    ) {
        for slot in slots.values {
            if let pending = slot.pendingProcess, pending.token == token, pending.process.pid == peerPID {
                pending.connectionID = connectionID
                return
            }
            if let active = slot.activeProcess, active.token == token, active.process.pid == peerPID {
                active.connectionID = connectionID
                return
            }
        }
    }

    /// Returns `true` while `connectionID` belongs to an uncommitted pending plugin process.
    func isPendingConnection(_ connectionID: ObjectIdentifier) -> Bool {
        slots.values.contains { $0.pendingProcess?.connectionID == connectionID }
    }

    /// Handles `client.ready {generation}` for a managed plugin process.
    func handleClientReady(
        generation: UInt64?,
        connectionID: ObjectIdentifier
    ) throws {
        guard let slot = slots.values.first(where: { $0.pendingProcess?.connectionID == connectionID }),
              let pending = slot.pendingProcess else {
            return
        }

        guard let generation, generation == pending.generation else {
            let received = generation.map(String.init) ?? "nil"
            throw OMGControlError.generationConflict(
                "Plugin `\(slot.plugin.manifest.id)` expected generation \(pending.generation), got \(received)"
            )
        }

        slot.readinessTimeoutTask?.cancel()
        slot.readinessTimeoutTask = nil

        let previousActive = slot.activeProcess
        let previousConnID = previousActive?.connectionID

        actionRegistry.commitGeneration(
            newOwnerConnectionID: connectionID,
            previousOwnerConnectionID: previousConnID
        )
        if let previousConnID {
            uiPromptCoordinator.cancelAll(for: previousConnID)
        }

        slot.pendingProcess = nil
        slot.activeProcess = pending
        slot.activeGeneration = pending.generation
        slot.lastError = nil
        slot.lastErrorAtMs = nil
        slot.consecutiveCrashCount = 0
        slot.state = .running

        if let previousActive {
            previousActive.intentionallyTerminated = true
            previousActive.process.terminate()
        }

        publishStatuses()
    }

    /// Called when any control connection closes. Cleans up ONLY the matching plugin if any.
    func handleConnectionClosed(_ connectionID: ObjectIdentifier) {
        guard let slot = slots.values.first(where: {
            $0.pendingProcess?.connectionID == connectionID || $0.activeProcess?.connectionID == connectionID
        }) else {
            return
        }

        if let pending = slot.pendingProcess, pending.connectionID == connectionID, !pending.intentionallyTerminated {
            handlePluginCrash(slot: slot, process: pending, message: "Plugin disconnected before becoming ready")
        }
    }

    // MARK: - Internal Process Lifecycle

    func buildServeArguments(
        for plugin: DiscoveredPluginV2,
        generation: UInt64,
        token: String
    ) -> [String] {
        var args = [
            "serve",
            "--socket", socketPathProvider(),
            "--config", plugin.entryURL.path,
            "--instance", "plugin:\(plugin.manifest.id)",
            "--plugin-dir", plugin.pluginDirectoryURL.path,
            "--generation", String(generation),
            "--token", token,
            "--state-dir", stateDirURL.path,
        ]
        if let resourcesLuaURL {
            args.append(contentsOf: ["--resources-lua", resourcesLuaURL.path])
        }
        return args
    }

    private func launchPlugin(_ slot: PluginSlot) {
        let pluginID = slot.plugin.manifest.id
        guard let binaryPath = binaryPathProvider() else {
            recordFailure(slot: slot, message: "Bundled omg-lua binary not found")
            publishStatuses()
            return
        }

        do {
            try fileManager.createDirectory(
                at: stateDirURL,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try fileManager.createDirectory(
                at: slot.plugin.dataDirectoryURL,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            recordFailure(slot: slot, message: "Failed to prepare plugin directories: \(error.localizedDescription)")
            publishStatuses()
            return
        }

        let generation = slot.nextGeneration
        slot.nextGeneration &+= 1
        let token = LuaRuntimeSupervisor.generateToken()
        let arguments = buildServeArguments(for: slot.plugin, generation: generation, token: token)

        let handle: LuaProcessHandle
        do {
            handle = try launcher.launch(executablePath: binaryPath, arguments: arguments) { [weak self] exitCode, stderrOutput in
                Task { @MainActor [weak self] in
                    self?.handleProcessExit(
                        pluginID: pluginID,
                        generation: generation,
                        exitCode: exitCode,
                        stderrOutput: stderrOutput
                    )
                }
            }
        } catch {
            recordFailure(slot: slot, message: "Failed to launch plugin `\(pluginID)`: \(error.localizedDescription)")
            publishStatuses()
            return
        }

        let managed = ManagedPluginProcess(
            pluginID: pluginID,
            generation: generation,
            token: token,
            process: handle
        )
        slot.pendingProcess = managed
        slot.state = .starting

        slot.readinessTimeoutTask?.cancel()
        let timeoutNanos = UInt64(max(1, Int64((configuration.readyTimeoutSeconds * 1_000_000_000).rounded())))
        slot.readinessTimeoutTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: timeoutNanos)
            } catch {
                return
            }
            guard let self,
                  let currentSlot = self.slots[pluginID],
                  currentSlot.pendingProcess === managed else {
                return
            }
            self.handlePluginCrash(
                slot: currentSlot,
                process: managed,
                message: "Plugin `\(pluginID)` timed out waiting for client.ready"
            )
        }
        publishStatuses()
    }

    private func handleProcessExit(
        pluginID: String,
        generation: UInt64,
        exitCode: Int32,
        stderrOutput: String
    ) {
        guard !isStopped, let slot = slots[pluginID] else { return }

        if let pending = slot.pendingProcess, pending.generation == generation {
            guard !pending.intentionallyTerminated else { return }
            let detail = stderrOutput.isEmpty
                ? "Plugin `\(pluginID)` exited with code \(exitCode) while starting"
                : stderrOutput
            handlePluginCrash(slot: slot, process: pending, message: detail)
            return
        }

        if let active = slot.activeProcess, active.generation == generation {
            guard !active.intentionallyTerminated else { return }
            let detail = stderrOutput.isEmpty
                ? "Plugin `\(pluginID)` crashed with exit code \(exitCode)"
                : stderrOutput
            handlePluginCrash(slot: slot, process: active, message: detail)
        }
    }

    private func handlePluginCrash(
        slot: PluginSlot,
        process: ManagedPluginProcess,
        message: String
    ) {
        slot.readinessTimeoutTask?.cancel()
        slot.readinessTimeoutTask = nil

        if slot.pendingProcess === process {
            process.intentionallyTerminated = true
            if let connID = process.connectionID {
                actionRegistry.discardStagedActions(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            process.process.terminate()
            slot.pendingProcess = nil
        }

        if slot.activeProcess === process {
            process.intentionallyTerminated = true
            if let connID = process.connectionID {
                actionRegistry.revokeActions(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            process.process.terminate()
            slot.activeProcess = nil
        }

        let now = nowProvider()
        let cutoff = now.addingTimeInterval(-configuration.crashWindowSeconds)
        slot.crashTimestamps = slot.crashTimestamps.filter { $0 > cutoff }
        slot.crashTimestamps.append(now)
        slot.consecutiveCrashCount += 1

        let pluginID = slot.plugin.manifest.id
        if slot.crashTimestamps.count >= configuration.maxCrashesInWindow {
            slot.state = .disabled
            slot.backoffTask?.cancel()
            slot.backoffTask = nil
            let disabledMessage =
                "Plugin `\(pluginID)` disabled after \(configuration.maxCrashesInWindow) crashes in \(Int(configuration.crashWindowSeconds))s (\(message))"
            recordFailure(slot: slot, message: disabledMessage)
            publishStatuses()
            return
        }

        slot.state = .backoff
        recordFailure(slot: slot, message: message)
        publishStatuses()

        let delay = backoffDelay(forCrashAttempt: slot.consecutiveCrashCount)
        let delayNanos = UInt64(max(1, Int64((delay * 1_000_000_000).rounded())))
        slot.backoffTask?.cancel()
        slot.backoffTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNanos)
            } catch {
                return
            }
            guard let self,
                  !self.isStopped,
                  let currentSlot = self.slots[pluginID],
                  currentSlot.state == .backoff,
                  self.authorizationStore.isEnabled(pluginID) else {
                return
            }
            self.launchPlugin(currentSlot)
        }
    }

    private func stopSlot(pluginID: String) {
        guard let slot = slots[pluginID] else { return }
        slot.readinessTimeoutTask?.cancel()
        slot.readinessTimeoutTask = nil
        slot.backoffTask?.cancel()
        slot.backoffTask = nil

        if let pending = slot.pendingProcess {
            pending.intentionallyTerminated = true
            if let connID = pending.connectionID {
                actionRegistry.discardStagedActions(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            pending.process.terminate()
            slot.pendingProcess = nil
        }
        if let active = slot.activeProcess {
            active.intentionallyTerminated = true
            if let connID = active.connectionID {
                actionRegistry.revokeActions(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            active.process.terminate()
            slot.activeProcess = nil
        }
        if slot.state != .disabled {
            slot.state = .idle
        }
    }

    private func recordFailure(slot: PluginSlot, message: String) {
        slot.lastError = message
        slot.lastErrorAtMs = Int64((nowProvider().timeIntervalSince1970 * 1_000).rounded())
        let pluginID = slot.plugin.manifest.id
        Self.logger.error("Plugin \(pluginID, privacy: .public) failure: \(message, privacy: .public)")

        eventEmitter?(
            .configFailed,
            .object([
                "instance": .string("plugin:\(pluginID)"),
                "message": .string(message),
            ])
        )
    }

    private func makeStatus(for slot: PluginSlot) -> PluginRuntimeStatus {
        let cutoff = nowProvider().addingTimeInterval(-configuration.crashWindowSeconds)
        let recentCrashes = slot.crashTimestamps.filter { $0 > cutoff }.count
        return PluginRuntimeStatus(
            plugin: slot.plugin,
            enabled: authorizationStore.isEnabled(slot.plugin.manifest.id),
            state: slot.state,
            generation: slot.activeGeneration,
            pid: slot.activeProcess?.process.pid,
            lastError: slot.lastError,
            lastErrorAtMs: slot.lastErrorAtMs,
            crashCount: recentCrashes,
            disabledByCrash: slot.state == .disabled
        )
    }

    private func publishStatuses() {
        var next: [String: PluginRuntimeStatus] = [:]
        for (id, slot) in slots {
            next[id] = makeStatus(for: slot)
        }
        statuses = next
    }
}
