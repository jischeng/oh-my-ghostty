import Foundation
import Testing
@testable import Ghostty

// MARK: - Mock Process Launcher

private final class MockLuaProcessHandle: LuaProcessHandle, @unchecked Sendable {
    let pid: pid_t
    let arguments: [String]
    private(set) var isRunning = true
    private(set) var terminateCalled = false
    private(set) var killCalled = false
    private let exitCallback: @Sendable (Int32, String) -> Void
    private var didEmitExit = false

    init(
        pid: pid_t,
        arguments: [String],
        exitCallback: @escaping @Sendable (Int32, String) -> Void
    ) {
        self.pid = pid
        self.arguments = arguments
        self.exitCallback = exitCallback
    }

    func terminate() {
        terminateCalled = true
        isRunning = false
    }

    func kill() {
        killCalled = true
        isRunning = false
    }

    func simulateExit(code: Int32, stderr: String = "") {
        guard !didEmitExit else { return }
        didEmitExit = true
        isRunning = false
        exitCallback(code, stderr)
    }
}

private final class MockLuaProcessLauncher: LuaProcessLauncher, @unchecked Sendable {
    private let lock = NSLock()
    private var nextPID: pid_t = 40_000
    private var launchedHandles: [MockLuaProcessHandle] = []

    var handles: [MockLuaProcessHandle] {
        lock.lock()
        defer { lock.unlock() }
        return launchedHandles
    }

    func launch(
        executablePath: String,
        arguments: [String],
        onExit: @escaping @Sendable (Int32, String) -> Void
    ) throws -> LuaProcessHandle {
        lock.lock()
        let pid = nextPID
        nextPID += 1
        let handle = MockLuaProcessHandle(pid: pid, arguments: arguments, exitCallback: onExit)
        launchedHandles.append(handle)
        lock.unlock()
        return handle
    }
}

private final class DummyConnectionOwner {}

// MARK: - Tests

@MainActor
struct LuaRuntimeSupervisorTests {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-lua-supervisor-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func extractArg(_ flag: String, from args: [String]) -> String? {
        guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
        return args[idx + 1]
    }

    @Test func zeroCostWhenNoInitLuaExists() throws {
        let tmpDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let configURL = tmpDir.appendingPathComponent("init.lua")
        let launcher = MockLuaProcessLauncher()
        let supervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: configURL,
            stateDirURL: tmpDir.appendingPathComponent("state", isDirectory: true),
            socketPathProvider: { tmpDir.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: launcher,
            actionRegistry: ExtensionActionRegistry(),
            uiPromptCoordinator: OMGControlUIPromptCoordinator(windowResolver: { _ in "w1" })
        )

        supervisor.startIfNeeded()
        #expect(launcher.handles.isEmpty)
        #expect(supervisor.state == .idle)
        #expect(supervisor.activeGeneration == 0)
        #expect(supervisor.status().configExists == false)
    }

