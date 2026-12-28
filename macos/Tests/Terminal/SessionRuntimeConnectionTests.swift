import AppKit
import Combine
import CryptoKit
import Foundation
import GhosttyKit
import Testing
@testable import Ghostty

@MainActor
private final class SessionRuntimeRetryRecorder: SessionRuntimeRetrying {
    private(set) var descriptor: SessionRuntimeDescriptor?
    private(set) var socketOverride: URL?
    private(set) var recreateRequest: SessionRuntimeRecreateRequest?
    private(set) var onFailure: (@MainActor @Sendable (String) -> Void)?

    func retry(_ descriptor: SessionRuntimeDescriptor, onFailure: @escaping @MainActor @Sendable (String) -> Void) throws {
        self.descriptor = descriptor
        self.socketOverride = nil
        self.recreateRequest = nil
        self.onFailure = onFailure
    }

    func recreate(
        _ descriptor: SessionRuntimeDescriptor,
        socketOverride: URL?,
        request: SessionRuntimeRecreateRequest,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws {
        self.descriptor = descriptor
        self.socketOverride = socketOverride
        self.recreateRequest = request
        self.onFailure = onFailure
    }
}

struct SessionRuntimeConnectionTests {
    @MainActor
    @Test(.enabled(if: FileManager.default.isExecutableFile(atPath:
        Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd").path),
        "Requires the bundled Session Runtime helper"))
    func nativeBackendAppliesAgentSnapshotFramesAndEmptyState() async throws {
        let root = URL(fileURLWithPath: "/tmp/omg-state-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let socket = root.appendingPathComponent("s")
        let clear = root.appendingPathComponent("clear")
        let server = Process()
        let python = try #require(LocalPythonInterpreter.cached())
        let helper = Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd")
        server.executableURL = URL(fileURLWithPath: python.executablePath)
        server.arguments = ["-c", """
        import json,os,pathlib,signal,socket,struct,subprocess,sys,time,uuid
        root=pathlib.Path(sys.argv[1]); state=root/'host'; state.mkdir(mode=0o700)
        host=subprocess.Popen([sys.argv[2],'host',str(state),'--','/bin/sleep','30'])
        def stop(*args): raise SystemExit()
        signal.signal(signal.SIGTERM,stop)
        def packet(kind,seq,data=b''): return struct.pack('>cQI',kind,seq,len(data))+data
        def exact(s,n):
            data=b''
            while len(data)<n:
                chunk=s.recv(n-len(data))
                if not chunk: raise EOFError()
                data+=chunk
            return data
        def frame(s):
            kind,seq,size=struct.unpack('>cQI',exact(s,13))
            return kind,seq,exact(s,size)
        try:
            for _ in range(200):
                if (state/'host.sock').exists(): break
                time.sleep(.01)
            with socket.socket(socket.AF_UNIX) as upstream, socket.socket(socket.AF_UNIX) as listener:
                upstream.settimeout(5)
                upstream.connect(str(state/'host.sock'))
                upstream.sendall(packet(b'H',1,str(uuid.uuid4()).encode()))
                listener.bind(str(root/'s')); listener.listen(1)
                client,_=listener.accept(); client.settimeout(5); frame(client)
                while True:
                    kind,_,data=frame(upstream)
                    if kind!=b'D': continue
                    inner,seq,size=struct.unpack('>cQI',data[:13])
                    if inner==b'J': client.sendall(data)
                    if inner==b'S':
                        client.sendall(data)
                        break
                def snapshot(records):
                    body=json.dumps(dict(version=1,revision=1,records=records,pending=None)).encode()
                    client.sendall(packet(b'G',seq,body))
                snapshot([dict(id='omg-program-status',metadata='state=blocked:app=codex:kind=permission')])
                for _ in range(300):
                    if (root/'clear').exists(): break
                    time.sleep(.01)
                snapshot([])
                time.sleep(.3)
                client.close()
        finally:
            host.terminate(); host.wait(timeout=5)
        """, root.path, helper.path]
        try server.run()
        defer {
            if server.isRunning {
                server.terminate()
                server.waitUntilExit()
            }
            try? FileManager.default.removeItem(at: root)
        }
        for _ in 0..<200 where !FileManager.default.fileExists(atPath: socket.path) {
            try await Task.sleep(for: .milliseconds(20))
        }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.environmentVariables["OMG_RUNTIME_SOCKET"] = socket.path
        config.environmentVariables["OMG_RUNTIME_PANE_ID"] = UUID().uuidString.lowercased()
        let view = Ghostty.SurfaceView(native, baseConfig: config)
        view.runtimeDescriptor = .init(connection: try GitSSHConnection(destination: "fixture"), revision: "test", policy: .init())
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        for _ in 0..<150 where controller.agentActivities[view.id]?.state != .needsAttention {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(controller.agentActivities[view.id]?.source == "codex")
        #expect(controller.agentActivities[view.id]?.attentionKind == .permission)
        try Data().write(to: clear)
        for _ in 0..<150 where controller.agentActivities[view.id] != nil {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(controller.agentActivities[view.id] == nil)
        #expect(controller.surfaceTree.first === view)
        #expect(controller.agentResumeDescriptor(for: view) == nil)
    }

    @MainActor
    @Test func missingRuntimeClearsInheritedHandoffCapability() {
        var config = Ghostty.SurfaceConfiguration()
        let keys = ["OMG_SSH_HANDOFF_HELPER", "OMG_SSH_HANDOFF_DIRECTORY", "OMG_SSH_HANDOFF_TOKEN"]
        for key in keys { config.environmentVariables[key] = "stale-from-another-app" }
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        SessionRuntimeHandoff(resources: missing).configure(&config, pane: UUID())
        for key in keys { #expect(config.environmentVariables[key] == "") }
    }

    @MainActor
    @Test func handoffCapabilityBelongsToTheCurrentAppAndPane() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let helper = root.appendingPathComponent("omgd")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: helper)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let directory = root.appendingPathComponent("requests")
        let handoff = SessionRuntimeHandoff(resources: root, directory: directory)
        var first = Ghostty.SurfaceConfiguration()
        first.environmentVariables["OMG_SSH_HANDOFF_DIRECTORY"] = "old-app"
        handoff.configure(&first, pane: UUID())
        var second = Ghostty.SurfaceConfiguration()
        handoff.configure(&second, pane: UUID())
        #expect(first.environmentVariables["OMG_SSH_HANDOFF_HELPER"] == helper.path)
        #expect(first.environmentVariables["OMG_SSH_HANDOFF_DIRECTORY"] == directory.path)
        #expect(first.environmentVariables["OMG_SSH_HANDOFF_TOKEN"] != second.environmentVariables["OMG_SSH_HANDOFF_TOKEN"])

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var base = Ghostty.SurfaceConfiguration()
        base.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: base)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        handoff.configure(&first, pane: surface.id)
        let name = String(repeating: "a", count: 32)
        let request: [String: Any] = ["token": first.environmentVariables["OMG_SSH_HANDOFF_TOKEN"]!,
            "ssh": "/usr/bin/ssh", "args": ["-N", "host"], "cwd": root.path,
            "viewer": "inline/1", "pid": ProcessInfo.processInfo.processIdentifier]
        try SessionRuntimeBridgeStorage.writePrivateFile(
            at: directory.appendingPathComponent(name + ".json"),
            data: JSONSerialization.data(withJSONObject: request),
            permissions: 0o600
        )
        #expect(handoff.accept(.init(action: .start, id: "omg-runtime-request-" + name, metadata: "type=app"),
                               source: surface, controller: controller))
        #expect(FileManager.default.fileExists(atPath: directory.appendingPathComponent(name + ".failed").path))
        #expect(!FileManager.default.fileExists(atPath: directory.appendingPathComponent(name + ".accepted").path))
        #expect(controller.surfaceTree.first === surface)
    }

