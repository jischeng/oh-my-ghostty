import Darwin
import Foundation
import Testing
@testable import Ghostty

// MARK: - Test Helpers

private final class PluginTestV2Client: @unchecked Sendable {
    let fd: Int32
    private var readBuffer = Data()
    private var closed = false

    init?(socketPath: String) {
        guard let fd = OMGControlSocket.connect(path: socketPath) else { return nil }
        self.fd = fd
    }

    deinit {
        close()
    }

    func close() {
        guard !closed else { return }
        closed = true
        Darwin.close(fd)
    }

    @discardableResult
    func sendRequest(id: OMGControlID, method: String, params: [String: OMGControlJSON]? = nil) throws -> Bool {
        let req = OMGControlRequest(id: id, method: method, params: params.map(OMGControlJSON.object))
        return OMGControlSocket.writeAll(fd, try req.frame() + Data([0x0A]))
    }

    func readLine(timeoutMs: Int = 3_000) async -> Data? {
        await Task.detached { [self] in
            var chunk = [UInt8](repeating: 0, count: 4_096)
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            while true {
                if let newline = readBuffer.firstIndex(of: 0x0A) {
                    let line = Data(readBuffer[readBuffer.startIndex..<newline])
                    readBuffer = Data(readBuffer[readBuffer.index(after: newline)...])
                    return line
                }
                guard readBuffer.count <= OMGControlProtocol.maximumFrameBytes else { return nil }
                let ready = poll(&pfd, 1, Int32(timeoutMs))
                guard ready > 0 else { return nil }
                let count = read(fd, &chunk, chunk.count)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { return nil }
                readBuffer.append(contentsOf: chunk[..<count])
            }
        }.value
    }

    func rpc(id: OMGControlID, method: String, params: [String: OMGControlJSON]? = nil) async throws -> OMGControlResponse? {
        guard try sendRequest(id: id, method: method, params: params),
              let line = await readLine() else { return nil }
        return try JSONDecoder().decode(OMGControlResponse.self, from: line)
    }
}

@MainActor
private final class MockPluginControlHostBackend: OMGControlHostBackend {
    var sentPayloads: [(paneID: String, text: String?)] = []
    var workspaces: [OMGControlWorkspaceInfo] = [
        .init(id: "00000000-0000-4000-8000-000000000001", name: "Personal", isActive: true, windowCount: 1, tabCount: 1),
    ]
    var windows: [OMGControlWindowInfo] = [
        .init(
            id: "11111111-1111-4111-8111-111111111111",
            title: "Main",
            workspaceID: "00000000-0000-4000-8000-000000000001",
            workspaceName: "Personal",
            isFocused: true,
            isFullscreen: false,
            isParked: false,
            tabCount: 1,
            activeTabID: "22222222-2222-4222-8222-222222222222"
        ),
    ]
    var tabs: [OMGControlTabInfo] = [
        .init(
            id: "22222222-2222-4222-8222-222222222222",
            windowID: "11111111-1111-4111-8111-111111111111",
            workspaceID: "00000000-0000-4000-8000-000000000001",
            workspaceName: "Personal",
            title: "zsh",
            index: 0,
            isSelected: true,
            isFocused: true,
            isParked: false,
            paneCount: 1,
            activePaneID: "33333333-3333-4333-8333-333333333333"
        ),
    ]
    var panes: [OMGControlPaneInfo] = [
        .init(
            id: "33333333-3333-4333-8333-333333333333",
            tabID: "22222222-2222-4222-8222-222222222222",
            windowID: "11111111-1111-4111-8111-111111111111",
            workspaceID: "00000000-0000-4000-8000-000000000001",
            workspaceName: "Personal",
            title: "zsh",
            cwd: "/tmp",
            isFocused: true,
            isZoomed: false,
            isReadonly: false,
            isParked: false,
            processExited: false,
            blocksProgrammaticInput: false,
            cols: 80,
            rows: 24
        ),
    ]

