import Foundation
import OSLog
import Security
import UserNotifications

// MARK: - Config Status & Reload DTOs

/// Result payload for `config.status`.
struct OMGControlConfigStatusResult: Codable, Equatable, Sendable {
    var state: String
    var generation: UInt64
    var pid: Int32?
    var configPath: String
    var configExists: Bool
    var channel: String
    var lastError: String?
    var lastErrorAtMs: Int64?
    var crashCount: Int
    var disabled: Bool

    enum CodingKeys: String, CodingKey {
        case state, generation, pid, channel, disabled
        case configPath = "config_path"
        case configExists = "config_exists"
        case lastError = "last_error"
        case lastErrorAtMs = "last_error_at_ms"
        case crashCount = "crash_count"
    }
}

/// Result payload for `config.reload`.
struct OMGControlConfigReloadResult: Codable, Equatable, Sendable {
    var ok: Bool
    var generation: UInt64
    var state: String
}

// MARK: - Process Abstraction

/// Running child process handle for `omg-lua`.
protocol LuaProcessHandle: AnyObject, Sendable {
    var pid: pid_t { get }
    var isRunning: Bool { get }
    func terminate()
    func kill()
}

/// Factory that launches `omg-lua` child processes. Injectable for unit tests.
protocol LuaProcessLauncher: Sendable {
    func launch(
        executablePath: String,
        arguments: [String],
        onExit: @escaping @Sendable (_ exitCode: Int32, _ stderrOutput: String) -> Void
    ) throws -> LuaProcessHandle
}

/// Production `Foundation.Process` handle for `omg-lua`.
final class FoundationLuaProcessHandle: LuaProcessHandle, @unchecked Sendable {
    private let process: Process

    init(process: Process) {
        self.process = process
    }

    var pid: pid_t { process.processIdentifier }
    var isRunning: Bool { process.isRunning }

    func terminate() {
        guard process.isRunning else { return }
        process.terminate()
    }

    func kill() {
        guard process.isRunning else { return }
        _ = Darwin.kill(process.processIdentifier, SIGKILL)
    }
}

/// Production launcher that spawns `Contents/Resources/bin/omg-lua`.
final class FoundationLuaProcessLauncher: LuaProcessLauncher, @unchecked Sendable {
    private static let maxCapturedStderrBytes = 16 * 1_024

    func launch(
        executablePath: String,
        arguments: [String],
        onExit: @escaping @Sendable (_ exitCode: Int32, _ stderrOutput: String) -> Void
    ) throws -> LuaProcessHandle {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executablePath)
        process.arguments = arguments

        let stderrPipe = Pipe()
        process.standardError = stderrPipe
        process.standardOutput = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice

        let stderrLock = NSLock()
        let stderrBuffer = NSMutableData()
        stderrPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else { return }
            stderrLock.lock()
            defer { stderrLock.unlock() }
            let remaining = Self.maxCapturedStderrBytes - stderrBuffer.length
            if remaining > 0 {
                stderrBuffer.append(chunk.prefix(remaining))
            }
        }

        process.terminationHandler = { finished in
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            let tail = stderrPipe.fileHandleForReading.readDataToEndOfFile()
            stderrLock.lock()
            let remaining = Self.maxCapturedStderrBytes - stderrBuffer.length
            if remaining > 0, !tail.isEmpty {
                stderrBuffer.append(tail.prefix(remaining))
            }
            let captured = String(data: stderrBuffer as Data, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            stderrLock.unlock()
            onExit(finished.terminationStatus, captured)
        }

        try process.run()
        return FoundationLuaProcessHandle(process: process)
    }
}

// MARK: - Supervisor

/// Supervises the user `omg-lua` child process lifecycle (Section 6.5):
/// - Zero-cost: spawns nothing when `init.lua` does not exist and no plugins are enabled.
/// - Generates one-time random token + verifies peer PID on `client.hello`.
/// - Atomic generation reload (`config.reload`): launches `generation + 1`, commits on
///   `client.ready {generation}`, and terminates the old instance; retains old generation on failure.
/// - Exponential crash backoff (`0.5s * 2^n`, capped at `30s`) with 5-crashes-in-2-minutes disable.
/// - Revokes owned actions and pending UI prompts on disconnect or crash.
@MainActor
final class LuaRuntimeSupervisor {
    enum State: String, Equatable, Sendable {
        case idle
        case starting
        case running
        case reloading
        case backoff
        case disabled
    }