    @MainActor
    @Test(.enabled(if: FileManager.default.isExecutableFile(atPath:
        Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd").path),
        "Requires the bundled Session Runtime helper"))
    func packagedHandoffReachesOwningPaneWithoutConnectingToSSH() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("request.py")
        let result = root.appendingPathComponent("result")
        try """
        import json, os, pathlib, time
        directory = pathlib.Path(os.environ['OMG_SSH_HANDOFF_DIRECTORY'])
        name = '1234567890abcdef1234567890abcdef'
        payload = dict(token=os.environ['OMG_SSH_HANDOFF_TOKEN'], ssh='/usr/bin/ssh', args=['-N', 'host'], cwd=os.getcwd(), viewer='inline/1', pid=os.getpid())
        request = directory / (name + '.json')
        fd = os.open(request, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, json.dumps(payload).encode())
        os.fsync(fd)
        os.close(fd)
        os.write(1, ('\\x1b]3008;start=omg-runtime-request-' + name + ';type=app\\x07').encode())
        failed = directory / (name + '.failed')
        for _ in range(100):
            if failed.exists():
                pathlib.Path(\(String(reflecting: result.path))).write_text('acknowledged')
                failed.unlink()
                break
            time.sleep(.05)
        """.write(to: script, atomically: true, encoding: .utf8)
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        let python = try #require(LocalPythonInterpreter.cached())
        config.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(app, withBaseConfig: config)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        for _ in 0..<120 {
            if FileManager.default.fileExists(atPath: result.path) { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(try String(contentsOf: result, encoding: .utf8) == "acknowledged")
        #expect(controller.surfaceTree.first?.runtimeDescriptor == nil)
    }

    @MainActor
    @Test func retryTargetsTheExistingSessionWithoutReplacingItsPane() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let original = Ghostty.SurfaceView(native, baseConfig: config)
        // An unavailable revision avoids launching SSH in this UI integration
        // test; identity must survive even when connection preparation fails.
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "host"),
                                                   revision: "unavailable-test-revision", policy: .init())
        original.runtimeDescriptor = descriptor
        original.runtimeConnectionState = .attention(attempt: 4, message: "offline")
        let controller = TerminalController(app, withSurfaceTree: .init(view: original))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let originalID = original.id
        let retryer = SessionRuntimeRetryRecorder()
        controller.retryRuntimeConnection(for: original, using: retryer)
        #expect(retryer.descriptor == descriptor)
        #expect(original.runtimeConnectionState == .reconnecting(attempt: 5, retryInMilliseconds: nil))
        #expect(controller.surfaceTree.first === original)
        retryer.onFailure?("relay offline")
        #expect(original.runtimeConnectionState == .failed(message: "relay offline"))
        controller.retryRuntimeConnection(for: original, using: retryer)
        let lateFailure = try #require(retryer.onFailure)
        original.runtimeConnectionState = .ready
        lateFailure("stale relay failure")
        #expect(original.runtimeConnectionState == .ready)
        let request = try #require(try JSONSerialization.jsonObject(with:
            Data(descriptor.openRequest(pane: originalID, attachExisting: true).utf8)) as? [String: Any])
        let socket = URL(fileURLWithPath: "/tmp/runtime.sock")
        #expect(SessionRuntimeRetryCommand.arguments(socket: socket, interactive: true) ==
                ["retry-local", socket.path, "--interactive"])
        #expect(SessionRuntimeRetryCommand.arguments(socket: socket, interactive: false) ==
                ["retry-local", socket.path])
        #expect(controller.surfaceTree.first === original)
        #expect(original.id == originalID)
        #expect(original.runtimeDescriptor == descriptor)
        #expect(request["id"] as? String == original.id.uuidString.lowercased())
        #expect(request["create"] as? Bool == false)
    }

    @MainActor
    @Test func runtimeStatusAndFailedAttachKeepTheSameSurfaceAndOutput() async throws {
        let root = URL(fileURLWithPath: "/tmp/omg-error-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let socket = root.appendingPathComponent("s")
        let server = Process()
        let python = try #require(LocalPythonInterpreter.cached())
        server.executableURL = URL(fileURLWithPath: python.executablePath)
        server.arguments = ["-c", """
        import socket,struct,sys
        import time
        s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1]);s.listen(1)
        c,_=s.accept();c.recv(65536)
        status=b'{"state":"reconnecting","attempt":2,"retry_in_ms":1500}'
        c.sendall(struct.pack('>cQI',b'T',1,len(status))+status)
        time.sleep(.3)
        message=b'authentication failed'
        c.sendall(struct.pack('>cQI',b'E',1,len(message))+message)
        time.sleep(.4)
        c.close();s.close()
        """, socket.path]
        try server.run()
        defer {
            if server.isRunning { server.terminate() }
            try? FileManager.default.removeItem(at: root)
        }
        for _ in 0..<100 where !FileManager.default.fileExists(atPath: socket.path) {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(FileManager.default.fileExists(atPath: socket.path))
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.environmentVariables["OMG_RUNTIME_SOCKET"] = socket.path
        config.environmentVariables["OMG_RUNTIME_PANE_ID"] = UUID().uuidString.lowercased()
        let view = Ghostty.SurfaceView(native, baseConfig: config)
        view.runtimeDescriptor = .init(connection: try GitSSHConnection(destination: "host"), revision: "test", policy: .init())
        view.runtimeConnectionState = .connecting(attempt: 0)
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        for _ in 0..<150 where view.runtimeConnectionState != .reconnecting(attempt: 2, retryInMilliseconds: 1_500) {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(view.runtimeConnectionState == .reconnecting(attempt: 2, retryInMilliseconds: 1_500))
        for _ in 0..<150 where view.runtimeConnectionState != .failed(message: "authentication failed") {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(view.runtimeConnectionState == .failed(message: "authentication failed"))
        #expect(controller.surfaceTree.first === view)
        #expect(view.contextSignal?.id == "omg-runtime-state")
    }

    @MainActor
    @Test(.enabled(if: FileManager.default.isExecutableFile(atPath:
        Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd").path),
        "Requires the bundled Session Runtime helper"))
    func midSessionDisconnectEmitsReconnectingInsteadOfFailureAndRecovers() async throws {
        let root = URL(fileURLWithPath: "/tmp/omg-reconn-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let socket = root.appendingPathComponent("s")
        let dropMarker = root.appendingPathComponent("drop")
        let helper = Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd")
        let server = Process()
        let python = try #require(LocalPythonInterpreter.cached())
        server.executableURL = URL(fileURLWithPath: python.executablePath)
        server.arguments = ["-c", """
        import json,os,pathlib,signal,socket,struct,subprocess,sys,time
        root=pathlib.Path(sys.argv[1]); state=root/'host'; state.mkdir(mode=0o700)
        host=subprocess.Popen([sys.argv[2],'host',str(state),'--','/bin/sleep','30'])
        def stop(*args): raise SystemExit()
        signal.signal(signal.SIGTERM,stop)
        def packet(kind,seq,data=b''): return struct.pack('>cQI',kind,seq,len(data))+data
        def exact(s,n):
            data=b''
            while len(data)<n:
                chunk=s.recv(n-len(data))
                if not chunk: raise EOFError()
                data+=chunk
            return data
        def frame(s):
            kind,seq,size=struct.unpack('>cQI',exact(s,13))
            return kind,seq,exact(s,size)
        def relay_once(listener, gen):
            client,_=listener.accept(); client.settimeout(5)
            _,_,handshake=frame(client)
            status=json.dumps(dict(state='connecting',attempt=0)).encode()
            client.sendall(packet(b'T',gen,status))
            with socket.socket(socket.AF_UNIX) as upstream:
                upstream.settimeout(5)
                upstream.connect(str(state/'host.sock'))
                upstream.sendall(packet(b'C',1,handshake))
                while True:
                    kind,_,data=frame(upstream)
                    if kind==b'E': raise RuntimeError(data.decode('utf-8','replace'))
                    if kind!=b'D': continue
                    inner,_,_=struct.unpack('>cQI',data[:13])
                    if inner in (b'J',b'S'): client.sendall(data)
                    if inner==b'S': break
                client.sendall(packet(b'W',gen))
                return client
        try:
            for _ in range(200):
                if (state/'host.sock').exists(): break
                time.sleep(.01)
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(root/'s')); listener.listen(4)
                first=relay_once(listener, 1)
                for _ in range(300):
                    if (root/'drop').exists(): break
                    time.sleep(.01)
                first.close()
                second=relay_once(listener, 2)
                for _ in range(300):
                    if (root/'done').exists(): break
                    time.sleep(.01)
                second.close()
        finally:
            host.terminate(); host.wait(timeout=5)
        """, root.path, helper.path]
        try server.run()
        defer {
            if server.isRunning {
                server.terminate()
                server.waitUntilExit()
            }
            try? FileManager.default.removeItem(at: root)
        }
        for _ in 0..<200 where !FileManager.default.fileExists(atPath: socket.path) {
            try await Task.sleep(for: .milliseconds(20))
        }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        let paneID = UUID()
        let descriptor = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "host"),
            revision: "test",
            policy: .init()
        )
        defer { SessionRuntimeHistoryStore.remove(for: descriptor, paneID: paneID) }
        var config = Ghostty.SurfaceConfiguration()
        config.environmentVariables["OMG_RUNTIME_SOCKET"] = socket.path
        config.environmentVariables["OMG_RUNTIME_PANE_ID"] = try descriptor.openRequest(
            pane: paneID,
            attachExisting: false
        )
        let view = Ghostty.SurfaceView(native, baseConfig: config, uuid: paneID)
        view.runtimeDescriptor = descriptor
        var observed: [SessionRuntimeConnectionState] = []
        let cancellable = view.$runtimeConnectionState.sink { state in
            if let state { observed.append(state) }
        }
        defer { cancellable.cancel() }
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        for _ in 0..<250 where view.runtimeConnectionState != .ready {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(view.runtimeConnectionState == .ready)
        observed.removeAll()
        try Data().write(to: dropMarker)
        for _ in 0..<250 where !observed.contains(.ready) {
            try await Task.sleep(for: .milliseconds(20))
        }
        try? Data().write(to: root.appendingPathComponent("done"))
        #expect(observed.contains(.reconnecting(attempt: 1, retryInMilliseconds: 100)))
        #expect(observed.contains(.ready))
        #expect(!observed.contains { if case .failed = $0 { return true }; return false })
    }

    @MainActor
    @Test func networkRecoveryPrioritizesForegroundAndSkipsHealthyOrInteractiveRelays() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let views = try (0..<5).map { _ in
            let controller = try fixture.tab()
            return try #require(controller.surfaceTree.first)
        }
        let descriptor = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "fixture"), revision: "test", policy: .init()
        )
        let direct = URL(fileURLWithPath: "/tmp/direct.sock")
        let inline = URL(fileURLWithPath: "/tmp/inline.sock")
        for view in views {
            view.runtimeDescriptor = descriptor
            view.runtimeConnectionState = .reconnecting(attempt: 2, retryInMilliseconds: 500)
        }
        views[2].runtimeConnectionState = .ready
        views[3].runtimeConnectionState = .attention(attempt: 1, message: nil)
        views[4].runtimeInlineSession = .init(
            descriptor: descriptor, pane: UUID(), connectionID: "fixture", socket: inline,
            helperPID: getpid(), bootID: try #require(SessionRuntimeInlineSession.currentBootID)
        )
        views[4].inlineRuntimeConnectionState = .reconnecting(attempt: 3, retryInMilliseconds: 1000)
        let targets = SessionRuntimeConnections.recoveryTargets(surfaces: views, foreground: views[4]) { _ in direct }
        #expect(targets.map(\.socket) == [inline, direct])
        #expect(targets.first?.surface === views[4])
        #expect(SessionRuntimeConnections.recoveryTargets(
            surfaces: [views[2], views[3]], foreground: nil, directSocket: { _ in direct }
        ).isEmpty)
    }

    @MainActor
    @Test func relayRespawnMatchesRecoverableStatesOnly() {
        #expect(TerminalController.shouldRespawnRelay(for: .reconnecting(attempt: 1, retryInMilliseconds: 100)))
        #expect(TerminalController.shouldRespawnRelay(for: .reconnecting(attempt: 2, retryInMilliseconds: nil)))
        #expect(TerminalController.shouldRespawnRelay(for: .failed(message: "disconnected", retryable: true)))
        #expect(!TerminalController.shouldRespawnRelay(for: .failed(message: "closed", retryable: false)))
        #expect(!TerminalController.shouldRespawnRelay(for: .ready))
        #expect(!TerminalController.shouldRespawnRelay(for: .connecting(attempt: 0)))
        #expect(!TerminalController.shouldRespawnRelay(for: .attention(attempt: 1, message: "auth")))
        #expect(!TerminalController.shouldRespawnRelay(for: .exited(exitCode: 0)))
    }

    @MainActor
    @Test func inMemoryCloseQueueKeepsTestIntentWithoutStartingUserConnections() throws {
        let queue = SessionRuntimeCloseQueue(url: nil)
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "test-only-host"),
                                                   revision: "test", policy: .init())
        let request = SessionRuntimeCloseRequest(pane: UUID(), descriptor: descriptor)
        try queue.enqueue([request])
        queue.start()
        queue.retry()
        #expect(queue.requests == [request])
        try queue.acknowledge(request)
        #expect(queue.requests.isEmpty)
    }

    @MainActor
    @Test func closeIntentSurvivesRestartAndRequiresAcknowledgement() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("closes.json")
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "host"),
                                                   revision: "test", policy: .init())
        let request = SessionRuntimeCloseRequest(pane: UUID(), descriptor: descriptor)
        let first = SessionRuntimeCloseQueue(url: url)
        try first.enqueue([request, request])
        let restarted = SessionRuntimeCloseQueue(url: url)
        #expect(restarted.requests == [request])
        try restarted.acknowledge(request)
        #expect(SessionRuntimeCloseQueue(url: url).requests.isEmpty)
        try Data("invalid".utf8).write(to: url)
        let corrupt = SessionRuntimeCloseQueue(url: url)
        #expect(throws: (any Error).self) { try corrupt.enqueue([request]) }
        #expect(try String(contentsOf: url, encoding: .utf8) == "invalid")
    }

    @MainActor
    @Test(.enabled(if: FileManager.default.isExecutableFile(atPath:
        Bundle.main.resourceURL!.appendingPathComponent("session-runtime/omgd").path),
        "Requires the bundled Session Runtime helper"))
    func sshHandoffApprovesAnInlineViewerWithoutReplacingThePaneOrOpeningATab() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let local = try #require(controller.surfaceTree.first)
        let before = Set(TerminalController.all.map(ObjectIdentifier.init))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let handoff = SessionRuntimeHandoff(directory: root)
        var requestConfig = Ghostty.SurfaceConfiguration()
        handoff.configure(&requestConfig, pane: local.id)
        let name = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let request: [String: Any] = [
            "token": try #require(requestConfig.environmentVariables["OMG_SSH_HANDOFF_TOKEN"]),
            "ssh": "/usr/bin/ssh", "args": ["host"], "cwd": root.path,
            "viewer": "inline/1", "pid": ProcessInfo.processInfo.processIdentifier,
            "remote_cwd": "/srv/project"
        ]
        try SessionRuntimeBridgeStorage.writePrivateFile(at: root.appendingPathComponent(name + ".json"),
            data: JSONSerialization.data(withJSONObject: request), permissions: 0o600)
        #expect(handoff.accept(.init(action: .start, id: "omg-runtime-request-" + name, metadata: "type=app"),
                               source: local, controller: controller))
        let approved = try SessionRuntimeBridgeStorage.readPrivateFile(
            at: root.appendingPathComponent(name + ".accepted"), maximumSize: 65_536)
        let payload = try #require(JSONSerialization.jsonObject(with: approved) as? [String: Any])
        let socket = URL(fileURLWithPath: try #require(payload["socket"] as? String))
        defer { try? FileManager.default.removeItem(at: socket.deletingLastPathComponent()) }
        #expect(Set(TerminalController.all.map(ObjectIdentifier.init)) == before)
        #expect(controller.surfaceTree.first === local)
        let inline = try #require(local.runtimeInlineSession)
        #expect(inline.descriptor.connection?.destination == "host")
        #expect(inline.descriptor.initialWorkingDirectory == "/srv/project")
        #expect(inline.pane != local.id)
        #expect(inline.isRunningInThisBoot)
        let connectionPath = try #require(payload["configuration"] as? String)
        let connection = try #require(JSONSerialization.jsonObject(with:
            Data(contentsOf: URL(fileURLWithPath: connectionPath))) as? [String: Any])
        #expect(connection["tty_authentication"] as? Bool == true)
    }

    @MainActor
    @Test func newTabIsLocalButSplitInheritsRuntime() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let view = Ghostty.SurfaceView(native, baseConfig: config)
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "host", localWorkingDirectory: "/tmp"), revision: "test", policy: .init())
        view.runtimeDescriptor = descriptor
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        try descriptor.configure(&config)
        config.environmentVariables["OMG_RUNTIME_SOCKET"] = "/tmp/remote.sock"
        config.environmentVariables["OMG_RUNTIME_PANE_ID"] = "old"
        let tab = try #require(controller.tabConfiguration(inherited: config, from: view))
        #expect(tab.workingDirectory == "/tmp")
        #expect(tab.command == nil)
        #expect(tab.environmentVariables[SessionRuntimeDescriptor.environmentKey] == nil)
        #expect(tab.environmentVariables["OMG_RUNTIME_SOCKET"] == nil)
        #expect(tab.environmentVariables["OMG_RUNTIME_PANE_ID"] == nil)
        view.pwd = "/srv/project with spaces/中文"
        let split = try #require(try controller.splitConfiguration(
            inherited: config, from: view, runtimeRevision: "current", localRuntimeEnabled: true
        ))
        let encoded = try #require(split.environmentVariables[SessionRuntimeDescriptor.environmentKey])
        let next = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: Data(encoded.utf8))
        #expect(next.isLocal)
        #expect(next.revision == "current")
        #expect(next.localWorkingDirectory == "/tmp")
        #expect(next.initialWorkingDirectory == "/tmp")
        #expect(view.runtimeDescriptor == descriptor)
        #expect(split.workingDirectory == "/tmp")
        #expect(split.command?.contains("'+ssh'") == true)
        #expect(split.command?.contains("'--remote-working-directory=/srv/project with spaces/中文'") == true)
        #expect(split.command?.contains("'host'") == true)
        #expect(split.environmentVariables["OMG_RUNTIME_SOCKET"] == nil)
        #expect(split.environmentVariables["OMG_RUNTIME_PANE_ID"] == nil)
    }

    @MainActor
    @Test func localRuntimeStaysLocalAndNewTabsInheritItsDurableBackend() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let view = Ghostty.SurfaceView(try #require(app.app), baseConfig: config)
        var descriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: "local-test",
            policy: .init(detachedTTLSeconds: 86_400, closeOnAgentDone: false),
            localWorkingDirectory: "/tmp"
        )
        descriptor.initialWorkingDirectory = "/tmp"
        view.runtimeDescriptor = descriptor
        view.pwd = "/tmp/project"
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        var currentPolicy = SessionRuntimePolicy()
        currentPolicy.detachedTTLSeconds = 3_600
        currentPolicy.expiresAt = 1_900_000_000
        currentPolicy.closeOnAgentDone = true
        currentPolicy.agentDoneGraceSeconds = 20
        currentPolicy.recordRetentionSeconds = 172_800

        var context = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "local")
        context.applyRuntimeConnection(descriptor, workingDirectory: "/tmp/project", state: .ready)
        #expect(!context.isSSHSession)
        #expect(context.workingDirectory == "/tmp/project")
        #expect(context.workspace == nil)

        let tab = try #require(controller.tabConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-current",
            runtimePolicy: currentPolicy
        ))
        let tabEncoded = try #require(tab.environmentVariables[SessionRuntimeDescriptor.environmentKey])
        let tabDescriptor = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: Data(tabEncoded.utf8))
        #expect(tabDescriptor.isLocal)
        #expect(tabDescriptor.revision == "local-current")
        #expect(tabDescriptor.policy == currentPolicy)
        #expect(view.runtimeDescriptor == descriptor)
        #expect(tabDescriptor.initialWorkingDirectory == nil)
        #expect(tab.workingDirectory == nil)
        #expect(tab.command == config.command)
        #expect(tab.initialInput == config.initialInput)

        let split = try #require(try controller.splitConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-next",
            runtimePolicy: currentPolicy
        ))
        let splitEncoded = try #require(split.environmentVariables[SessionRuntimeDescriptor.environmentKey])
        let splitDescriptor = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: Data(splitEncoded.utf8))
        #expect(splitDescriptor.isLocal)
        #expect(splitDescriptor.revision == "local-next")
        #expect(splitDescriptor.policy == currentPolicy)
        #expect(splitDescriptor.initialWorkingDirectory == nil)
        #expect(view.runtimeDescriptor == descriptor)
        #expect(split.workingDirectory == nil)
        #expect(split.command == config.command)
        #expect(split.initialInput == config.initialInput)
    }

    @MainActor
    @Test func localRuntimeTabsAndSplitsKeepCustomDefaultAndDisabledCwdInheritance() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/usr/bin/env"
        config.workingDirectory = "/tmp/custom-default"
        config.initialInput = "start"
        config.environmentVariables["CUSTOM_VALUE"] = "kept"
        let view = Ghostty.SurfaceView(try #require(app.app), baseConfig: config)
        view.runtimeDescriptor = .init(
            connection: nil,
            revision: "local-test",
            policy: .init(),
            localWorkingDirectory: "/tmp/original"
        )
        view.pwd = "/tmp/terminal-current"
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }

        let tab = try #require(controller.tabConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-current"
        ))
        let tabDescriptor = try JSONDecoder().decode(
            SessionRuntimeDescriptor.self,
            from: Data(try #require(tab.environmentVariables[SessionRuntimeDescriptor.environmentKey]).utf8)
        )
        #expect(tab.workingDirectory == "/tmp/custom-default")
        #expect(tabDescriptor.initialWorkingDirectory == "/tmp/custom-default")
        #expect(tab.command == config.command)
        #expect(tab.initialInput == config.initialInput)
        #expect(tab.environmentVariables["CUSTOM_VALUE"] == "kept")

        let split = try #require(try controller.splitConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-current"
        ))
        let splitDescriptor = try JSONDecoder().decode(
            SessionRuntimeDescriptor.self,
            from: Data(try #require(split.environmentVariables[SessionRuntimeDescriptor.environmentKey]).utf8)
        )
        #expect(split.workingDirectory == "/tmp/custom-default")
        #expect(splitDescriptor.initialWorkingDirectory == "/tmp/custom-default")
        #expect(split.command == config.command)
        #expect(split.initialInput == config.initialInput)
        #expect(split.environmentVariables["CUSTOM_VALUE"] == "kept")

        config.workingDirectory = nil
        let defaultTab = try #require(controller.tabConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-current"
        ))
        let defaultDescriptor = try JSONDecoder().decode(
            SessionRuntimeDescriptor.self,
            from: Data(try #require(defaultTab.environmentVariables[SessionRuntimeDescriptor.environmentKey]).utf8)
        )
        #expect(defaultTab.workingDirectory == nil)
        #expect(defaultDescriptor.initialWorkingDirectory == nil)
        let defaultSplit = try #require(try controller.splitConfiguration(
            inherited: config,
            from: view,
            runtimeRevision: "local-current"
        ))
        let defaultSplitDescriptor = try JSONDecoder().decode(
            SessionRuntimeDescriptor.self,
            from: Data(try #require(defaultSplit.environmentVariables[SessionRuntimeDescriptor.environmentKey]).utf8)
        )
        #expect(defaultSplit.workingDirectory == nil)
        #expect(defaultSplitDescriptor.initialWorkingDirectory == nil)
    }

    @MainActor
    @Test func windowCloseSuspendsRetainedRuntimeSurfaceAndReattachResumesIt() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let runtimeSurface = Ghostty.SurfaceView(native, baseConfig: config)
        runtimeSurface.runtimeDescriptor = .init(
            connection: nil,
            revision: "window-lifecycle",
            policy: .init()
        )
        let runtimeController = TerminalController(app, withSurfaceTree: .init(view: runtimeSurface))
        let originalID = runtimeSurface.id
        var restoredController: TerminalController?

        let execSurface = Ghostty.SurfaceView(native, baseConfig: config)
        let execController = TerminalController(app, withSurfaceTree: .init(view: execSurface))
        defer {
            for controller in [runtimeController, restoredController, execController].compactMap({ $0 }) {
                controller.window?.delegate = nil
                controller.window?.close()
            }
        }
        _ = try #require(runtimeController.window)
        runtimeController.closeWindowImmediately()
        #expect(runtimeSurface.runtimeAttachmentSuspended)

        restoredController = TerminalController(app, withSurfaceTree: .init(view: runtimeSurface))
        _ = try #require(restoredController?.window)
        #expect(runtimeSurface.id == originalID)
        #expect(!runtimeSurface.runtimeAttachmentSuspended)

        _ = try #require(execController.window)
        execController.closeWindowImmediately()
        #expect(!execSurface.runtimeAttachmentSuspended)
    }

    @MainActor
    @Test func disablingLocalRuntimePreservesInheritedGhosttyLaunchConfiguration() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/usr/bin/env"
        config.workingDirectory = nil
        config.initialInput = "initial draft"
        config.waitAfterCommand = true
        config.environmentVariables["CUSTOM_VALUE"] = "kept"
        let descriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: "old-local",
            policy: .init(),
            localWorkingDirectory: "/tmp/original"
        )
        let view = Ghostty.SurfaceView(native, baseConfig: config)
        view.runtimeDescriptor = descriptor
        view.pwd = "/tmp/current-terminal"
        let controller = TerminalController(app, withSurfaceTree: .init(view: view))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        try descriptor.configure(&config)
        config.environmentVariables["OMG_RUNTIME_SOCKET"] = "/tmp/old.sock"
        config.environmentVariables["OMG_RUNTIME_PANE_ID"] = "old-pane"

        let tab = try #require(controller.tabConfiguration(
            inherited: config,
            from: view,
            localRuntimeEnabled: false
        ))
        let split = try #require(try controller.splitConfiguration(
            inherited: config,
            from: view,
            localRuntimeEnabled: false
        ))
        let routingKeys = [
            SessionRuntimeDescriptor.environmentKey,
            SessionRuntimeDescriptor.localRuntimeEnvironmentKey,
            SessionRuntimeDescriptor.attachExistingEnvironmentKey,
            SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey,
            "OMG_RUNTIME_SOCKET",
            "OMG_RUNTIME_PANE_ID",
        ]

        for result in [tab, split] {
            #expect(result.workingDirectory == nil)
            #expect(result.command == config.command)
            #expect(result.initialInput == config.initialInput)
            #expect(result.waitAfterCommand == config.waitAfterCommand)
            #expect(result.environmentVariables["CUSTOM_VALUE"] == "kept")
            for key in routingKeys { #expect(result.environmentVariables[key] == nil) }
        }
    }

    @Test func runtimeDescriptorsReadLegacySSHArchivesAndLocalRequests() throws {
        let remote = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "devbox"),
            revision: "old",
            policy: .init()
        )
        var legacyObject = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(remote)) as? [String: Any])
        legacyObject.removeValue(forKey: "localWorkingDirectory")
        let legacyData = try JSONSerialization.data(withJSONObject: legacyObject)
        let restored = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: legacyData)
        #expect(restored.connection?.destination == "devbox")

        let local = SessionRuntimeDescriptor(
            connection: nil,
            revision: "new",
            policy: .init(),
            localWorkingDirectory: "/tmp/project",
            initialWorkingDirectory: "/tmp/project"
        )
        let id = UUID()
        let fresh = try #require(try JSONSerialization.jsonObject(with:
            Data(local.openRequest(pane: id, attachExisting: false).utf8)) as? [String: Any])
        let restoredRequest = try #require(try JSONSerialization.jsonObject(with:
            Data(local.openRequest(pane: id, attachExisting: true).utf8)) as? [String: Any])
        #expect(fresh["cwd"] as? String == "/tmp/project")
        #expect(fresh["create"] as? Bool == true)
        #expect(restoredRequest["cwd"] == nil)
        #expect(restoredRequest["create"] as? Bool == false)

        var config = Ghostty.SurfaceConfiguration()
        try local.configure(&config)
        #expect(config.environmentVariables[SessionRuntimeDescriptor.localRuntimeEnvironmentKey] == "1")
        #expect(config.environmentVariables[SessionRuntimeDescriptor.attachExistingEnvironmentKey] == "")
        try local.configureAttachExisting(&config)
        #expect(config.environmentVariables[SessionRuntimeDescriptor.attachExistingEnvironmentKey] == "1")

        var attachRestoreConfig = Ghostty.SurfaceConfiguration()
        attachRestoreConfig.workingDirectory = "/tmp/saved-pane-dir"
        try local.configureSavedRestore(&attachRestoreConfig, createRuntime: false)
        #expect(attachRestoreConfig.workingDirectory == nil)
        #expect(attachRestoreConfig.environmentVariables[SessionRuntimeDescriptor.attachExistingEnvironmentKey] == "1")
        #expect(attachRestoreConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey] == "/tmp/saved-pane-dir")

        var fallbackRestoreConfig = Ghostty.SurfaceConfiguration()
        try local.configureSavedRestore(&fallbackRestoreConfig, createRuntime: false)
        #expect(fallbackRestoreConfig.workingDirectory == nil)
        #expect(fallbackRestoreConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey] == "/tmp/project")

        var sshRestoreConfig = Ghostty.SurfaceConfiguration()
        sshRestoreConfig.workingDirectory = "/tmp/local-dir"
        try remote.configureSavedRestore(&sshRestoreConfig, createRuntime: false)
        #expect(sshRestoreConfig.workingDirectory == nil)
        #expect(sshRestoreConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey] == nil)
    }

    @MainActor
    @Test func automaticLocalRuntimePreservesGhosttyLaunchConfiguration() throws {
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/usr/bin/python3 -c 'print(1)'"
        config.workingDirectory = "/tmp/custom default"
        config.initialInput = "initial draft"
        config.waitAfterCommand = true
        config.environmentVariables["CUSTOM_LAUNCH_ENV"] = "kept"

        let descriptor = try SessionRuntimeConnections.configureLocalRuntime(
            &config,
            policy: .init(),
            revision: "launch-test"
        )
        #expect(descriptor.isLocal)
        #expect(descriptor.localWorkingDirectory == "/tmp/custom default")
        #expect(config.command == "/usr/bin/python3 -c 'print(1)'")
        #expect(config.workingDirectory == "/tmp/custom default")
        #expect(config.initialInput == "initial draft")
        #expect(config.waitAfterCommand)
        #expect(config.environmentVariables["CUSTOM_LAUNCH_ENV"] == "kept")

        var inheritedDefault = Ghostty.SurfaceConfiguration()
        let noInheritedDirectory = try SessionRuntimeConnections.configureLocalRuntime(
            &inheritedDefault,
            policy: .init(),
            revision: "launch-test"
        )
        #expect(inheritedDefault.workingDirectory == nil)
        #expect(noInheritedDirectory.initialWorkingDirectory == nil)
    }

    @MainActor
    @Test func automaticLocalRuntimeFallsBackWithoutPackagedResourcesOrDuringTests() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let runtime = root.appendingPathComponent("session-runtime", isDirectory: true)
        try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: true)
        try Data("revision\n".utf8).write(to: runtime.appendingPathComponent("revision"))
        try Data("snapshot\n".utf8).write(to: runtime.appendingPathComponent("snapshot-revision"))
        let helper = runtime.appendingPathComponent("omgd")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: helper)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        #expect(!SessionRuntimeConnections.hasAutomaticLocalRuntimeResources(at: nil, isRunningTests: false))
        #expect(!SessionRuntimeConnections.hasAutomaticLocalRuntimeResources(at: root, isRunningTests: true))
        #expect(SessionRuntimeConnections.hasAutomaticLocalRuntimeResources(at: root, isRunningTests: false))

        var enabledConfig = Ghostty.SurfaceConfiguration()
        #expect(SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
            &enabledConfig,
            policy: .init(),
            enabled: true,
            resources: root,
            isRunningTests: false
        ))
        #expect(enabledConfig.environmentVariables[SessionRuntimeDescriptor.localRuntimeEnvironmentKey] == "1")

        var testConfig = Ghostty.SurfaceConfiguration()
        #expect(!SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
            &testConfig,
            policy: .init(),
            enabled: true,
            resources: root,
            isRunningTests: true
        ))
        #expect(testConfig.environmentVariables[SessionRuntimeDescriptor.environmentKey] == nil)

        try FileManager.default.removeItem(at: helper)
        #expect(!SessionRuntimeConnections.hasAutomaticLocalRuntimeResources(at: root, isRunningTests: false))
    }

    @MainActor
    @Test func persistedSessionUsesItsCachedRevisionHelper() throws {
        let support = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let version = support.appendingPathComponent("session-runtime/versions/older", isDirectory: true)
        try FileManager.default.createDirectory(at: version, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: support) }
        try Data("older\n".utf8).write(to: version.appendingPathComponent("revision"))
        try Data("snapshot-older\n".utf8).write(to: version.appendingPathComponent("snapshot-revision"))
        let helper = version.appendingPathComponent("omgd")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: helper)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        #expect(try SessionRuntimeConnections.cachedHelperURL(
            forRevision: "older",
            applicationSupportRoot: support
        ) == helper)
        #expect(throws: (any Error).self) {
            try SessionRuntimeConnections.cachedHelperURL(forRevision: "current", applicationSupportRoot: support)
        }
        #expect(SessionRuntimeConnections.canonicalSnapshotRevision("9c4d662347abb5857b04\n") == "59c5cc7b4d1fe408faf5")
        #expect(SessionRuntimeConnections.canonicalSnapshotRevision("59c5cc7b4d1fe408faf5\n") == "59c5cc7b4d1fe408faf5")
    }

    @Test func localStateNamespacesAreStableAndSeparateForAppUsersAndRevisions() {
        let descriptor = SessionRuntimeDescriptor(connection: nil, revision: "current", policy: .init())
        let home = URL(fileURLWithPath: "/tmp/local-runtime-user-a", isDirectory: true)
        let support = URL(fileURLWithPath: "/tmp/OMG Dev", isDirectory: true)
        let first = SessionRuntimeConnections.localStateDirectory(
            for: descriptor,
            applicationSupportRoot: support,
            homeDirectory: home
        )
        let same = SessionRuntimeConnections.localStateDirectory(
            for: descriptor,
            applicationSupportRoot: support,
            homeDirectory: home
        )
        let otherUser = SessionRuntimeConnections.localStateDirectory(
            for: descriptor,
            applicationSupportRoot: URL(fileURLWithPath: "/tmp/OMG", isDirectory: true),
            homeDirectory: URL(fileURLWithPath: "/tmp/local-runtime-user-b", isDirectory: true)
        )
        let otherChannelSameUser = SessionRuntimeConnections.localStateDirectory(
            for: descriptor,
            applicationSupportRoot: URL(fileURLWithPath: "/tmp/OMG", isDirectory: true),
            homeDirectory: home
        )
        var older = descriptor
        older.revision = "older"
        let olderRevision = SessionRuntimeConnections.localStateDirectory(
            for: older,
            applicationSupportRoot: support,
            homeDirectory: home
        )
        let expectedHash = SHA256.hash(data: Data("omg-local-v2\0/tmp/OMG Dev".utf8))
            .map { String(format: "%02x", $0) }.joined().prefix(20)
        #expect(first == same)
        #expect(first == olderRevision)
        #expect(first.lastPathComponent == String(expectedHash))
        #expect(first != otherUser)
        #expect(first != otherChannelSameUser)

        let legacyCurrent = SessionRuntimeConnections.legacyLocalStateDirectory(
            supportRoot: support,
            revision: "current",
            homeDirectory: home
        )
        let legacyOlder = SessionRuntimeConnections.legacyLocalStateDirectory(
            supportRoot: support,
            revision: "older",
            homeDirectory: home
        )
        #expect(legacyCurrent != legacyOlder)
        #expect(legacyCurrent != first)
    }

    @Test func canonicalSnapshotRevisionMapsAllEightLegacyPrefixes() {
        let legacyPrefixes = [
            "c9147626cf9b9ba9a27e",
            "30858d155b39136be649",
            "78942cc9c20bfea0a90b",
            "9c4d662347abb5857b04",
            "28eb8860dee53f323499",
            "fa3d1581b35d56a5313b",
            "34029d65b7accbcca31c",
            "bea238dc09e4f1e07d09",
        ]
        for prefix in legacyPrefixes {
            #expect(SessionRuntimeConnections.canonicalSnapshotRevision("\(prefix)\n") == "59c5cc7b4d1fe408faf5")
        }
        #expect(SessionRuntimeConnections.canonicalSnapshotRevision("59c5cc7b4d1fe408faf5\n") == "59c5cc7b4d1fe408faf5")
        #expect(SessionRuntimeConnections.canonicalSnapshotRevision("custom-snapshot-epoch\n") == "custom-snapshot-epoch")
    }

    @Test func normalizedForRestoreUpgradesLocalAlwaysAndSSHWhenCachedVersionIncompatible() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let resources = root.appendingPathComponent("Resources", isDirectory: true)
        let bundledRuntime = resources.appendingPathComponent("session-runtime", isDirectory: true)
        let support = root.appendingPathComponent("Support", isDirectory: true)
        try FileManager.default.createDirectory(at: bundledRuntime, withIntermediateDirectories: true)
        try Data("rev-current\n".utf8).write(to: bundledRuntime.appendingPathComponent("revision"))
        try Data("59c5cc7b4d1fe408faf5\n".utf8).write(to: bundledRuntime.appendingPathComponent("snapshot-revision"))

        let localOld = SessionRuntimeDescriptor(
            connection: nil,
            revision: "rev-old-local",
            policy: .init(),
            localWorkingDirectory: "/tmp"
        )
        let normalizedLocal = SessionRuntimeConnections.normalizedForRestore(
            localOld,
            applicationSupportRoot: support,
            resources: resources
        )
        #expect(normalizedLocal.revision == "rev-current")

        let connection = try GitSSHConnection(destination: "devbox")
        let compatibleSSH = SessionRuntimeDescriptor(connection: connection, revision: "rev-ssh-compat", policy: .init())
        let compatDir = support.appendingPathComponent("session-runtime/versions/rev-ssh-compat", isDirectory: true)
        try FileManager.default.createDirectory(at: compatDir, withIntermediateDirectories: true)
        try Data("rev-ssh-compat\n".utf8).write(to: compatDir.appendingPathComponent("revision"))
        try Data("34029d65b7accbcca31c\n".utf8).write(to: compatDir.appendingPathComponent("snapshot-revision"))
        #expect(SessionRuntimeConnections.normalizedForRestore(
            compatibleSSH,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "rev-ssh-compat")

        let incompatibleSSH = SessionRuntimeDescriptor(connection: connection, revision: "rev-ssh-incompat", policy: .init())
        let incompatDir = support.appendingPathComponent("session-runtime/versions/rev-ssh-incompat", isDirectory: true)
        try FileManager.default.createDirectory(at: incompatDir, withIntermediateDirectories: true)
        try Data("rev-ssh-incompat\n".utf8).write(to: incompatDir.appendingPathComponent("revision"))
        try Data("different-snapshot-rev\n".utf8).write(to: incompatDir.appendingPathComponent("snapshot-revision"))
        #expect(SessionRuntimeConnections.normalizedForRestore(
            incompatibleSSH,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "rev-current")

        let missingSSH = SessionRuntimeDescriptor(connection: connection, revision: "rev-ssh-missing", policy: .init())
        #expect(SessionRuntimeConnections.normalizedForRestore(
            missingSSH,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "rev-current")
    }

    @Test func unifiedRemoteDescriptorNormalizesToCurrentRevisionWhileLegacyMonolithicStaysPinned() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let resources = root.appendingPathComponent("Resources", isDirectory: true)
        let bundledRuntime = resources.appendingPathComponent("session-runtime", isDirectory: true)
        let support = root.appendingPathComponent("Support", isDirectory: true)
        try FileManager.default.createDirectory(at: bundledRuntime, withIntermediateDirectories: true)
        try Data("rev-0223\n".utf8).write(to: bundledRuntime.appendingPathComponent("revision"))
        try Data("7abe5365444c63ee8df6\n".utf8).write(to: bundledRuntime.appendingPathComponent("snapshot-revision"))

        let connection = try GitSSHConnection(destination: "cloud")

        // 1. Legacy v0.22.1 JSON archive (no remoteHostModel, no per-target snapshot-revision) stays pinned.
        let legacyDir = support.appendingPathComponent("session-runtime/versions/ad43611e", isDirectory: true)
        try FileManager.default.createDirectory(at: legacyDir, withIntermediateDirectories: true)
        try Data("ad43611e\n".utf8).write(to: legacyDir.appendingPathComponent("revision"))
        try Data("7abe5365444c63ee8df6\n".utf8).write(to: legacyDir.appendingPathComponent("snapshot-revision"))
        let legacyJSON = try JSONEncoder().encode(
            SessionRuntimeDescriptor(connection: connection, revision: "ad43611e", policy: .init())
        )
        let legacyDecoded = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: legacyJSON)
        #expect(legacyDecoded.remoteHostModel == nil)
        #expect(!legacyDecoded.usesUnifiedRemoteHost)
        let legacyNorm = SessionRuntimeConnections.restoreNormalization(
            legacyDecoded,
            applicationSupportRoot: support,
            resources: resources
        )
        #expect(legacyNorm.descriptor.revision == "ad43611e")
        #expect(legacyNorm.descriptor.remoteHostModel == nil)
        #expect(legacyNorm.handoffSourceDescriptor == nil)

        // 2. Unified remote descriptor with compatible snapshot-revision upgrades to currentRevision in-place.
        let unifiedDir = support.appendingPathComponent("session-runtime/versions/rev-0222", isDirectory: true)
        try FileManager.default.createDirectory(
            at: unifiedDir.appendingPathComponent("linux-x86_64", isDirectory: true),
            withIntermediateDirectories: true
        )
        try Data("rev-0222\n".utf8).write(to: unifiedDir.appendingPathComponent("revision"))
        try Data("7abe5365444c63ee8df6\n".utf8).write(to: unifiedDir.appendingPathComponent("snapshot-revision"))
        try Data("7abe5365444c63ee8df6\n".utf8)
            .write(to: unifiedDir.appendingPathComponent("linux-x86_64/snapshot-revision"))

        let unifiedExplicit = SessionRuntimeDescriptor(
            connection: connection,
            revision: "rev-0222",
            policy: .init(),
            remoteHostModel: SessionRuntimeDescriptor.unifiedRemoteHostModel
        )
        let roundTripped = try JSONDecoder().decode(
            SessionRuntimeDescriptor.self,
            from: JSONEncoder().encode(unifiedExplicit)
        )
        #expect(roundTripped.usesUnifiedRemoteHost)
        let unifiedNorm = SessionRuntimeConnections.restoreNormalization(
            roundTripped,
            applicationSupportRoot: support,
            resources: resources
        )
        #expect(unifiedNorm.descriptor.revision == "rev-0223")
        #expect(unifiedNorm.descriptor.usesUnifiedRemoteHost)
        #expect(unifiedNorm.handoffSourceDescriptor == nil)

        // 3. Cached per-target snapshot-revision also upgrades compatible descriptors even if field was absent.
        let unifiedByCache = SessionRuntimeDescriptor(connection: connection, revision: "rev-0222", policy: .init())
        let cacheNorm = SessionRuntimeConnections.restoreNormalization(
            unifiedByCache,
            applicationSupportRoot: support,
            resources: resources
        )
        #expect(cacheNorm.descriptor.revision == "rev-0223")
        #expect(cacheNorm.descriptor.usesUnifiedRemoteHost)
        #expect(cacheNorm.handoffSourceDescriptor == nil)

        // 4. Unified remote descriptor with incompatible snapshot-revision triggers graceful handoff.
        let incompatUnifiedDir = support.appendingPathComponent("session-runtime/versions/rev-0220", isDirectory: true)
        try FileManager.default.createDirectory(
            at: incompatUnifiedDir.appendingPathComponent("linux-x86_64", isDirectory: true),
            withIntermediateDirectories: true
        )
        try Data("rev-0220\n".utf8).write(to: incompatUnifiedDir.appendingPathComponent("revision"))
        try Data("59c5cc7b4d1fe408faf5\n".utf8).write(to: incompatUnifiedDir.appendingPathComponent("snapshot-revision"))
        try Data("59c5cc7b4d1fe408faf5\n".utf8)
            .write(to: incompatUnifiedDir.appendingPathComponent("linux-x86_64/snapshot-revision"))
        let incompatUnified = SessionRuntimeDescriptor(
            connection: connection,
            revision: "rev-0220",
            policy: .init(),
            remoteHostModel: SessionRuntimeDescriptor.unifiedRemoteHostModel
        )
        let incompatNorm = SessionRuntimeConnections.restoreNormalization(
            incompatUnified,
            applicationSupportRoot: support,
            resources: resources
        )
        #expect(incompatNorm.descriptor.revision == "rev-0223")
        #expect(incompatNorm.descriptor.usesUnifiedRemoteHost)
        #expect(incompatNorm.handoffSourceDescriptor == incompatUnified)

        // 5. Close queue routes compatible unified closes to currentRevision, but keeps legacy & incompatible pinned.
        #expect(SessionRuntimeCloseQueue.effectiveDescriptorForClose(
            unifiedExplicit,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "rev-0223")
        #expect(SessionRuntimeCloseQueue.effectiveDescriptorForClose(
            legacyDecoded,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "ad43611e")
        #expect(SessionRuntimeCloseQueue.effectiveDescriptorForClose(
            incompatUnified,
            applicationSupportRoot: support,
            resources: resources
        ).revision == "rev-0220")
    }

    @Test func openRequestSupportsRecreateIfGoneOnlyWhenRequested() throws {
        let local = SessionRuntimeDescriptor(
            connection: nil,
            revision: "current",
            policy: .init(),
            localWorkingDirectory: "/tmp/fallback"
        )
        let id = UUID()

        let defaultAttach = try local.openRequest(pane: id, attachExisting: true)
        let defaultJSON = try #require(
            try JSONSerialization.jsonObject(with: Data(defaultAttach.utf8)) as? [String: Any]
        )
        #expect(defaultJSON["create"] as? Bool == false)
        #expect(defaultJSON["recreate_if_gone"] == nil)
        #expect(defaultJSON["cwd"] == nil)

        let recreateAttach = try local.openRequest(
            pane: id,
            attachExisting: true,
            recreateIfGone: true,
            fallbackWorkingDirectory: "/tmp/saved-pane-cwd"
        )
        let recreateJSON = try #require(
            try JSONSerialization.jsonObject(with: Data(recreateAttach.utf8)) as? [String: Any]
        )
        #expect(recreateJSON["create"] as? Bool == false)
        #expect(recreateJSON["recreate_if_gone"] as? Bool == true)
        #expect(recreateJSON["cwd"] as? String == "/tmp/saved-pane-cwd")

        var restoreConfig = Ghostty.SurfaceConfiguration()
        try local.configureSavedRestore(&restoreConfig, createRuntime: false, recreateIfGone: true)
        #expect(restoreConfig.environmentVariables[SessionRuntimeDescriptor.recreateIfGoneEnvironmentKey] == "1")
        #expect(restoreConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey] == "/tmp/fallback")

        try local.configureSavedRestore(&restoreConfig, createRuntime: true)
        #expect(restoreConfig.environmentVariables[SessionRuntimeDescriptor.recreateIfGoneEnvironmentKey] == nil)
        #expect(restoreConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey] == nil)

        let noCwdLocal = SessionRuntimeDescriptor(connection: nil, revision: "current", policy: .init())
        var homeFallbackConfig = Ghostty.SurfaceConfiguration()
        try noCwdLocal.configureSavedRestore(&homeFallbackConfig, createRuntime: false, recreateIfGone: true)
        #expect(noCwdLocal.launchWorkingDirectory == FileManager.default.homeDirectoryForCurrentUser.path)
        #expect(
            homeFallbackConfig.environmentVariables[SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey]
                == FileManager.default.homeDirectoryForCurrentUser.path
        )
    }

    @MainActor
    @Test func handoffNormalizesStaleLocalRevisionDescriptor() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let runtimeResources = root.appendingPathComponent("Resources/session-runtime", isDirectory: true)
        let support = root.appendingPathComponent("Support", isDirectory: true)
        let home = root.appendingPathComponent("Home", isDirectory: true)
        try FileManager.default.createDirectory(at: runtimeResources, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try Data("rev-bundled\n".utf8).write(to: runtimeResources.appendingPathComponent("revision"))
        try Data("snap-bundled\n".utf8).write(to: runtimeResources.appendingPathComponent("snapshot-revision"))
        let helper = runtimeResources.appendingPathComponent("omgd")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: helper)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        let staleLocal = SessionRuntimeDescriptor(
            connection: nil,
            revision: "rev-stale-removed",
            policy: .init(),
            localWorkingDirectory: "/tmp"
        )
        var config = Ghostty.SurfaceConfiguration()
        try staleLocal.configure(&config)
        let handoff = SessionRuntimeHandoff(
            resources: runtimeResources,
            applicationSupportRoot: support,
            homeDirectory: home
        )
        handoff.configure(&config, pane: UUID())
        let configuredHelper = try #require(config.environmentVariables["OMG_SSH_HANDOFF_HELPER"])
        #expect(!configuredHelper.isEmpty)
        #expect(FileManager.default.isExecutableFile(atPath: configuredHelper))
        let configuredToken = try #require(config.environmentVariables["OMG_SSH_HANDOFF_TOKEN"])
        #expect(configuredToken.count == 64)
    }

    @Test func localRuntimeBridgeCapabilityIsStablePrivateAndRejectsSymlinks() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let home = root.appendingPathComponent("home", isDirectory: true)
        let support = root.appendingPathComponent("support", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }

        let descriptor = SessionRuntimeDescriptor(connection: nil, revision: "bridge-test", policy: .init())
        let pane = UUID()
        let first = try SessionRuntimeBridgeStorage.directory(
            for: descriptor,
            pane: pane,
            purpose: "handoff",
            applicationSupportRoot: support,
            homeDirectory: home
        )
        let second = try SessionRuntimeBridgeStorage.directory(
            for: descriptor,
            pane: pane,
            purpose: "handoff",
            applicationSupportRoot: support,
            homeDirectory: home
        )
        #expect(first == second)
        let token = try SessionRuntimeBridgeStorage.capabilityToken(in: first)
        #expect(token == (try SessionRuntimeBridgeStorage.capabilityToken(in: second)))
        let attributes = try FileManager.default.attributesOfItem(atPath: first.appendingPathComponent("capability").path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)

        let capability = first.appendingPathComponent("capability")
        try FileManager.default.removeItem(at: capability)
        let target = root.appendingPathComponent("outside")
        try Data(token.utf8).write(to: target)
        try FileManager.default.createSymbolicLink(at: capability, withDestinationURL: target)
        #expect(throws: (any Error).self) {
            try SessionRuntimeBridgeStorage.capabilityToken(in: first)
        }
    }

    @Test func privateRuntimeDirectoryValidationChecksOwnerModeAndSymlink() throws {
        let directoryMode = S_IFDIR | mode_t(0o700)
        #expect(SessionRuntimeBridgeStorage.hasPrivateDirectoryMetadata(
            owner: getuid(),
            mode: directoryMode
        ))
        #expect(!SessionRuntimeBridgeStorage.hasPrivateDirectoryMetadata(
            owner: getuid() &+ 1,
            mode: directoryMode
        ))
        #expect(!SessionRuntimeBridgeStorage.hasPrivateDirectoryMetadata(
            owner: getuid(),
            mode: S_IFDIR | mode_t(0o755)
        ))
        #expect(!SessionRuntimeBridgeStorage.hasPrivateDirectoryMetadata(
            owner: getuid(),
            mode: S_IFLNK | mode_t(0o700)
        ))

    }

    @MainActor
    @Test func relayPreparationRejectsUnsafeRootBeforeWritingRuntimeFiles() throws {
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(
            at: parent,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: parent) }
        let target = parent.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(
            at: target,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        let unsafeRoot = parent.appendingPathComponent("runtime", isDirectory: true)
        try FileManager.default.createSymbolicLink(at: unsafeRoot, withDestinationURL: target)

        let descriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: "unsafe-root-\(UUID().uuidString)",
            policy: .init()
        )
        #expect(throws: (any Error).self) {
            try SessionRuntimeConnections.shared.prepare(descriptor, runtimeRoot: unsafeRoot)
        }
        #expect(try FileManager.default.contentsOfDirectory(atPath: target.path).isEmpty)

        let sharedRoot = parent.appendingPathComponent("shared", isDirectory: true)
        try FileManager.default.createDirectory(
            at: sharedRoot,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o755]
        )
        let sharedDescriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: "unsafe-mode-\(UUID().uuidString)",
            policy: .init()
        )
        #expect(throws: (any Error).self) {
            try SessionRuntimeConnections.shared.prepare(sharedDescriptor, runtimeRoot: sharedRoot)
        }
        #expect(try FileManager.default.contentsOfDirectory(atPath: sharedRoot.path).isEmpty)
    }

    @Test func runtimeStatusFramesDecodeRetryStateAndBoundUntrustedDetails() throws {
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"reconnecting","attempt":3,"retry_in_ms":1200,"message":"network offline"}"#
        ) == .reconnecting(attempt: 3, retryInMilliseconds: 1_200))
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"attention","attempt":5,"message":"credential expired"}"#
        ) == .attention(attempt: 5, message: "credential expired"))
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"session_gone","session_gone":true,"attempt":1,"message":"unknown session; cannot resume"}"#
        ) == .sessionGone(message: "unknown session; cannot resume"))
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"attention","session_gone":true,"attempt":2,"message":"session ended: Some(Lost)"}"#
        ) == .sessionGone(message: "session ended: Some(Lost)"))
        #expect(SessionRuntimeConnectionState.sessionGone(message: nil).isSessionGone)
        #expect(SessionRuntimeConnectionState.sessionGone(message: nil).canRetry)
        #expect(!TerminalController.shouldRespawnRelay(for: .sessionGone(message: "gone")))
        #expect(SessionRuntimeConnectionState.decode(#"{"state":"ready","attempt":0}"#) == .ready)
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"exited","attempt":0,"exit_code":17}"#
        ) == .exited(exitCode: 17))
        #expect(SessionRuntimeConnectionState.decode(#"{"state":"exited","attempt":0}"#) == nil)
        #expect(SessionRuntimeConnectionState.decode(#"{"state":"other","attempt":0}"#) == nil)
        #expect(SessionRuntimeConnectionState.decode(String(repeating: "x", count: 9_000)) == nil)
        #expect(SessionRuntimeConnectionState.failed(message: nil).canRetry)
        #expect(SessionRuntimeConnectionState.decode(
            #"{"state":"failed","retryable":false,"message":"incompatible"}"#
        ) == .failed(message: "incompatible", retryable: false))
        #expect(!SessionRuntimeConnectionState.failed(message: "incompatible", retryable: false).canRetry)
        #expect(!SessionRuntimeConnectionState.ready.canRetry)
        #expect(!SessionRuntimeConnectionState.exited(exitCode: 17).canRetry)
        #expect(SessionRuntimeConnectionState.reconnecting(attempt: 2, retryInMilliseconds: 1_000).canRetry)
        #expect(!SessionRuntimeConnectionState.reconnecting(attempt: 2, retryInMilliseconds: nil).canRetry)
    }

    @Test func startupModesAttachOnlySavedSessionArchives() {
        #expect(SessionRuntimeRestorationPolicy.attachesSavedRuntime(for: .restoreSessions))
        #expect(!SessionRuntimeRestorationPolicy.attachesSavedRuntime(for: .restoreTabs))
        #expect(!SessionRuntimeRestorationPolicy.attachesSavedRuntime(for: .newTerminal))
        #expect(SessionRuntimeRestorationPolicy.createsFreshPaneIDsFromSavedState(for: .restoreTabs))
        #expect(!SessionRuntimeRestorationPolicy.createsFreshPaneIDsFromSavedState(for: .newTerminal))
        #expect(!SessionRuntimeRestorationPolicy.createsFreshPaneIDsFromSavedState(for: .restoreSessions))
    }

    @MainActor
    @Test func terminationCopyMatchesOrdinaryPersistentAndMixedTargets() {
        let english = SettingsStrings(language: .english)
        let chinese = SettingsStrings(language: .simplifiedChinese)
        let ordinary = SessionRuntimeCloseCopy(hasPersistentRuntime: false, hasOrdinaryProcess: true)
        let persistent = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: false)
        let mixed = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: true)

        #expect(ordinary.windowMessage(allWindows: false, strings: english)
                == "All terminal sessions in this window will be terminated.")
        #expect(ordinary.quitMessage(multipleWindows: false, strings: english)
                == "The terminal still has a running process. If you quit, the process will be killed.")
        #expect(ordinary.quitButtonTitle(multipleWindows: true, strings: english) == "Terminate Processes")

        #expect(persistent.windowMessage(allWindows: false, strings: english)
                == "Persistent sessions in this window will continue running in the background.")
        #expect(persistent.quitButtonTitle(multipleWindows: false, strings: english) == "Quit")

        #expect(mixed.windowMessage(allWindows: true, strings: english)
                == "Ordinary terminal processes will be terminated; persistent sessions will continue in the background.")
        #expect(mixed.quitMessage(multipleWindows: true, strings: english)
                == "If you quit without reviewing windows, ordinary terminal processes will be terminated; persistent sessions will continue in the background.")
        #expect(mixed.quitButtonTitle(multipleWindows: true, strings: english) == "Quit")
        #expect(mixed.windowMessage(allWindows: false, strings: chinese)
                == "此窗口中的普通终端进程将被终止；持久会话会在后台继续运行。")
        #expect(mixed.quitButtonTitle(multipleWindows: false, strings: chinese) == "退出")
    }

    @MainActor
    @Test func closeTabAndSplitCopyReflectsRetentionWindowAndSurfaceKind() {
        let english = SettingsStrings(language: .english)
        let chinese = SettingsStrings(language: .simplifiedChinese)
        let ordinary = SessionRuntimeCloseCopy(hasPersistentRuntime: false, hasOrdinaryProcess: true)
        let persistent = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: false)
        let remoteSSH = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: false, hasRemoteSSH: true)
        let mixed = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: true)
        let mixedSSH = SessionRuntimeCloseCopy(hasPersistentRuntime: true, hasOrdinaryProcess: true, hasRemoteSSH: true)

        #expect(ordinary.tabMessage(retentionMinutes: 3, strings: english)
                == "The terminal still has a running process. If you close the tab, the process will be killed.")
        #expect(ordinary.tabMessage(retentionMinutes: 3, strings: chinese)
                == "终端仍有运行中的进程。关闭此标签页后，该进程将被立即终止。")
        #expect(ordinary.splitMessage(retentionMinutes: 3, strings: english)
                == "The terminal still has a running process. If you close the terminal, the process will be killed.")
        #expect(ordinary.splitMessage(retentionMinutes: 3, strings: chinese)
                == "终端仍有运行中的进程。关闭此终端后，该进程将被立即终止。")

        #expect(persistent.tabMessage(retentionMinutes: 3, strings: english)
                == "This session will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for 3 minutes before ending.")
        #expect(persistent.tabMessage(retentionMinutes: 1, strings: english)
                == "This session will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for 1 minute before ending.")
        #expect(persistent.tabMessage(retentionMinutes: 1.5, strings: english)
                == "This session will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for 1.5 minutes before ending.")
        #expect(persistent.splitMessage(retentionMinutes: 3, strings: chinese)
                == "此会话在关闭后 3 分钟内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。")

        #expect(remoteSSH.tabMessage(retentionMinutes: 5, strings: english).contains("remote SSH sessions"))
        #expect(remoteSSH.tabMessage(retentionMinutes: 5, strings: english).contains("5 minutes"))
        #expect(remoteSSH.splitMessage(retentionMinutes: 5, strings: chinese).contains("远程 SSH 会话"))
        #expect(remoteSSH.splitMessage(retentionMinutes: 5, strings: chinese).contains("5 分钟"))

        #expect(mixed.tabMessage(retentionMinutes: 3, strings: english).contains("Ordinary terminal processes will be terminated."))
        #expect(mixed.splitMessage(retentionMinutes: 3, strings: chinese).contains("普通终端进程将被终止"))
        #expect(mixedSSH.tabMessage(retentionMinutes: 3, strings: english).contains("remote SSH sessions"))
        #expect(mixedSSH.tabMessage(retentionMinutes: 3, strings: english).contains("Ordinary terminal processes will be terminated."))

        #expect(persistent.tabMessage(retentionMinutes: 0, strings: english)
                == "The terminal still has a running process. If you close the tab, the process will be killed.")
        #expect(persistent.splitMessage(retentionMinutes: 0, strings: chinese)
                == "终端仍有运行中的进程。关闭此终端后，该进程将被立即终止。")
        #expect(remoteSSH.tabMessage(retentionMinutes: 0, strings: english).contains("immediately end its sessions (including remote SSH sessions)"))
        #expect(remoteSSH.splitMessage(retentionMinutes: 0, strings: chinese).contains("立即结束"))
    }

    @MainActor
    @Test func runtimeSettingsStringsFollowLanguageAndSearch() {
        let en = SettingsStrings(language: .english)
        let zh = SettingsStrings(language: .simplifiedChinese)
        #expect(en.runtimeTitle == "Persistent terminal sessions")
        #expect(zh.runtimeTitle == "持久终端会话")
        #expect(en.runtimeTitle != zh.runtimeTitle)
        #expect(en.runtimeLocalOpen == "New Local Session")
        #expect(zh.runtimeLocalOpen == "新建本地会话")
        #expect(en.runtimeLocalRuntimeEnabled == "Use durable runtime for new local terminals")
        #expect(zh.runtimeLocalRuntimeEnabled == "新建本地终端使用后台会话运行时")
        #expect(en.runtimeLibrary == "Browse Sessions…")
        #expect(en.runtimeCloseOnDone.contains("[Beta]"))
        #expect(zh.runtimeCloseOnDone.contains("【Beta】"))
        #expect(SettingsStrings(language: .system, preferredLanguages: ["zh-CN"]).runtimeTitle == zh.runtimeTitle)
        #expect(zh.runtimeDoneGraceCaption.contains("最长保留期限"))
        let entries = SettingsSearchCatalog.entries(strings: zh)
        #expect(entries.contains { $0.settingIDs.contains("sessions.runtimeDetachedHours") && $0.title == zh.runtimeTitle })
        #expect(entries.contains { $0.settingIDs.contains("sessions.localRuntimeEnabled") && $0.title == zh.runtimeTitle })
    }

    @Test func hostIdentityIncludesExactRoutingAndRuntimeRevision() throws {
        let a = try GitSSHConnection(destination: "devbox", options: ["-p", "2222", "-J", "jump"])
        let b = try GitSSHConnection(destination: "devbox", options: ["-p", "2223", "-J", "jump"])
        let first = SessionRuntimeDescriptor(connection: a, revision: "abc", policy: .init())
        let second = SessionRuntimeDescriptor(connection: b, revision: "abc", policy: .init())
        #expect(first.identity != second.identity)
        #expect(first.identity != SessionRuntimeDescriptor(connection: a, revision: "def", policy: .init()).identity)
        let localFirst = SessionRuntimeDescriptor(connection: nil, revision: "abc", policy: .init())
        let localSecond = SessionRuntimeDescriptor(connection: nil, revision: "def", policy: .init())
        #expect(localFirst.identity == localSecond.identity)
        let decoded = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: JSONEncoder().encode(first))
        #expect(decoded == first)
    }

    @Test func splitDirectoryIsOnlyUsedForCreationAndDoesNotChangeConnectionIdentity() throws {
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "devbox"),
            revision: "current", policy: .init())
        var split = descriptor
        split.initialWorkingDirectory = "/srv/dir with spaces/中文;$(not-a-command)"
        #expect(split.identity == descriptor.identity)
        let id = UUID()
        let fresh = try #require(try JSONSerialization.jsonObject(with:
            Data(split.openRequest(pane: id, attachExisting: false).utf8)) as? [String: Any])
        let restored = try #require(try JSONSerialization.jsonObject(with:
            Data(split.openRequest(pane: id, attachExisting: true).utf8)) as? [String: Any])
        #expect(fresh["cwd"] as? String == split.initialWorkingDirectory)
        #expect(restored["cwd"] == nil)
        #expect(restored["create"] as? Bool == false)
        // The optional field must not invalidate pre-upgrade restore archives.
        let oldData = try JSONEncoder().encode(descriptor)
        #expect(try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: oldData).initialWorkingDirectory == nil)
        for invalid in ["relative/path", "", "/bad\0path", "/" + String(repeating: "界", count: 1500)] {
            #expect(SessionRuntimeDescriptor.validWorkingDirectory(invalid) == nil)
        }
    }

    @Test func restoredPaneCannotSilentlyCreateANewRemoteProcess() throws {
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "devbox"), revision: "abc", policy: .init())
        let id = UUID()
        let fresh = try #require(try JSONSerialization.jsonObject(with: Data(descriptor.openRequest(pane: id, attachExisting: false).utf8)) as? [String: Any])
        let restored = try #require(try JSONSerialization.jsonObject(with: Data(descriptor.openRequest(pane: id, attachExisting: true).utf8)) as? [String: Any])
        #expect(fresh["id"] as? String == id.uuidString.lowercased())
        #expect(fresh["create"] as? Bool == true)
        #expect(restored["create"] as? Bool == false)
        #expect((restored["policy"] as? [String: Any])?["detached_ttl_seconds"] as? Int == 259200)
        #expect((restored["policy"] as? [String: Any])?["close_on_agent_done"] as? Bool == false)
    }

    @MainActor
    @Test func lifetimeSettingsPersistAndRemainBounded() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let url = directory.appendingPathComponent("settings.json")
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: url)
        #expect(settings.runtimePolicy.detachedTTLSeconds == 259200)
        #expect(!settings.runtimePolicy.closeOnAgentDone)
        #expect(settings.localRuntimeEnabled)
        settings.runtimeDetachedHours = 2
        settings.runtimeCloseOnAgentDone = true
        settings.runtimeDoneGraceSeconds = 15
        settings.runtimeExpiration = "2030-01-01T00:00:00Z"
        settings.localRuntimeEnabled = false
        let restored = OhMyGhosttySettings(fileURL: url)
        #expect(!restored.localRuntimeEnabled)
        #expect(restored.runtimePolicy.detachedTTLSeconds == 7200)
        #expect(restored.runtimePolicy.closeOnAgentDone)
        #expect(restored.runtimePolicy.agentDoneGraceSeconds == 15)
        #expect(restored.runtimePolicy.expiresAt == 1_893_456_000)
        settings.runtimeDetachedHours = -1
        #expect(settings.runtimePolicy.detachedTTLSeconds == 0)
    }

    @Test func runtimeSidebarUsesSSHIdentityAndRemoteDirectory() throws {
        let descriptor = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "user@devbox"),
            revision: "test", policy: .init())
        var context = PaneSessionContext(workingDirectory: "/Users/test/code", terminalTitle: "local")
        context.applyRuntimeConnection(descriptor, workingDirectory: nil)
        #expect(context.isSSHSession)
        #expect(context.presentationTitle == "user@devbox")
        context.applyRuntimeConnection(descriptor, workingDirectory: "/srv/project", state: .ready)
        #expect(context.workingDirectory == "/srv/project")
        #expect(context.remoteTabBreadcrumb?.host == "user@devbox")
        #expect(context.remoteTabBreadcrumb?.directory == "project")
    }

    @Test func existingSessionPoliciesKeepTheirExplicitValues() throws {
        let old = SessionRuntimeDescriptor(connection: try GitSSHConnection(destination: "devbox"),
            revision: "previous", policy: .init(detachedTTLSeconds: 86400, closeOnAgentDone: true))
        let restored = try JSONDecoder().decode(SessionRuntimeDescriptor.self, from: JSONEncoder().encode(old))
        #expect(restored.policy.detachedTTLSeconds == 86400)
        #expect(restored.policy.closeOnAgentDone)
        #expect(SessionRuntimePolicy().detachedTTLSeconds == 259200)
        #expect(!SessionRuntimePolicy().closeOnAgentDone)
    }

    @MainActor
    @Test func recreateRuntimeSessionPreservesSplitPaneTitleOverrideAndSendsRecreateControlFrame() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let surface = Ghostty.SurfaceView(native, baseConfig: config)
        var descriptor = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "devbox", localWorkingDirectory: "/tmp"),
            revision: "unavailable-test-revision",
            policy: .init()
        )
        descriptor.initialWorkingDirectory = "/srv/initial"
        surface.runtimeDescriptor = descriptor
        surface.pwd = "/srv/current-project"
        surface.titleOverride = "Pinned Remote Pane"
        surface.surfaceSize = ghostty_surface_size_s(
            columns: 120,
            rows: 38,
            width_px: 1_200,
            height_px: 760,
            cell_width_px: 10,
            cell_height_px: 20
        )
        surface.runtimeConnectionState = .sessionGone(message: "unknown session; cannot resume")

        let controller = TerminalController(app, withSurfaceTree: .init(view: surface))
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let sibling = try #require(controller.newSplit(at: surface, direction: .right))
        let agent = AgentResumeDescriptor(
            agent: .codex,
            conversationID: AgentConversationID("conv-reboot-89"),
            scope: .remote,
            workingDirectory: "/srv/current-project",
            sshReplay: nil
        )
        controller.adoptAgentResumeDescriptor(agent, for: surface)

        let retryer = SessionRuntimeRetryRecorder()
        controller.recreateRuntimeSession(for: surface, using: retryer)
        #expect(controller.surfaceTree.map(\.id) == [surface.id, sibling.id])
        #expect(surface.titleOverride == "Pinned Remote Pane")
        #expect(surface.runtimeConnectionState == .reconnecting(attempt: 1, retryInMilliseconds: nil))
        #expect(retryer.descriptor == descriptor)
        #expect(retryer.socketOverride == nil)
        let req = try #require(retryer.recreateRequest)
        #expect(req.version == "recreate/1")
        #expect(req.id == surface.id.uuidString.lowercased())
        #expect(req.cwd == "/srv/current-project")
        #expect(req.cols == 120)
        #expect(req.rows == 38)
        #expect(req.pixelWidth == 1_200)
        #expect(req.pixelHeight == 760)
        #expect(req.termProgram == "ghostty")
        #expect(req.colorterm == "truecolor")
        #expect(req.resume?.agent == "codex")
        #expect(req.resume?.conversationID == "conv-reboot-89")

        retryer.onFailure?("relay rejected recreate")
        #expect(surface.runtimeConnectionState == .sessionGone(message: "relay rejected recreate"))

        // Verify raw AF_UNIX b'y' recreate/1 wire framing against a local socket listener.
        let root = URL(fileURLWithPath: "/tmp/omg-recreate-sock-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try SessionRuntimeBridgeStorage.ensurePrivateDirectory(root)
        defer { try? FileManager.default.removeItem(at: root) }
        let sockURL = root.appendingPathComponent("r.sock")
        var addr = try #require(OMGControlSocket.address(path: sockURL.path))
        let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        #expect(listenFD >= 0)
        defer { Darwin.close(listenFD) }
        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        #expect(bound == 0)
        #expect(Darwin.listen(listenFD, 4) == 0)

        let payloadData = try JSONEncoder().encode(req)
        let serverTask = Task.detached { () -> Data in
            let clientFD = Darwin.accept(listenFD, nil, nil)
            defer { if clientFD >= 0 { Darwin.close(clientFD) } }
            var header = [UInt8](repeating: 0, count: 13)
            _ = header.withUnsafeMutableBytes { Darwin.recv(clientFD, $0.baseAddress, 13, MSG_WAITALL) }
            let len = Int(UInt32(bigEndian: Data(header[9..<13]).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
            var body = [UInt8](repeating: 0, count: len)
            _ = body.withUnsafeMutableBytes { Darwin.recv(clientFD, $0.baseAddress, len, MSG_WAITALL) }
            // Send a status frame 'T' followed by 'y' "accepted"
            var reply = Data()
            let tBody = Data(#"{"state":"connecting","attempt":1}"#.utf8)
            reply.append(UInt8(ascii: "T"))
            var zSeq = UInt64(1).bigEndian
            withUnsafeBytes(of: &zSeq) { reply.append(contentsOf: $0) }
            var tLen = UInt32(tBody.count).bigEndian
            withUnsafeBytes(of: &tLen) { reply.append(contentsOf: $0) }
            reply.append(tBody)

            let yBody = Data("accepted".utf8)
            reply.append(UInt8(ascii: "y"))
            withUnsafeBytes(of: &zSeq) { reply.append(contentsOf: $0) }
            var yLen = UInt32(yBody.count).bigEndian
            withUnsafeBytes(of: &yLen) { reply.append(contentsOf: $0) }
            reply.append(yBody)
            _ = reply.withUnsafeBytes { Darwin.send(clientFD, $0.baseAddress!, $0.count, 0) }
            return Data(header.prefix(1)) + Data(body)
        }
        try SessionRuntimeConnections.sendRecreateControlFrame(socket: sockURL, payload: payloadData)
        let received = await serverTask.value
        #expect(received.first == UInt8(ascii: "y"))
        let decodedWire = try JSONDecoder().decode(SessionRuntimeRecreateRequest.self, from: received.dropFirst())
        #expect(decodedWire == req)
    }

    @Test func sendAcknowledgeControlFrameHandlesForwardedNoopLegacyErrorAndMissingSocket() async throws {
        func encodeFrame(kind: UInt8, seq: UInt64, body: Data) -> Data {
            var frame = Data(capacity: 13 + body.count)
            frame.append(kind)
            var seqBE = seq.bigEndian
            withUnsafeBytes(of: &seqBE) { frame.append(contentsOf: $0) }
            var lenBE = UInt32(body.count).bigEndian
            withUnsafeBytes(of: &lenBE) { frame.append(contentsOf: $0) }
            frame.append(body)
            return frame
        }

        // 1. Missing socket returns false without throwing.
        let missingSocket = URL(fileURLWithPath: "/tmp/omg-missing-ack-\(UUID().uuidString).sock")
        #expect(SessionRuntimeConnections.sendAcknowledgeControlFrame(socket: missingSocket, pane: UUID()) == false)

        // 2. Live Unix socket server verifying wire format, `'T'` skip, `"forwarded"`, `"noop"`, and legacy `'E'`.
        let sockURL = URL(fileURLWithPath: "/tmp/omg-ack-\(UUID().uuidString.prefix(8)).sock")
        defer { try? FileManager.default.removeItem(at: sockURL) }
        let listenFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        #expect(listenFD >= 0)
        defer { Darwin.close(listenFD) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { dest in
            _ = sockURL.path.utf8.withContiguousStorageIfAvailable { src in
                dest.copyBytes(from: src)
            }
        }
        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        #expect(bound == 0)
        #expect(Darwin.listen(listenFD, 8) == 0)

        let pane = UUID()
        let replies: [Data] = [
            encodeFrame(kind: UInt8(ascii: "T"), seq: 1, body: Data(#"{"state":"ready"}"#.utf8))
                + encodeFrame(kind: UInt8(ascii: "C"), seq: 1, body: Data("forwarded".utf8)),
            encodeFrame(kind: UInt8(ascii: "T"), seq: 1, body: Data(#"{"state":"ready"}"#.utf8))
                + encodeFrame(kind: UInt8(ascii: "C"), seq: 1, body: Data("noop".utf8)),
            encodeFrame(kind: UInt8(ascii: "T"), seq: 1, body: Data(#"{"state":"ready"}"#.utf8))
                + encodeFrame(kind: UInt8(ascii: "E"), seq: 0, body: Data("invalid open request".utf8)),
            (0..<9).reduce(into: Data()) { partial, idx in
                partial.append(encodeFrame(kind: UInt8(ascii: "T"), seq: UInt64(idx), body: Data(#"{"state":"connecting"}"#.utf8)))
            },
        ]

        let serverTask = Task.detached { () -> [(UInt8, UInt64, String)] in
            var receivedFrames: [(UInt8, UInt64, String)] = []
            for reply in replies {
                let clientFD = Darwin.accept(listenFD, nil, nil)
                guard clientFD >= 0 else { break }
                defer { Darwin.close(clientFD) }
                var header = [UInt8](repeating: 0, count: 13)
                _ = header.withUnsafeMutableBytes { Darwin.recv(clientFD, $0.baseAddress, 13, MSG_WAITALL) }
                let kind = header[0]
                let seq = Data(header[1..<9]).withUnsafeBytes { UInt64(bigEndian: $0.loadUnaligned(as: UInt64.self)) }
                let len = Int(UInt32(bigEndian: Data(header[9..<13]).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
                var body = [UInt8](repeating: 0, count: len)
                _ = body.withUnsafeMutableBytes { Darwin.recv(clientFD, $0.baseAddress, len, MSG_WAITALL) }
                receivedFrames.append((kind, seq, String(bytes: body, encoding: .utf8) ?? ""))
                _ = reply.withUnsafeBytes { Darwin.send(clientFD, $0.baseAddress!, $0.count, 0) }
            }
            return receivedFrames
        }

        let results = await Task.detached { () -> [Bool] in
            [
                SessionRuntimeConnections.sendAcknowledgeControlFrame(socket: sockURL, pane: pane),
                SessionRuntimeConnections.sendAcknowledgeControlFrame(socket: sockURL, pane: pane),
                SessionRuntimeConnections.sendAcknowledgeControlFrame(socket: sockURL, pane: pane),
                SessionRuntimeConnections.sendAcknowledgeControlFrame(socket: sockURL, pane: pane),
            ]
        }.value

        let receivedFrames = await serverTask.value
        #expect(results == [true, false, false, false])
        #expect(receivedFrames.count == 4)
        for frame in receivedFrames {
            #expect(frame.0 == UInt8(ascii: "C"))
            #expect(frame.1 == 0)
            #expect(frame.2 == pane.uuidString.lowercased())
        }
    }
}