    func listWorkspaces() -> [OMGControlWorkspaceInfo] { workspaces }
    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo { workspaces[0] }
    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo { workspaces[0] }
    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] { windows }
    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        (windows[0], tabs[0], panes[0])
    }
    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo { windows[0] }
    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String { windows[0].id }
    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] { tabs }
    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) { (tabs[0], panes[0]) }
    func focusTab(id: String) throws -> OMGControlTabInfo { tabs[0] }
    func closeTab(_ params: OMGControlTabTargetParams) throws -> String { tabs[0].id }
    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] { panes }
    func splitPane(_ params: OMGControlPaneSplitParams, waitAfterCommand: Bool) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?) {
        (panes[0], tabs[0].id, windows[0].id)
    }
    func focusPane(id: String) throws -> OMGControlPaneInfo { panes[0] }
    func closePane(_ params: OMGControlPaneTargetParams) throws -> String { panes[0].id }
    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) { (panes[0].id, true) }
    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        let target = params.pane ?? panes[0].id
        sentPayloads.append((paneID: target, text: params.text))
        return (target, params.text?.utf8.count ?? 0)
    }
    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        OMGControlPaneReadResult(paneID: panes[0].id, scope: "screen", text: "hello", truncated: false, cols: 80, rows: 24)
    }
    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? { panes.first }
    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? { ("hello", false) }
    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool { true }
    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        ("0.30.0", "1.3.0", "debug")
    }
}

private final class MockPluginProcessHandle: LuaProcessHandle, @unchecked Sendable {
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

private final class MockPluginProcessLauncher: LuaProcessLauncher, @unchecked Sendable {
    private let lock = NSLock()
    private var nextPID: pid_t = 50_000
    private var launchedHandles: [MockPluginProcessHandle] = []

    var handles: [MockPluginProcessHandle] {
        lock.lock()
        defer { lock.unlock() }
        return launchedHandles
    }

    func handles(forInstance instance: String) -> [MockPluginProcessHandle] {
        handles.filter { handle in
            guard let idx = handle.arguments.firstIndex(of: "--instance"),
                  idx + 1 < handle.arguments.count else { return false }
            return handle.arguments[idx + 1] == instance
        }
    }

    func launch(
        executablePath: String,
        arguments: [String],
        onExit: @escaping @Sendable (Int32, String) -> Void
    ) throws -> LuaProcessHandle {
        lock.lock()
        let pid = nextPID
        nextPID += 1
        let handle = MockPluginProcessHandle(pid: pid, arguments: arguments, exitCallback: onExit)
        launchedHandles.append(handle)
        lock.unlock()
        return handle
    }
}

private final class DummyPluginConnection {}

// MARK: - Tests

@MainActor
struct ThirdPartyPluginTests {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-p6-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func extractArg(_ flag: String, from args: [String]) -> String? {
        guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
        return args[idx + 1]
    }

    private func writePlugin(
        id: String,
        in pluginsRoot: URL,
        manifestJSON: String,
        entryFile: String? = "init.lua",
        entryContents: String = "-- plugin\n"
    ) throws -> URL {
        let dir = pluginsRoot.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data(manifestJSON.utf8).write(to: dir.appendingPathComponent("manifest.json"))
        if let entryFile {
            let entryURL = dir.appendingPathComponent(entryFile)
            try FileManager.default.createDirectory(
                at: entryURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data(entryContents.utf8).write(to: entryURL)
        }
        return dir
    }

    // MARK: 1. Manifest v2 Discovery, Validation, Path Traversal & SemVer

    @Test func manifestV2DiscoveryValidationPathTraversalAndMinHostVersion() throws {
        let tmp = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmp) }

        let pluginsDir = tmp.appendingPathComponent("Plugins", isDirectory: true)
        let dataRoot = tmp.appendingPathComponent("PluginData", isDirectory: true)
        try FileManager.default.createDirectory(at: pluginsDir, withIntermediateDirectories: true)

        // Valid manifest v2
        _ = try writePlugin(
            id: "com.example.ports",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.example.ports",
              "version": "1.2.0",
              "entry": "src/init.lua",
              "protocol": 2,
              "capabilities": ["events", "actions", "slots"],
              "minimum_host_version": "0.30.0",
              "suggested_bindings": [
                { "key": "cmd+shift+k", "action": "com.example.ports.show" }
              ]
            }
            """,
            entryFile: "src/init.lua"
        )

        // Legacy v1 manifest (builtin.ssh) must be skipped cleanly without failure
        _ = try writePlugin(
            id: "builtin.ssh",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "builtin.ssh",
              "version": "1.0.0",
              "executable": "builtin",
              "capabilities": ["slots"]
            }
            """,
            entryFile: nil
        )