    typealias EventEmitter = @MainActor (_ topic: OMGControlEventTopic, _ data: OMGControlJSON) -> Void
    typealias FailureNotifier = @Sendable (_ title: String, _ body: String) async -> Void
    typealias PluginEnabledChecker = @MainActor () -> Bool

    static let shared = LuaRuntimeSupervisor()
    private static let logger = Logger(subsystem: "com.jischeng.omg", category: "lua-supervisor")

    static let defaultReadyTimeoutSeconds: TimeInterval = 10
    static let defaultBaseBackoffSeconds: TimeInterval = 0.5
    static let defaultMaxBackoffSeconds: TimeInterval = 30.0
    static let defaultMaxCrashesInWindow = 5
    static let defaultCrashWindowSeconds: TimeInterval = 120.0

    private final class ManagedInstance {
        let generation: UInt64
        let token: String
        let process: LuaProcessHandle
        var connectionID: ObjectIdentifier?
        var intentionallyTerminated = false

        init(generation: UInt64, token: String, process: LuaProcessHandle) {
            self.generation = generation
            self.token = token
            self.process = process
        }
    }

    private let channel: String
    private let configURL: URL
    private let stateDirURL: URL
    private let resourcesLuaURL: URL?
    private let socketPathProvider: () -> String
    private let binaryPathProvider: () -> String?
    private let launcher: LuaProcessLauncher
    private let fileManager: FileManager
    private let actionRegistry: ExtensionActionRegistry
    private let uiPromptCoordinator: OMGControlUIPromptCoordinator
    private let keymapStore: OMGKeymapStore
    private let hasEnabledPlugins: PluginEnabledChecker
    private let readyTimeoutSeconds: TimeInterval
    private let baseBackoffSeconds: TimeInterval
    private let maxBackoffSeconds: TimeInterval
    private let maxCrashesInWindow: Int
    private let crashWindowSeconds: TimeInterval
    private let nowProvider: () -> Date
    private var eventEmitter: EventEmitter?
    private let failureNotifier: FailureNotifier

    private(set) var state: State = .idle
    private(set) var activeGeneration: UInt64 = 0
    private(set) var lastError: String?
    private(set) var lastErrorAtMs: Int64?
    private(set) var consecutiveCrashCount = 0

    private var nextGeneration: UInt64 = 1
    private var activeInstance: ManagedInstance?
    private var pendingInstance: ManagedInstance?
    private var readinessTimeoutTask: Task<Void, Never>?
    private var backoffTask: Task<Void, Never>?
    private var crashTimestamps: [Date] = []
    private var reloadWaiters: [CheckedContinuation<OMGControlConfigReloadResult, Error>] = []
    private var isStopped = false

    init(
        channel: String = OMGApplicationEnvironment.channel(),
        configURL: URL? = nil,
        stateDirURL: URL? = nil,
        resourcesLuaURL: URL? = nil,
        socketPathProvider: (() -> String)? = nil,
        binaryPathProvider: (() -> String?)? = nil,
        launcher: LuaProcessLauncher = FoundationLuaProcessLauncher(),
        fileManager: FileManager = .default,
        actionRegistry: ExtensionActionRegistry = .shared,
        uiPromptCoordinator: OMGControlUIPromptCoordinator = .shared,
        keymapStore: OMGKeymapStore = .shared,
        hasEnabledPlugins: @escaping PluginEnabledChecker = { false },
        readyTimeoutSeconds: TimeInterval = defaultReadyTimeoutSeconds,
        baseBackoffSeconds: TimeInterval = defaultBaseBackoffSeconds,
        maxBackoffSeconds: TimeInterval = defaultMaxBackoffSeconds,
        maxCrashesInWindow: Int = defaultMaxCrashesInWindow,
        crashWindowSeconds: TimeInterval = defaultCrashWindowSeconds,
        nowProvider: @escaping () -> Date = Date.init,
        eventEmitter: EventEmitter? = nil,
        failureNotifier: FailureNotifier? = nil
    ) {
        let normalizedChannel = OMGControlSocketPath.normalizedChannel(channel)
        self.channel = normalizedChannel
        self.configURL = configURL ?? LuaRuntimePaths.initLuaURL(channel: normalizedChannel)
        self.stateDirURL = stateDirURL ?? LuaRuntimePaths.stateDirectoryURL(channel: normalizedChannel)
        self.resourcesLuaURL = resourcesLuaURL ?? LuaRuntimePaths.bundledLuaResourcesURL()
        self.socketPathProvider = socketPathProvider ?? { OMGControlSocketPath.path(channel: normalizedChannel) }
        self.binaryPathProvider = binaryPathProvider ?? { LuaRuntimePaths.executableBinaryPath() }
        self.launcher = launcher
        self.fileManager = fileManager
        self.actionRegistry = actionRegistry
        self.uiPromptCoordinator = uiPromptCoordinator
        self.keymapStore = keymapStore
        self.hasEnabledPlugins = hasEnabledPlugins
        self.readyTimeoutSeconds = max(0.05, readyTimeoutSeconds)
        self.baseBackoffSeconds = max(0.001, baseBackoffSeconds)
        self.maxBackoffSeconds = max(baseBackoffSeconds, maxBackoffSeconds)
        self.maxCrashesInWindow = max(1, maxCrashesInWindow)
        self.crashWindowSeconds = max(1.0, crashWindowSeconds)
        self.nowProvider = nowProvider
        self.eventEmitter = eventEmitter
        self.failureNotifier = failureNotifier ?? Self.defaultFailureNotifier
    }