    @Test func tokenAndPIDVerificationAndAtomicReloadPreservesOldGenerationOnFailure() async throws {
        let tmpDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let configURL = tmpDir.appendingPathComponent("init.lua")
        try Data("-- valid init.lua\n".utf8).write(to: configURL)

        let launcher = MockLuaProcessLauncher()
        let commandStore = ExtensionCommandStore()
        let registry = ExtensionActionRegistry(commandStore: commandStore)
        let prompts = OMGControlUIPromptCoordinator(windowResolver: { _ in "w1" })
        var emittedEvents: [(OMGControlEventTopic, OMGControlJSON)] = []
        var notifiedErrors: [String] = []

        let supervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: configURL,
            stateDirURL: tmpDir.appendingPathComponent("state", isDirectory: true),
            socketPathProvider: { tmpDir.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: launcher,
            actionRegistry: registry,
            uiPromptCoordinator: prompts,
            eventEmitter: { topic, data in emittedEvents.append((topic, data)) },
            failureNotifier: { _, body in
                await MainActor.run { notifiedErrors.append(body) }
            }
        )

        // Start generation 1
        supervisor.startIfNeeded()
        #expect(launcher.handles.count == 1)
        let proc1 = launcher.handles[0]
        let tok1 = try #require(extractArg("--token", from: proc1.arguments))
        #expect(extractArg("--generation", from: proc1.arguments) == "1")

        // Wrong token or wrong PID rejected
        #expect(supervisor.verifyToken("wrong-token", peerPID: proc1.pid) == nil)
        #expect(supervisor.verifyToken(tok1, peerPID: proc1.pid + 1) == nil)
        #expect(supervisor.verifyToken(tok1, peerPID: proc1.pid)?.principal == .user)

        let owner1 = DummyConnectionOwner()
        let conn1 = ObjectIdentifier(owner1)
        supervisor.didAuthenticateConnection(conn1, token: tok1, peerPID: proc1.pid)
        #expect(supervisor.isPendingConnection(conn1) == true)

        // Stage gen-1 action and commit via client.ready {generation: 1}
        try registry.register(
            params: .init(name: "gen_one_action", title: "Gen One"),
            principal: .user,
            ownerConnectionID: conn1,
            staged: true
        )
        #expect(registry.action(named: "gen_one_action") == nil)

        try supervisor.handleClientReady(generation: 1, connectionID: conn1)
        #expect(supervisor.state == .running)
        #expect(supervisor.activeGeneration == 1)
        #expect(registry.action(named: "gen_one_action") != nil)

        // Attempt reload -> generation 2 fails with syntax error before client.ready
        let reloadTask = Task { @MainActor in
            try await supervisor.reload()
        }
        try await Task.sleep(nanoseconds: 20_000_000)

        #expect(launcher.handles.count == 2)
        let proc2 = launcher.handles[1]
        let tok2 = try #require(extractArg("--token", from: proc2.arguments))
        let owner2 = DummyConnectionOwner()
        let conn2 = ObjectIdentifier(owner2)
        supervisor.didAuthenticateConnection(conn2, token: tok2, peerPID: proc2.pid)
        try registry.register(
            params: .init(name: "gen_two_bad", title: "Gen Two Bad"),
            principal: .user,
            ownerConnectionID: conn2,
            staged: true
        )

        // Simulate syntax error exit on generation 2
        proc2.simulateExit(code: 1, stderr: "init.lua:3: syntax error near 'end'")

        do {
            _ = try await reloadTask.value
            Issue.record("Expected reload to throw on syntax error")
        } catch let error as OMGControlError {
            #expect(error.message.contains("syntax error"))
        }

        // Generation 1 must be preserved intact!
        #expect(supervisor.state == .running)
        #expect(supervisor.activeGeneration == 1)
        #expect(proc1.terminateCalled == false)
        #expect(registry.action(named: "gen_one_action") != nil)
        #expect(registry.action(named: "gen_two_bad") == nil)
        #expect(supervisor.status().lastError?.contains("syntax error") == true)
        #expect(emittedEvents.contains(where: { $0.0 == .configFailed }))

        // Now perform a successful reload -> generation 3 replaces generation 1 atomically
        let reloadTask3 = Task { @MainActor in
            try await supervisor.reload()
        }
        try await Task.sleep(nanoseconds: 20_000_000)

        #expect(launcher.handles.count == 3)
        let proc3 = launcher.handles[2]
        let tok3 = try #require(extractArg("--token", from: proc3.arguments))
        let owner3 = DummyConnectionOwner()
        let conn3 = ObjectIdentifier(owner3)
        supervisor.didAuthenticateConnection(conn3, token: tok3, peerPID: proc3.pid)
        try registry.register(
            params: .init(name: "gen_three_action", title: "Gen Three"),
            principal: .user,
            ownerConnectionID: conn3,
            staged: true
        )
        // Before ready, gen 1 is still active
        #expect(registry.action(named: "gen_one_action") != nil)
        #expect(registry.action(named: "gen_three_action") == nil)

        try supervisor.handleClientReady(generation: 3, connectionID: conn3)
        let reloadResult = try await reloadTask3.value
        #expect(reloadResult.ok == true)
        #expect(reloadResult.generation == 3)
        #expect(supervisor.activeGeneration == 3)
        #expect(proc1.terminateCalled == true)
        #expect(registry.action(named: "gen_one_action") == nil)
        #expect(registry.action(named: "gen_three_action") != nil)
        #expect(supervisor.status().lastError == nil)
    }

    @Test func crashBackoffFormulaAndFiveCrashDisableReenabledByReload() async throws {
        let tmpDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let configURL = tmpDir.appendingPathComponent("init.lua")
        try Data("-- crash test\n".utf8).write(to: configURL)

        let launcher = MockLuaProcessLauncher()
        let supervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: configURL,
            stateDirURL: tmpDir.appendingPathComponent("state", isDirectory: true),
            socketPathProvider: { tmpDir.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: launcher,
            actionRegistry: ExtensionActionRegistry(),
            uiPromptCoordinator: OMGControlUIPromptCoordinator(windowResolver: { _ in "w1" }),
            baseBackoffSeconds: 0.01,
            maxBackoffSeconds: 0.05,
            maxCrashesInWindow: 5,
            crashWindowSeconds: 120
        )

        // Verify default backoff formula separately (0.5 * 2^n capped at 30s)
        let defaultSupervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: configURL,
            stateDirURL: tmpDir.appendingPathComponent("state2", isDirectory: true),
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: MockLuaProcessLauncher()
        )
        #expect(defaultSupervisor.backoffDelay(forCrashAttempt: 1) == 0.5)
        #expect(defaultSupervisor.backoffDelay(forCrashAttempt: 2) == 1.0)
        #expect(defaultSupervisor.backoffDelay(forCrashAttempt: 3) == 2.0)
        #expect(defaultSupervisor.backoffDelay(forCrashAttempt: 7) == 30.0)
        #expect(defaultSupervisor.backoffDelay(forCrashAttempt: 10) == 30.0)