        // Path traversal entry rejected
        _ = try writePlugin(
            id: "com.evil.traversal",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.evil.traversal",
              "version": "1.0.0",
              "entry": "../outside.lua",
              "protocol": 2,
              "capabilities": ["events"]
            }
            """,
            entryFile: nil
        )

        // Symlink escaping plugin dir rejected
        let outsideFile = tmp.appendingPathComponent("secret.lua")
        try Data("-- outside\n".utf8).write(to: outsideFile)
        let symlinkPluginDir = try writePlugin(
            id: "com.evil.symlink",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.evil.symlink",
              "version": "1.0.0",
              "entry": "escape.lua",
              "protocol": 2,
              "capabilities": ["events"]
            }
            """,
            entryFile: nil
        )
        try FileManager.default.createSymbolicLink(
            at: symlinkPluginDir.appendingPathComponent("escape.lua"),
            withDestinationURL: outsideFile
        )

        // Incompatible minimum_host_version rejected
        _ = try writePlugin(
            id: "com.future.plugin",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.future.plugin",
              "version": "1.0.0",
              "entry": "init.lua",
              "protocol": 2,
              "capabilities": ["events"],
              "minimum_host_version": "0.99.0"
            }
            """
        )

        let report = PluginManifestV2Loader.discover(
            pluginsDirectoryURL: pluginsDir,
            dataRootURL: dataRoot,
            hostVersion: "0.30.0"
        )

        #expect(report.plugins.count == 1)
        let valid = try #require(report.plugins.first)
        #expect(valid.manifest.id == "com.example.ports")
        #expect(valid.manifest.protocolVersion == 2)
        #expect(valid.manifest.suggestedBindings == [PluginSuggestedBinding(key: "cmd+shift+k", action: "com.example.ports.show")])
        #expect(valid.dataDirectoryURL.path == dataRoot.appendingPathComponent("com.example.ports").path)

        let failureByDir = Dictionary(uniqueKeysWithValues: report.failures.map { ($0.directoryName, $0.error) })
        #expect(failureByDir["builtin.ssh"] == nil)
        #expect(failureByDir["com.evil.traversal"] == .invalidEntryPath("../outside.lua"))
        #expect(failureByDir["com.evil.symlink"] == .invalidEntryPath("escape.lua"))
        #expect(failureByDir["com.future.plugin"] == .incompatibleHostVersion(required: "0.99.0", current: "0.30.0"))
    }

    // MARK: 2. Authorization Store (`pane.read`, `process.exec`, `pane.write`, `suggested_bindings`)

    @Test func authorizationStoreEnforcesProcessExecPaneReadAndSuggestedBindings() async throws {
        let tmp = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmp) }

        let storageURL = tmp.appendingPathComponent("extensions/plugin-authorizations.json")
        let manifest = PluginManifestV2(
            id: "com.example.audit",
            version: "1.0.0",
            entry: "init.lua",
            protocolVersion: 2,
            capabilities: [.events, .actions, .paneRead, .paneWrite, .processExec],
            minimumHostVersion: "0.30.0",
            suggestedBindings: [
                PluginSuggestedBinding(key: "cmd+shift+a", action: "com.example.audit.open"),
            ]
        )

        var confirmedRequests: [PluginPaneWriteConfirmationRequest] = []
        let store = PluginAuthorizationStore(
            storageURL: storageURL,
            paneWriteConfirmationHandler: { req in
                confirmedRequests.append(req)
                return req.payloadByteLength <= 16
            }
        )

        // Default-denied: pane.read & process.exec not granted initially
        #expect(!store.isPaneReadGranted(for: manifest))
        #expect(!store.isProcessExecGranted(for: manifest))
        #expect(store.grantedCapabilities(for: manifest).isEmpty)

        // Bulk grant MUST reject process.exec
        #expect(throws: PluginAuthorizationError.processExecNotAllowedInBulkGrant) {
            try store.grantCapabilities([.events, .processExec], for: manifest)
        }
        #expect(!store.isProcessExecGranted(for: manifest))

        // Bulk grant of non-full-trust capabilities succeeds
        try store.grantCapabilities([.events, .actions], for: manifest)
        #expect(store.grantedCapabilities(for: manifest) == [.events, .actions])
        #expect(!store.isPaneReadGranted(for: manifest))

        // process.exec requires explicit full-trust confirmation flag
        #expect(throws: PluginAuthorizationError.processExecRequiresFullTrustConfirmation) {
            try store.grantProcessExecWithFullTrustConfirmation(for: manifest, confirmedFullTrust: false)
        }
        try store.grantProcessExecWithFullTrustConfirmation(for: manifest, confirmedFullTrust: true)
        #expect(store.isProcessExecGranted(for: manifest))

        // pane.read can be explicitly granted
        try store.grantCapability(.paneRead, for: manifest)
        #expect(store.isPaneReadGranted(for: manifest))

        // pane.write requires per-invocation confirmation
        let allowed = await store.confirmPaneWrite(pluginID: manifest.id, targetPaneID: "pane-1", payloadByteLength: 5)
        let denied = await store.confirmPaneWrite(pluginID: manifest.id, targetPaneID: "pane-1", payloadByteLength: 64)
        #expect(allowed == true)
        #expect(denied == false)
        #expect(confirmedRequests.count == 2)

        // suggested_bindings are exposed for opt-in only, never auto-bound
        #expect(store.suggestedBindings(for: manifest).count == 1)
        #expect(store.adoptedBindings(for: manifest.id).isEmpty)
        try store.setSuggestedBinding(manifest.suggestedBindings[0], adopted: true, for: manifest)
        #expect(store.adoptedBindings(for: manifest.id) == manifest.suggestedBindings)

        // Persistence round-trip
        let reloaded = PluginAuthorizationStore(storageURL: storageURL)
        #expect(reloaded.isProcessExecGranted(for: manifest))
        #expect(reloaded.isPaneReadGranted(for: manifest))
        #expect(reloaded.adoptedBindings(for: manifest.id) == manifest.suggestedBindings)
    }

    // MARK: 3. Audit Log (`0600`, fields, no raw body, size rotation)

    @Test func auditLoggerEnforces0600PermissionsNoBodyAndRotation() throws {
        let tmp = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmp) }

        let logURL = tmp.appendingPathComponent("extensions/audit.log")
        let logger = PluginAuditLogger(logURL: logURL, maxFileBytes: 220, maxRotatedFiles: 2)

        let entry = logger.log(
            pluginID: "com.example.ports",
            method: "pane.send",
            target: "pane-123",
            payloadBytes: 42
        )
        #expect(entry.plugin == "plugin:com.example.ports")
        #expect(entry.method == "pane.send")
        #expect(entry.target == "pane-123")
        #expect(entry.bytes == 42)

        // Verify 0600 permissions
        var st = stat()
        #expect(lstat(logURL.path, &st) == 0)
        #expect((st.st_mode & 0o777) == 0o600)

        // Trigger rotation by writing several entries
        for idx in 1...6 {
            logger.log(
                pluginID: "com.example.ports",
                method: "layer.open",
                target: "layer-\(idx)",
                payloadBytes: 100 + idx
            )
        }

        let rotated1 = logger.rotatedLogURL(index: 1)
        #expect(FileManager.default.fileExists(atPath: rotated1.path))
        var stRotated = stat()
        #expect(lstat(rotated1.path, &stRotated) == 0)
        #expect((stRotated.st_mode & 0o777) == 0o600)

        let contents = try String(contentsOf: logURL, encoding: .utf8)
        let lines = contents.split(separator: "\n")
        #expect(!lines.isEmpty)
        let decoded = try JSONDecoder().decode(PluginAuditEntry.self, from: Data(lines[0].utf8))
        #expect(decoded.plugin == "plugin:com.example.ports")
    }

    // MARK: 4. Host Enforcement in OMGControlService

    @Test func controlServiceEnforcesPluginCapabilitiesLayerBoundaryKeymapAndAuditLog() async throws {
        let tmp = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmp) }

        let sockPath = tmp.appendingPathComponent("control/v1.sock").path
        let auditURL = tmp.appendingPathComponent("extensions/audit.log")
        let authURL = tmp.appendingPathComponent("extensions/auth.json")
        let backend = MockPluginControlHostBackend()

        var allowPaneWrite = false
        var paneWriteConfirmationCount = 0
        let authStore = PluginAuthorizationStore(
            storageURL: authURL,
            paneWriteConfirmationHandler: { _ in
                paneWriteConfirmationCount += 1
                return allowPaneWrite
            }
        )
        let auditLogger = PluginAuditLogger(logURL: auditURL)

        let service = OMGControlService(
            backend: backend,
            tokenVerifier: { token, _ in
                if token == "tok-layer-and-write" {
                    return OMGControlTokenAuthResult(
                        principal: .plugin(id: "com.example.demo"),
                        allowedCapabilities: [.layer, .paneWrite]
                    )
                }
                return nil
            }
        )
        service.pluginAuthorizationStore = authStore
        service.pluginAuditLogger = auditLogger
        service.start(path: sockPath)
        defer { service.stop() }

        let client = try #require(PluginTestV2Client(socketPath: sockPath))
        defer { client.close() }

        // Handshake requests keymap + layer + pane.write + pane.read + topology.write
        let helloResp = try #require(await client.rpc(
            id: .number(1),
            method: "client.hello",
            params: [
                "protocol": .object(["min": .int(2), "max": .int(2)]),
                "client": .object([
                    "kind": .string("lua"),
                    "name": .string("omg-lua"),
                    "version": .string("0.27.0"),
                    "instance": .string("plugin:com.example.demo"),
                ]),
                "token": .string("tok-layer-and-write"),
                "capabilities": .array([
                    .string("keymap"),
                    .string("layer"),
                    .string("pane.write"),
                    .string("pane.read"),
                    .string("topology.write"),
                ]),
            ]
        ))
        #expect(helloResp.error == nil)
        let hello = try #require(try helloResp.result?.decode(OMGControlClientHelloResult.self))
        #expect(hello.principal == .plugin(id: "com.example.demo"))
        // keymap, pane.read, topology.write MUST NOT be granted
        #expect(Set(hello.granted) == Set(["layer", "pane.write"]))

        // keymap.apply rejected with -32010
        let keymapResp = try #require(await client.rpc(
            id: .number(2),
            method: "keymap.apply",
            params: ["bindings": .array([])]
        ))
        #expect(keymapResp.error?.code == -32_010)

        // Unauthorized methods return -32010
        let readResp = try #require(await client.rpc(id: .number(3), method: "pane.read"))
        #expect(readResp.error?.code == -32_010)

        let tabNewResp = try #require(await client.rpc(id: .number(4), method: "tab.new"))
        #expect(tabNewResp.error?.code == -32_010)

        let eventsResp = try #require(await client.rpc(
            id: .number(5),
            method: "events.subscribe",
            params: ["topics": .array([.string("pane.opened")])]
        ))
        #expect(eventsResp.error?.code == -32_010)

        // layer.open with omg.widget SUCCEEDS without topology.write
        let widgetLayerResp = try #require(await client.rpc(
            id: .number(6),
            method: "layer.open",
            params: [
                "tab_id": .string("22222222-2222-4222-8222-222222222222"),
                "bounds": .array([.double(0.1), .double(0.1), .double(0.5), .double(0.5)]),
                "layout": .object([
                    "kind": .string("block"),
                    "flavor": .string("omg.widget"),
                    "label": .string("Status"),
                ]),
            ]
        ))
        #expect(widgetLayerResp.error == nil)

        // layer.open with omg.terminal REJECTED with -32010 without topology.write
        let terminalLayerResp = try #require(await client.rpc(
            id: .number(7),
            method: "layer.open",
            params: [
                "tab_id": .string("22222222-2222-4222-8222-222222222222"),
                "bounds": .array([.double(0.1), .double(0.1), .double(0.5), .double(0.5)]),
                "layout": .object([
                    "kind": .string("block"),
                    "flavor": .string("omg.terminal"),
                ]),
            ]
        ))
        #expect(terminalLayerResp.error?.code == -32_010)

        // pane.send requires per-invocation confirmation: denied -> -32010
        let secretBody = "SUPER_SECRET_PASSWORD_12345"
        allowPaneWrite = false
        let deniedSend = try #require(await client.rpc(
            id: .number(8),
            method: "pane.send",
            params: ["pane": .string("33333333-3333-4333-8333-333333333333"), "text": .string(secretBody)]
        ))
        #expect(deniedSend.error?.code == -32_010)
        #expect(paneWriteConfirmationCount == 1)
        #expect(backend.sentPayloads.isEmpty)

        // pane.send approved -> succeeds AND logs to audit.log WITHOUT raw body
        allowPaneWrite = true
        let allowedSend = try #require(await client.rpc(
            id: .number(9),
            method: "pane.send",
            params: ["pane": .string("33333333-3333-4333-8333-333333333333"), "text": .string(secretBody)]
        ))
        #expect(allowedSend.error == nil)
        #expect(paneWriteConfirmationCount == 2)
        #expect(backend.sentPayloads.count == 1)

        // Verify audit log recorded layer.open and pane.send, and NEVER logged secretBody
        let auditContents = try String(contentsOf: auditURL, encoding: .utf8)
        #expect(auditContents.contains("\"plugin\":\"plugin:com.example.demo\""))
        #expect(auditContents.contains("\"method\":\"layer.open\""))
        #expect(auditContents.contains("\"method\":\"pane.send\""))
        #expect(auditContents.contains("\"bytes\":\(secretBody.utf8.count)"))
        #expect(!auditContents.contains(secretBody))
    }

    // MARK: 5. Per-Plugin Fault Isolation & Zero-Cost Startup

    @Test func perPluginFaultIsolationDisablesOnlyCrashingPlugin() async throws {
        let tmp = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: tmp) }

        let pluginsDir = tmp.appendingPathComponent("Plugins", isDirectory: true)
        let dataRoot = tmp.appendingPathComponent("PluginData", isDirectory: true)
        let stateDir = tmp.appendingPathComponent("state", isDirectory: true)
        let userConfigURL = tmp.appendingPathComponent("init.lua")
        try Data("-- user init.lua\n".utf8).write(to: userConfigURL)

        let crasherDir = try writePlugin(
            id: "com.example.crasher",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.example.crasher",
              "version": "1.0.0",
              "entry": "init.lua",
              "protocol": 2,
              "capabilities": ["events"]
            }
            """
        )
        _ = try writePlugin(
            id: "com.example.healthy",
            in: pluginsDir,
            manifestJSON: """
            {
              "id": "com.example.healthy",
              "version": "1.0.0",
              "entry": "init.lua",
              "protocol": 2,
              "capabilities": ["events"]
            }
            """
        )

        let authStore = PluginAuthorizationStore(
            storageURL: tmp.appendingPathComponent("extensions/auth.json")
        )
        let launcher = MockPluginProcessLauncher()

        let pluginSupervisor = PluginSupervisor(
            configuration: PluginSupervisorConfiguration(
                channel: "debug",
                pluginsDirectoryURL: pluginsDir,
                pluginDataRootURL: dataRoot,
                stateDirURL: stateDir,
                hostVersion: "0.30.0",
                readyTimeoutSeconds: 5,
                baseBackoffSeconds: 0.005,
                maxBackoffSeconds: 0.01,
                maxCrashesInWindow: 5,
                crashWindowSeconds: 120
            ),
            authorizationStore: authStore,
            launcher: launcher,
            socketPathProvider: { tmp.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" }
        )

        // Zero processes spawned when no plugins are enabled
        pluginSupervisor.startIfNeeded()
        #expect(launcher.handles.isEmpty)

        // Start user LuaRuntimeSupervisor alongside PluginSupervisor
        let userLauncher = MockPluginProcessLauncher()
        let userSupervisor = LuaRuntimeSupervisor(
            channel: "debug",
            configURL: userConfigURL,
            stateDirURL: stateDir,
            socketPathProvider: { tmp.appendingPathComponent("v1.sock").path },
            binaryPathProvider: { "/usr/local/bin/omg-lua" },
            launcher: userLauncher,
            actionRegistry: ExtensionActionRegistry(),
            uiPromptCoordinator: OMGControlUIPromptCoordinator(windowResolver: { _ in "w1" })
        )
        userSupervisor.startIfNeeded()
        let userProc = try #require(userLauncher.handles.first)
        let userTok = try #require(extractArg("--token", from: userProc.arguments))
        let userConn = DummyPluginConnection()
        userSupervisor.didAuthenticateConnection(ObjectIdentifier(userConn), token: userTok, peerPID: userProc.pid)
        try userSupervisor.handleClientReady(generation: 1, connectionID: ObjectIdentifier(userConn))
        #expect(userSupervisor.state == .running)

        // Enable both plugins
        try pluginSupervisor.setPluginEnabled(true, pluginID: "com.example.crasher")
        try pluginSupervisor.setPluginEnabled(true, pluginID: "com.example.healthy")

        let crasherProc1 = try #require(launcher.handles(forInstance: "plugin:com.example.crasher").first)
        let healthyProc = try #require(launcher.handles(forInstance: "plugin:com.example.healthy").first)

        // Verify --instance plugin:<id> and --plugin-dir <dir>
        #expect(extractArg("--instance", from: crasherProc1.arguments) == "plugin:com.example.crasher")
        let pluginDirArg = try #require(extractArg("--plugin-dir", from: crasherProc1.arguments))
        #expect(
            URL(fileURLWithPath: pluginDirArg).resolvingSymlinksInPath().path
                == crasherDir.resolvingSymlinksInPath().path
        )

        // Authenticate and ready healthy plugin
        let healthyTok = try #require(extractArg("--token", from: healthyProc.arguments))
        let healthyAuth = pluginSupervisor.verifyToken(healthyTok, peerPID: healthyProc.pid)
        #expect(healthyAuth?.principal == .plugin(id: "com.example.healthy"))
        #expect(pluginSupervisor.verifyToken(healthyTok, peerPID: healthyProc.pid + 1) == nil)
        let healthyConn = DummyPluginConnection()
        pluginSupervisor.didAuthenticateConnection(ObjectIdentifier(healthyConn), token: healthyTok, peerPID: healthyProc.pid)
        try pluginSupervisor.handleClientReady(generation: 1, connectionID: ObjectIdentifier(healthyConn))
        #expect(pluginSupervisor.status(for: "com.example.healthy")?.state == .running)

        // Crash com.example.crasher 5 times in a row -> disables ONLY com.example.crasher
        for expectedCrash in 1...5 {
            let currentHandles = launcher.handles(forInstance: "plugin:com.example.crasher")
            let latest = try #require(currentHandles.last)
            latest.simulateExit(code: 1, stderr: "boom \(expectedCrash)")
            try await Task.sleep(nanoseconds: 30_000_000)
        }

        let crasherStatus = try #require(pluginSupervisor.status(for: "com.example.crasher"))
        #expect(crasherStatus.state == .disabled)
        #expect(crasherStatus.disabledByCrash == true)
        #expect(crasherStatus.crashCount == 5)

        // Sibling plugin AND user init.lua MUST remain healthy and running!
        let healthyStatus = try #require(pluginSupervisor.status(for: "com.example.healthy"))
        #expect(healthyStatus.state == .running)
        #expect(healthyStatus.disabledByCrash == false)
        #expect(userSupervisor.state == .running)

        // Re-enabling crasher clears crash-disabled state and launches a fresh process
        let countBeforeReEnable = launcher.handles(forInstance: "plugin:com.example.crasher").count
        try pluginSupervisor.reEnablePlugin("com.example.crasher")
        let countAfterReEnable = launcher.handles(forInstance: "plugin:com.example.crasher").count
        #expect(countAfterReEnable == countBeforeReEnable + 1)
        #expect(pluginSupervisor.status(for: "com.example.crasher")?.disabledByCrash == false)

        pluginSupervisor.stop()
        userSupervisor.stop()
    }
}