    var activePID: pid_t? { activeInstance?.process.pid }
    var pendingGeneration: UInt64? { pendingInstance?.generation }
    var recentCrashCount: Int {
        let cutoff = nowProvider().addingTimeInterval(-crashWindowSeconds)
        return crashTimestamps.filter { $0 > cutoff }.count
    }

    /// Attaches this supervisor to `service` (registering token verification and event emission).
    func attach(to service: OMGControlService) {
        service.luaSupervisor = self
        service.tokenVerifier = { [weak self] token, peerPID in
            self?.verifyToken(token, peerPID: peerPID)
        }
        eventEmitter = { [weak service] topic, data in
            service?.emitEvent(topic: topic, data: data)
        }
        keymapStore.eventEmitter = { [weak service] topic, data in
            service?.emitEvent(topic: topic, data: data)
        }
    }

    /// Computes exponential crash backoff delay: `min(base * 2^(attempt - 1), max)`.
    func backoffDelay(forCrashAttempt attempt: Int) -> TimeInterval {
        let exponent = max(0, attempt - 1)
        let raw = baseBackoffSeconds * pow(2.0, Double(exponent))
        return min(raw, maxBackoffSeconds)
    }

    /// Zero-cost startup: spawns `omg-lua` ONLY if `init.lua` exists (or plugins are enabled).
    func startIfNeeded() {
        isStopped = false
        guard shouldSpawnRuntime else {
            state = .idle
            return
        }
        guard activeInstance == nil, pendingInstance == nil else { return }
        launchNewGeneration(isReload: false)
    }