        supervisor.startIfNeeded()

        for crashIndex in 1...5 {
            let handle = try #require(launcher.handles.last)
            let token = try #require(extractArg("--token", from: handle.arguments))
            let gen = try #require(extractArg("--generation", from: handle.arguments).flatMap(UInt64.init))
            let owner = DummyConnectionOwner()
            let connID = ObjectIdentifier(owner)
            supervisor.didAuthenticateConnection(connID, token: token, peerPID: handle.pid)
            try supervisor.handleClientReady(generation: gen, connectionID: connID)

            handle.simulateExit(code: 139, stderr: "segfault #\(crashIndex)")
            try await Task.sleep(nanoseconds: 80_000_000)
        }

        #expect(supervisor.state == .disabled)
        #expect(supervisor.status().disabled == true)
        #expect(supervisor.status().crashCount == 5)
        let countWhenDisabled = launcher.handles.count
        try await Task.sleep(nanoseconds: 80_000_000)
        // Must not respawn while disabled
        #expect(launcher.handles.count == countWhenDisabled)

        // Explicit config.reload re-enables the supervisor
        let reloadTask = Task { @MainActor in
            try await supervisor.reload()
        }
        try await Task.sleep(nanoseconds: 20_000_000)
        #expect(launcher.handles.count == countWhenDisabled + 1)
        let recovered = try #require(launcher.handles.last)
        let tok = try #require(extractArg("--token", from: recovered.arguments))
        let gen = try #require(extractArg("--generation", from: recovered.arguments).flatMap(UInt64.init))
        let owner = DummyConnectionOwner()
        let connID = ObjectIdentifier(owner)
        supervisor.didAuthenticateConnection(connID, token: tok, peerPID: recovered.pid)
        try supervisor.handleClientReady(generation: gen, connectionID: connID)

        let res = try await reloadTask.value
        #expect(res.ok == true)
        #expect(supervisor.state == .running)
        #expect(supervisor.status().disabled == false)
    }

    @Test func disconnectRevokesActionsAndPendingUIPrompts() async throws {
        let tmpDir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let configURL = tmpDir.appendingPathComponent("init.lua")
        try Data("-- ok\n".utf8).write(to: configURL)

        let launcher = MockLuaProcessLauncher()
        let commandStore = ExtensionCommandStore()
        let registry = ExtensionActionRegistry(commandStore: commandStore)
        var withdrawnCount = 0
        let prompts = OMGControlUIPromptCoordinator(
            windowResolver: { _ in "win-1" },
            onWithdraw: { _, _ in withdrawnCount += 1 }
        )

        let supervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: configURL,
            stateDirURL: tmpDir.appendingPathComponent("state", isDirectory: true),
            socketPathProvider: { tmpDir.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: launcher,
            actionRegistry: registry,
            uiPromptCoordinator: prompts
        )

        supervisor.startIfNeeded()
        let proc = try #require(launcher.handles.first)
        let tok = try #require(extractArg("--token", from: proc.arguments))
        let owner = DummyConnectionOwner()
        let connID = ObjectIdentifier(owner)
        supervisor.didAuthenticateConnection(connID, token: tok, peerPID: proc.pid)
        try registry.register(
            params: .init(name: "temp_action", title: "Temp Action"),
            principal: .user,
            ownerConnectionID: connID,
            staged: true
        )
        try supervisor.handleClientReady(generation: 1, connectionID: connID)

        var promptResult: Result<OMGControlUIPromptResult, OMGControlError>?
        prompts.enqueueInput(
            params: .init(title: "Ask"),
            requestID: .number(99),
            ownerConnectionID: connID
        ) { result in
            promptResult = result
        }
        #expect(registry.action(named: "temp_action") != nil)
        #expect(prompts.totalPendingPromptCount == 1)

        supervisor.handleConnectionClosed(connID)

        #expect(registry.action(named: "temp_action") == nil)
        #expect(commandStore.extensionCommands.isEmpty)
        #expect(prompts.totalPendingPromptCount == 0)
        #expect(withdrawnCount == 1)
        if case .failure(let error) = promptResult {
            #expect(error.code == -32_005)
        } else {
            Issue.record("Expected prompt failure on disconnect")
        }
    }
}