    /// Stops all managed `omg-lua` processes and revokes owned actions/prompts.
    func stop() {
        isStopped = true
        readinessTimeoutTask?.cancel()
        readinessTimeoutTask = nil
        backoffTask?.cancel()
        backoffTask = nil

        if let pending = pendingInstance {
            pending.intentionallyTerminated = true
            if let connID = pending.connectionID {
                actionRegistry.discardStagedActions(for: connID)
                keymapStore.discardStaged(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            pending.process.terminate()
            pendingInstance = nil
        }
        if let active = activeInstance {
            active.intentionallyTerminated = true
            if let connID = active.connectionID {
                actionRegistry.revokeActions(for: connID)
                keymapStore.revoke(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            active.process.terminate()
            activeInstance = nil
        }

        let waiters = reloadWaiters
        reloadWaiters.removeAll()
        for waiter in waiters {
            waiter.resume(throwing: OMGControlError.unavailable("Lua runtime supervisor stopped"))
        }
        state = .idle
    }

    /// Atomically reloads `init.lua` (`config.reload`).
    /// Re-enables the runtime if it was previously disabled after 5 crashes.
    func reload() async throws -> OMGControlConfigReloadResult {
        isStopped = false
        backoffTask?.cancel()
        backoffTask = nil

        // Explicit reload re-enables a crash-disabled runtime.
        if state == .disabled {
            crashTimestamps.removeAll()
            consecutiveCrashCount = 0
        }

        // If init.lua was removed (and no plugins enabled), cleanly shut down old instance.
        guard shouldSpawnRuntime else {
            if let active = activeInstance {
                active.intentionallyTerminated = true
                if let connID = active.connectionID {
                    actionRegistry.revokeActions(for: connID)
                    keymapStore.revoke(for: connID)
                    uiPromptCoordinator.cancelAll(for: connID)
                }
                active.process.terminate()
                activeInstance = nil
            }
            activeGeneration = 0
            lastError = nil
            lastErrorAtMs = nil
            state = .idle
            emitConfigReloaded(generation: 0)
            return OMGControlConfigReloadResult(ok: true, generation: 0, state: state.rawValue)
        }

        // Cancel any superseded in-flight pending generation before starting the new one.
        if let existingPending = pendingInstance {
            existingPending.intentionallyTerminated = true
            readinessTimeoutTask?.cancel()
            readinessTimeoutTask = nil
            if let connID = existingPending.connectionID {
                actionRegistry.discardStagedActions(for: connID)
                keymapStore.discardStaged(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            existingPending.process.terminate()
            pendingInstance = nil
        }

        return try await withCheckedThrowingContinuation { continuation in
            reloadWaiters.append(continuation)
            launchNewGeneration(isReload: true)
        }
    }

    /// Returns the current `config.status` snapshot.
    func status() -> OMGControlConfigStatusResult {
        OMGControlConfigStatusResult(
            state: state.rawValue,
            generation: activeGeneration,
            pid: activeInstance?.process.pid,
            configPath: configURL.path,
            configExists: fileManager.fileExists(atPath: configURL.path),
            channel: channel,
            lastError: lastError,
            lastErrorAtMs: lastErrorAtMs,
            crashCount: recentCrashCount,
            disabled: state == .disabled
        )
    }

    // MARK: - Control Service Hooks

    /// Verifies `(token, peerPID)` presented in `client.hello`.
    func verifyToken(_ token: String, peerPID: pid_t) -> OMGControlTokenAuthResult? {
        guard !token.isEmpty, peerPID > 0 else { return nil }
        if let pending = pendingInstance, pending.token == token, pending.process.pid == peerPID {
            return OMGControlTokenAuthResult(
                principal: .user,
                allowedCapabilities: Set(OMGControlCapability.allCases)
            )
        }
        if let active = activeInstance, active.token == token, active.process.pid == peerPID {
            return OMGControlTokenAuthResult(
                principal: .user,
                allowedCapabilities: Set(OMGControlCapability.allCases)
            )
        }
        return nil
    }

    /// Associates a freshly authenticated control connection with its managed instance.
    func didAuthenticateConnection(
        _ connectionID: ObjectIdentifier,
        token: String,
        peerPID: pid_t
    ) {
        if let pending = pendingInstance, pending.token == token, pending.process.pid == peerPID {
            pending.connectionID = connectionID
        } else if let active = activeInstance, active.token == token, active.process.pid == peerPID {
            active.connectionID = connectionID
        }
    }

    /// Returns `true` while `connectionID` belongs to an uncommitted pending generation
    /// so `action.register` stages its actions for atomic swap on `client.ready`.
    func isPendingConnection(_ connectionID: ObjectIdentifier) -> Bool {
        pendingInstance?.connectionID == connectionID
    }

    /// Handles `client.ready {generation}` and atomically commits the pending generation.
    func handleClientReady(
        generation: UInt64?,
        connectionID: ObjectIdentifier
    ) throws {
        // Non-managed connections (e.g. direct CLI/test v2 clients) have no pending instance match.
        guard let pending = pendingInstance, pending.connectionID == connectionID else {
            if let generation, let active = activeInstance, active.connectionID == connectionID,
               generation != active.generation {
                throw OMGControlError.generationConflict(
                    "Generation \(generation) does not match active generation \(active.generation)"
                )
            }
            return
        }

        guard let generation, generation == pending.generation else {
            let received = generation.map(String.init) ?? "nil"
            throw OMGControlError.generationConflict(
                "Expected generation \(pending.generation), got \(received)"
            )
        }

        readinessTimeoutTask?.cancel()
        readinessTimeoutTask = nil

        let previousActive = activeInstance
        let previousConnID = previousActive?.connectionID

        // Atomically swap staged actions & keymap into active set & revoke old generation's UI prompts.
        actionRegistry.commitGeneration(
            newOwnerConnectionID: connectionID,
            previousOwnerConnectionID: previousConnID
        )
        keymapStore.commitGeneration(
            newOwnerConnectionID: connectionID,
            previousOwnerConnectionID: previousConnID
        )
        if let previousConnID {
            uiPromptCoordinator.cancelAll(for: previousConnID)
        }

        // Promote pending -> active before terminating old process so old process exit is ignored.
        pendingInstance = nil
        activeInstance = pending
        activeGeneration = pending.generation
        lastError = nil
        lastErrorAtMs = nil
        consecutiveCrashCount = 0
        state = .running

        if let previousActive {
            previousActive.intentionallyTerminated = true
            previousActive.process.terminate()
        }

        emitConfigReloaded(generation: pending.generation)

        let result = OMGControlConfigReloadResult(
            ok: true,
            generation: pending.generation,
            state: state.rawValue
        )
        let waiters = reloadWaiters
        reloadWaiters.removeAll()
        for waiter in waiters {
            waiter.resume(returning: result)
        }
    }

    /// Called when any control connection closes. Revokes owned actions/prompts immediately.
    func handleConnectionClosed(_ connectionID: ObjectIdentifier) {
        actionRegistry.revokeActions(for: connectionID)
        keymapStore.revoke(for: connectionID)
        uiPromptCoordinator.cancelAll(for: connectionID)

        if let pending = pendingInstance, pending.connectionID == connectionID, !pending.intentionallyTerminated {
            failPendingReload(message: "Lua runtime disconnected before becoming ready")
        }
    }

    // MARK: - Internal Lifecycle

    private var shouldSpawnRuntime: Bool {
        fileManager.fileExists(atPath: configURL.path) || hasEnabledPlugins()
    }

    private func launchNewGeneration(isReload: Bool) {
        guard let binaryPath = binaryPathProvider() else {
            let message = "Bundled omg-lua binary not found"
            if isReload {
                failPendingReload(message: message)
            } else {
                recordFailure(message: message)
            }
            return
        }

        do {
            try prepareStateDirectory()
        } catch {
            let message = "Failed to prepare Lua state directory: \(error.localizedDescription)"
            if isReload {
                failPendingReload(message: message)
            } else {
                recordFailure(message: message)
            }
            return
        }

        let generation = nextGeneration
        nextGeneration &+= 1
        let token = Self.generateToken()
        let arguments = buildServeArguments(generation: generation, token: token)

        let process: LuaProcessHandle
        do {
            process = try launcher.launch(executablePath: binaryPath, arguments: arguments) { [weak self] exitCode, stderrOutput in
                Task { @MainActor [weak self] in
                    self?.handleProcessExit(generation: generation, exitCode: exitCode, stderrOutput: stderrOutput)
                }
            }
        } catch {
            let message = "Failed to launch omg-lua: \(error.localizedDescription)"
            if isReload {
                failPendingReload(message: message)
            } else {
                recordFailure(message: message)
            }
            return
        }

        let instance = ManagedInstance(generation: generation, token: token, process: process)
        pendingInstance = instance
        state = activeInstance != nil ? .reloading : .starting

        readinessTimeoutTask?.cancel()
        let timeoutNanos = UInt64(max(1, Int64((readyTimeoutSeconds * 1_000_000_000).rounded())))
        readinessTimeoutTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: timeoutNanos)
            } catch {
                return
            }
            guard let self, self.pendingInstance === instance else { return }
            self.failPendingReload(
                message: "Lua config generation \(generation) timed out waiting for client.ready"
            )
        }
    }

    private func handleProcessExit(generation: UInt64, exitCode: Int32, stderrOutput: String) {
        guard !isStopped else { return }

        // Case 1: Pending generation exited before `client.ready` -> retain old generation!
        if let pending = pendingInstance, pending.generation == generation {
            guard !pending.intentionallyTerminated else { return }
            let detail = stderrOutput.isEmpty
                ? "omg-lua exited with code \(exitCode) while loading generation \(generation)"
                : stderrOutput
            failPendingReload(message: detail)
            return
        }

        // Case 2: Active generation exited unexpectedly -> revoke & apply crash backoff!
        if let active = activeInstance, active.generation == generation {
            guard !active.intentionallyTerminated else { return }
            activeInstance = nil
            if let connID = active.connectionID {
                actionRegistry.revokeActions(for: connID)
                keymapStore.revoke(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }

            let detail = stderrOutput.isEmpty
                ? "omg-lua crashed with exit code \(exitCode)"
                : stderrOutput
            handleActiveCrash(message: detail)
        }
    }

    private func failPendingReload(message: String) {
        readinessTimeoutTask?.cancel()
        readinessTimeoutTask = nil

        if let pending = pendingInstance {
            pending.intentionallyTerminated = true
            if let connID = pending.connectionID {
                actionRegistry.discardStagedActions(for: connID)
                keymapStore.discardStaged(for: connID)
                uiPromptCoordinator.cancelAll(for: connID)
            }
            pending.process.terminate()
            pendingInstance = nil
        }

        // Retain old active generation if present!
        state = activeInstance != nil ? .running : .idle
        recordFailure(message: message)

        let waiters = reloadWaiters
        reloadWaiters.removeAll()
        for waiter in waiters {
            waiter.resume(throwing: OMGControlError.failed(message))
        }
    }

    private func handleActiveCrash(message: String) {
        let now = nowProvider()
        let cutoff = now.addingTimeInterval(-crashWindowSeconds)
        crashTimestamps = crashTimestamps.filter { $0 > cutoff }
        crashTimestamps.append(now)
        consecutiveCrashCount += 1

        if crashTimestamps.count >= maxCrashesInWindow {
            state = .disabled
            backoffTask?.cancel()
            backoffTask = nil
            let disabledMessage =
                "Lua runtime disabled after \(maxCrashesInWindow) crashes in \(Int(crashWindowSeconds))s (\(message)); run config.reload to re-enable"
            recordFailure(message: disabledMessage)
            return
        }

        state = .backoff
        recordFailure(message: message)

        let delay = backoffDelay(forCrashAttempt: consecutiveCrashCount)
        let delayNanos = UInt64(max(1, Int64((delay * 1_000_000_000).rounded())))
        backoffTask?.cancel()
        backoffTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNanos)
            } catch {
                return
            }
            guard let self, !self.isStopped, self.state == .backoff else { return }
            guard self.shouldSpawnRuntime else {
                self.state = .idle
                return
            }
            self.launchNewGeneration(isReload: false)
        }
    }

    private func recordFailure(message: String) {
        lastError = message
        lastErrorAtMs = Int64((nowProvider().timeIntervalSince1970 * 1_000).rounded())
        Self.logger.error("Lua runtime failure: \(message, privacy: .public)")

        eventEmitter?(
            .configFailed,
            .object([
                "instance": .string("user"),
                "message": .string(message),
            ])
        )

        let notifier = failureNotifier
        Task {
            await notifier("Lua Config Error", message)
        }
    }

    private func emitConfigReloaded(generation: UInt64) {
        eventEmitter?(
            .configReloaded,
            .object([
                "generation": .int(Int(clamping: generation)),
                "instance": .string("user"),
            ])
        )
    }

    private func prepareStateDirectory() throws {
        try fileManager.createDirectory(
            at: stateDirURL,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
    }

    func buildServeArguments(generation: UInt64, token: String) -> [String] {
        var args = [
            "serve",
            "--socket", socketPathProvider(),
            "--config", configURL.path,
            "--instance", "user",
            "--generation", String(generation),
            "--token", token,
            "--state-dir", stateDirURL.path,
        ]
        if let resourcesLuaURL {
            args.append(contentsOf: ["--resources-lua", resourcesLuaURL.path])
        }
        return args
    }

    static func generateToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status == errSecSuccess {
            return bytes.map { String(format: "%02x", $0) }.joined()
        }
        return UUID().uuidString.replacingOccurrences(of: "-", with: "")
    }

    private static let defaultFailureNotifier: FailureNotifier = { title, body in
        guard !OMGApplicationEnvironment.isRunningTests else { return }
        guard await OMGSystemNotifications.ensureAuthorized() else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.categoryIdentifier = Ghostty.userNotificationCategory
        content.userInfo = [OMGSystemNotifications.appLevelKey: true]
        let request = UNNotificationRequest(
            identifier: "omg-lua-config-error-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(request)
    }
}
