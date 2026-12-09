import Foundation
import Testing
@testable import Ghostty

// MARK: - Test Helpers

private final class TestV2Client: @unchecked Sendable {
    let fd: Int32
    private var readBuffer = Data()

    init?(socketPath: String) {
        guard let fd = OMGControlSocket.connect(path: socketPath) else { return nil }
        self.fd = fd
    }

    deinit {
        close()
    }

    private var closed = false

    func close() {
        guard !closed else { return }
        closed = true
        Darwin.close(fd)
    }

    @discardableResult
    func sendRaw(_ data: Data) -> Bool {
        OMGControlSocket.writeAll(fd, data)
    }

    @discardableResult
    func sendRequest(id: OMGControlID, method: String, params: [String: OMGControlJSON]? = nil) throws -> Bool {
        let req = OMGControlRequest(id: id, method: method, params: params.map(OMGControlJSON.object))
        return sendRaw(try req.frame() + Data([0x0A]))
    }

    @discardableResult
    func sendNotification(method: String, params: [String: OMGControlJSON] = [:]) throws -> Bool {
        let notif = OMGControlNotification(method: method, params: .object(params))
        return sendRaw(try notif.frame() + Data([0x0A]))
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
private final class MockV2HostBackend: OMGControlHostBackend {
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
            cols: 120,
            rows: 40
        ),
    ]

    func listWorkspaces() -> [OMGControlWorkspaceInfo] { workspaces }
    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo {
        guard let ws = workspaces.first(where: { $0.id == identifier || $0.name == identifier }) else {
            throw OMGControlError.notFound("Workspace not found")
        }
        return ws
    }
    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo {
        let ws = OMGControlWorkspaceInfo(id: UUID().uuidString, name: name ?? "New", isActive: switchToNew, windowCount: 0, tabCount: 0)
        workspaces.append(ws)
        return ws
    }
    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] {
        windows.filter { workspace == nil || $0.workspaceID == workspace || $0.workspaceName == workspace }
    }
    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        (windows[0], tabs[0], panes[0])
    }
    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo { windows[0] }
    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String { windows[0].id }
    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] {
        tabs.filter { tab in
            if let window, tab.windowID != window { return false }
            if let workspace, tab.workspaceID != workspace && tab.workspaceName != workspace { return false }
            return true
        }
    }
    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        (tabs[0], panes[0])
    }
    func focusTab(id: String) throws -> OMGControlTabInfo {
        guard let tab = tabs.first(where: { $0.id == id }) else { throw OMGControlError.notFound("Tab not found") }
        return tab
    }
    func closeTab(_ params: OMGControlTabTargetParams) throws -> String {
        guard let tab = tabs.first(where: { params.tab == nil || $0.id == params.tab }) else {
            throw OMGControlError.notFound("Tab not found")
        }
        return tab.id
    }
    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] {
        panes.filter { pane in
            if let tab, pane.tabID != tab { return false }
            if let window, pane.windowID != window { return false }
            if let workspace, pane.workspaceID != workspace && pane.workspaceName != workspace { return false }
            return true
        }
    }
    func splitPane(_ params: OMGControlPaneSplitParams, waitAfterCommand: Bool) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?) {
        guard let pane = paneInfo(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        return (pane, pane.tabID, pane.windowID)
    }
    func focusPane(id: String) throws -> OMGControlPaneInfo {
        guard let pane = panes.first(where: { $0.id == id }) else { throw OMGControlError.notFound("Pane not found") }
        return pane
    }
    func closePane(_ params: OMGControlPaneTargetParams) throws -> String {
        guard let idx = panes.firstIndex(where: { params.pane == nil || $0.id == params.pane }) else {
            throw OMGControlError.notFound("Pane not found")
        }
        return panes.remove(at: idx).id
    }
    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) {
        guard let pane = paneInfo(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        return (pane.id, true)
    }
    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        guard let pane = paneInfo(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        return (pane.id, params.text?.utf8.count ?? 0)
    }
    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        guard let pane = paneInfo(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        return OMGControlPaneReadResult(paneID: pane.id, scope: "viewport", text: "ok", truncated: false, cols: 80, rows: 24)
    }
    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? {
        if let id { return panes.first(where: { $0.id == id }) }
        if let callerPane { return panes.first(where: { $0.id == callerPane }) }
        if let callerTab { return panes.first(where: { $0.tabID == callerTab }) }
        return panes.first
    }
    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? {
        panes.contains(where: { $0.id == paneID.uuidString }) ? ("ok", false) : nil
    }
    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool { true }
    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        ("0.27.0", "1.3.0-omg", ".debug")
    }
}

// MARK: - Bidirectional Framing & Send Queue Unit Tests

struct OMGControlV2FramingAndQueueTests {
    @Test func bidirectionalFrameDecodingDistinguishesRequestsNotificationsAndResponses() throws {
        // Request (method + id)
        let reqData = Data(#"{"jsonrpc":"2.0","id":1,"method":"client.hello","params":{"protocol":{"min":2,"max":2}}}"#.utf8)
        let decodedReq = try OMGControlFrame.decode(reqData).get()
        if case .request(let req) = decodedReq {
            #expect(req.id == .number(1))
            #expect(req.method == "client.hello")
        } else {
            Issue.record("Expected request frame")
        }

        // Notification (method without id)
        let notifData = Data(#"{"jsonrpc":"2.0","method":"$/cancel","params":{"id":7}}"#.utf8)
        let decodedNotif = try OMGControlFrame.decode(notifData).get()
        if case .notification(let notif) = decodedNotif {
            #expect(notif.method == "$/cancel")
            #expect(notif.params["id"] == .int(7))
        } else {
            Issue.record("Expected notification frame")
        }

        // Response (result + id)
        let respData = Data(#"{"jsonrpc":"2.0","id":"srv-1","result":{"ok":true}}"#.utf8)
        let decodedResp = try OMGControlFrame.decode(respData).get()
        if case .response(let resp) = decodedResp {
            #expect(resp.id == .string("srv-1"))
            #expect(resp.result?["ok"] == .bool(true))
            #expect(resp.error == nil)
        } else {
            Issue.record("Expected response frame")
        }

        // Error response (error + id)
        let errRespData = Data(#"{"jsonrpc":"2.0","id":2,"error":{"code":-32012,"message":"cancelled"}}"#.utf8)
        let decodedErrResp = try OMGControlFrame.decode(errRespData).get()
        if case .response(let resp) = decodedErrResp {
            #expect(resp.id == .number(2))
            #expect(resp.error?.code == -32_012)
        } else {
            Issue.record("Expected error response frame")
        }

        // Malformed / invalid frames
        func failureCode(_ raw: String) -> Int? {
            if case .failure(let resp) = OMGControlFrame.decode(Data(raw.utf8)) { return resp.error?.code }
            return nil
        }
        #expect(failureCode("{broken") == -32_700)
        #expect(failureCode(#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#) == -32_600)
        if case .failure(let resp) = OMGControlFrame.decodeRequest(
            Data(#"{"jsonrpc":"2.0","id":1,"method":"does.not.exist"}"#.utf8)
        ) {
            #expect(resp.error?.code == -32_601)
        } else {
            Issue.record("Expected methodNotFound for unknown host method in decodeRequest")
        }
        #expect(failureCode(#"{"jsonrpc":"2.0","id":1,"method":"ping","params":[1,2]}"#) == -32_602)
        #expect(failureCode(#"{"jsonrpc":"2.0","result":{"ok":true}}"#) == -32_600)
        #expect(failureCode(#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"x"}}"#) == -32_600)
        #expect(failureCode(#"{"jsonrpc":"2.0","id":1}"#) == -32_600)
    }

    @Test func sendQueuePrioritizesResponsesAndEnforcesHardLimit() {
        var queue = OMGControlSendQueue(limits: .init(maxEventFrames: 4, maxEventBytes: 1_024, maxPriorityBytes: 20))
        let ev1 = Data("event1\n".utf8)
        let resp1 = Data("resp1\n".utf8)
        #expect(queue.enqueueEvent(ev1, subscription: "s1", seq: 1, coalesceKey: nil) == .enqueued)
        #expect(queue.enqueuePriority(resp1) == true)
        // Priority dequeues before events.
        #expect(queue.dequeueNext() == resp1)
        #expect(queue.dequeueNext() == ev1)
        #expect(queue.dequeueNext() == nil)

        // Exceeding hard priority byte limit returns false.
        let bigPriority = Data(repeating: 0x41, count: 25)
        #expect(queue.enqueuePriority(bigPriority) == false)
    }

    @Test func sendQueueCoalescesLatestValueForCoalesceableTopics() {
        var queue = OMGControlSendQueue(limits: .init(maxEventFrames: 2, maxEventBytes: 4_096, maxPriorityBytes: 4_096))
        let key = OMGControlSendQueue.CoalesceKey(subscription: "s1", topic: "pane.title_changed", objectID: "P1")
        let otherKey = OMGControlSendQueue.CoalesceKey(subscription: "s1", topic: "pane.cwd_changed", objectID: "P1")

        #expect(queue.enqueueEvent(Data("t1\n".utf8), subscription: "s1", seq: 1, coalesceKey: key) == .enqueued)
        #expect(queue.enqueueEvent(Data("t2\n".utf8), subscription: "s1", seq: 2, coalesceKey: key) == .coalesced)
        #expect(queue.enqueueEvent(Data("t3\n".utf8), subscription: "s1", seq: 3, coalesceKey: key) == .coalesced)
        #expect(queue.enqueueEvent(Data("c1\n".utf8), subscription: "s1", seq: 4, coalesceKey: otherKey) == .enqueued)
        #expect(queue.enqueueEvent(Data("c2\n".utf8), subscription: "s1", seq: 5, coalesceKey: otherKey) == .coalesced)

        #expect(queue.eventCount == 2)
        #expect(!queue.hasPendingOverflow)
        #expect(queue.dequeueNext() == Data("t3\n".utf8))
        #expect(queue.dequeueNext() == Data("c2\n".utf8))
        #expect(queue.dequeueNext() == nil)
    }

    @Test func sendQueueEmitsEventsOverflowInOrderAfterNonCoalesceableDrops() throws {
        var queue = OMGControlSendQueue(limits: .init(maxEventFrames: 2, maxEventBytes: 4_096, maxPriorityBytes: 4_096))
        #expect(queue.enqueueEvent(Data("e1\n".utf8), subscription: "s1", seq: 1, coalesceKey: nil) == .enqueued)
        #expect(queue.enqueueEvent(Data("e2\n".utf8), subscription: "s1", seq: 2, coalesceKey: nil) == .enqueued)
        // Queue full -> next 3 events dropped.
        #expect(queue.enqueueEvent(Data("e3\n".utf8), subscription: "s1", seq: 3, coalesceKey: nil) == .overflowDropped)
        #expect(queue.enqueueEvent(Data("e4\n".utf8), subscription: "s1", seq: 4, coalesceKey: nil) == .overflowDropped)
        #expect(queue.enqueueEvent(Data("e5\n".utf8), subscription: "s1", seq: 5, coalesceKey: nil) == .overflowDropped)
        #expect(queue.hasPendingOverflow)

        // Drain buffered frames first, then overflow summary arrives.
        #expect(queue.dequeueNext() == Data("e1\n".utf8))
        #expect(queue.dequeueNext() == Data("e2\n".utf8))
        let dequeuedOverflow = queue.dequeueNext()
        let overflowLine = try #require(dequeuedOverflow)
        let overflowNotif = try JSONDecoder().decode(OMGControlNotification.self, from: overflowLine.dropLast())
        #expect(overflowNotif.method == "events.overflow")
        #expect(overflowNotif.params["subscription"] == .string("s1"))
        #expect(overflowNotif.params["dropped"] == .int(3))
        #expect(overflowNotif.params["last_seq"] == .int(5))
        #expect(queue.dequeueNext() == nil)
    }

    @Test func topicCatalogCoversAllSection55FamiliesAndCoalescingFlags() {
        let allTopics = Set(OMGControlEventTopic.allCases.map(\.rawValue))
        let required = [
            "pane.opened", "pane.closed", "pane.focused", "pane.title_changed", "pane.cwd_changed",
            "pane.bell", "pane.command_finished", "pane.child_exited", "pane.progress_changed",
            "pane.process_changed", "pane.input_blocked_changed",
            "agent.activity_changed",
            "tab.created", "tab.closed", "tab.selected", "tab.title_changed", "tab.moved", "tab.activity_changed",
            "workspace.created", "workspace.renamed", "workspace.deleted", "workspace.switched",
            "window.created", "window.closed", "window.focused",
            "layer.opened", "layer.closed", "layer.focused", "layer.bounds_changed",
            "block.created", "block.closed", "block.moved",
            "config.reloaded", "config.failed",
            "keymap.changed", "keymap.mode_changed",
        ]
        for topic in required {
            #expect(allTopics.contains(topic))
        }
        #expect(OMGControlEventTopic.paneTitleChanged.isCoalesceable)
        #expect(OMGControlEventTopic.paneCwdChanged.isCoalesceable)
        #expect(OMGControlEventTopic.layerBoundsChanged.isCoalesceable)
        #expect(OMGControlEventTopic.paneProgressChanged.isCoalesceable)
        #expect(!OMGControlEventTopic.paneCommandFinished.isCoalesceable)
        #expect(!OMGControlEventTopic.paneBell.isCoalesceable)
    }
}

// MARK: - Service End-to-End v2 Tests

@MainActor
struct OMGControlV2ServiceTests {
    private func socketDirectory() throws -> URL {
        let directory = URL(fileURLWithPath: "/tmp/omg-v2-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        return directory
    }

    @Test func handshakeNegotiationTokenPIDAuthCapabilitiesAndV1Compat() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path

        var observedPeerPID: pid_t = 0
        let backend = MockV2HostBackend()
        let service = OMGControlService(
            opener: { _ in .success(.url) },
            backend: backend,
            tokenVerifier: { token, pid in
                observedPeerPID = pid
                if token == "plugin-tok", pid == getpid() {
                    return OMGControlTokenAuthResult(
                        principal: .plugin(id: "com.example.ports"),
                        allowedCapabilities: [.events, .actions, .keymap]
                    )
                }
                return nil
            }
        )
        service.start(path: socket)
        defer { service.stop() }

        // 1. Un-handshaked v1 connection remains 100% compatible.
        let v1Client = try #require(TestV2Client(socketPath: socket))
        let v1Ping = try #require(await v1Client.rpc(id: .number(1), method: "ping"))
        #expect(v1Ping.error == nil)
        #expect(v1Ping.result?["protocol_version"] == .int(1))
        let v1Ready = try #require(await v1Client.rpc(id: .number(2), method: "client.ready"))
        #expect(v1Ready.error?.code == -32_011)
        v1Client.close()

        // 2. Protocol version mismatch returns -32011.
        let mismatchClient = try #require(TestV2Client(socketPath: socket))
        let mismatch = try #require(await mismatchClient.rpc(id: .number(1), method: "client.hello", params: [
            "protocol": .object(["min": .int(3), "max": .int(3)]),
            "client": .object(["kind": .string("cli"), "name": .string("omg")]),
        ]))
        #expect(mismatch.error?.code == -32_011)
        mismatchClient.close()

        // 3. Invalid token returns -32011.
        let badTokenClient = try #require(TestV2Client(socketPath: socket))
        let badToken = try #require(await badTokenClient.rpc(id: .number(1), method: "client.hello", params: [
            "protocol": .object(["min": .int(2), "max": .int(2)]),
            "client": .object(["kind": .string("lua"), "name": .string("omg-lua")]),
            "token": .string("wrong"),
        ]))
        #expect(badToken.error?.code == -32_011)
        badTokenClient.close()

        // 4. Valid plugin token verifies LOCAL_PEERPID, intersects capabilities, strips keymap, enforces -32010.
        let pluginClient = try #require(TestV2Client(socketPath: socket))
        let hello = try #require(await pluginClient.rpc(id: .number(1), method: "client.hello", params: [
            "protocol": .object(["min": .int(2), "max": .int(2)]),
            "client": .object(["kind": .string("lua"), "name": .string("omg-lua"), "version": .string("0.27.0")]),
            "token": .string("plugin-tok"),
            "capabilities": .array([.string("events"), .string("keymap"), .string("pane.read")]),
            "features": .array([.string("server_requests"), .string("cancel")]),
        ]))
        #expect(hello.error == nil)
        #expect(observedPeerPID == getpid())
        #expect(hello.result?["protocol"] == .int(2))
        #expect(hello.result?["principal"]?["kind"] == .string("plugin"))
        #expect(hello.result?["principal"]?["id"] == .string("com.example.ports"))
        // Only "events" survives: "pane.read" wasn't allowed, "keymap" is stripped for plugins.
        #expect(hello.result?["granted"] == .array([.string("events")]))

        // v2 ping reports protocol_version == 2.
        let v2Ping = try #require(await pluginClient.rpc(id: .number(2), method: "ping"))
        #expect(v2Ping.result?["protocol_version"] == .int(2))

        // Capability enforcement: pane.read / pane.send / tab.new denied with -32010.
        let deniedRead = try #require(await pluginClient.rpc(id: .number(3), method: "pane.read", params: [:]))
        #expect(deniedRead.error?.code == -32_010)
        let deniedSend = try #require(await pluginClient.rpc(id: .number(4), method: "pane.send", params: ["text": .string("hi")]))
        #expect(deniedSend.error?.code == -32_010)
        let deniedWrite = try #require(await pluginClient.rpc(id: .number(5), method: "tab.new", params: [:]))
        #expect(deniedWrite.error?.code == -32_010)
        // Read-only pane.list succeeds without extra capability.
        let listOK = try #require(await pluginClient.rpc(id: .number(6), method: "pane.list", params: [:]))
        #expect(listOK.error == nil)

        // client.ready & client.bye
        let ready = try #require(await pluginClient.rpc(id: .number(7), method: "client.ready", params: ["generation": .int(5)]))
        #expect(ready.error == nil)
        #expect(ready.result?["ok"] == .bool(true))
        #expect(ready.result?["generation"] == .int(5))

        let bye = try #require(await pluginClient.rpc(id: .number(8), method: "client.bye", params: ["reason": .string("done")]))
        #expect(bye.error == nil)
        #expect(bye.result?["ok"] == .bool(true))
        pluginClient.close()
    }

    @Test func apiListAndDescribeReturnV2Metadata() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: MockV2HostBackend())
        service.start(path: socket)
        defer { service.stop() }

        let client = try #require(TestV2Client(socketPath: socket))
        defer { client.close() }

        let list = try #require(await client.rpc(id: .number(1), method: "api.list", params: ["family": .string("events")]))
        #expect(list.error == nil)
        #expect(list.result?["protocol"] == .int(2))
        if case .array(let methods) = list.result?["methods"] {
            let names = methods.compactMap { item -> String? in
                if case .string(let name) = item["name"] { return name }
                return nil
            }
            #expect(names.contains("events.subscribe"))
            #expect(names.contains("events.unsubscribe"))
            #expect(names.contains("events.snapshot"))
        } else {
            Issue.record("Expected methods array")
        }

        let descMethod = try #require(await client.rpc(id: .number(2), method: "api.describe", params: ["name": .string("pane.wait")]))
        #expect(descMethod.error == nil)
        #expect(descMethod.result?["kind"] == .string("method"))
        #expect(descMethod.result?["method"]?["cancellable"] == .bool(true))

        let descEvent = try #require(await client.rpc(id: .number(3), method: "api.describe", params: ["name": .string("pane.title_changed")]))
        #expect(descEvent.error == nil)
        #expect(descEvent.result?["kind"] == .string("event"))
        #expect(descEvent.result?["event"]?["coalesceable"] == .bool(true))

        let descMissing = try #require(await client.rpc(id: .number(4), method: "api.describe", params: ["name": .string("nope.item")]))
        #expect(descMissing.error?.code == -32_001)
    }

    @Test func cancelNotificationCancelsPendingPaneWaitWithMinus32012AndClosedPaneReturnsMinus32004() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockV2HostBackend()
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: backend)
        service.start(path: socket)
        defer { service.stop() }

        let paneID = try #require(UUID(uuidString: backend.panes[0].id))
        let client = try #require(TestV2Client(socketPath: socket))
        defer { client.close() }

        // Start a pending pane.wait with id 42.
        #expect(try client.sendRequest(
            id: .number(42),
            method: "pane.wait",
            params: ["pane": .string(paneID.uuidString), "until": .string("exit")]
        ))
        for _ in 0..<200 where service.paneObserverCount == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(service.paneObserverCount == 1)
        #expect(service.pendingCancellableCount == 1)

        // Send $/cancel notification for id 42.
        #expect(try client.sendNotification(method: "$/cancel", params: ["id": .int(42)]))
        let cancelReplyLine = try #require(await client.readLine())
        let cancelReply = try JSONDecoder().decode(OMGControlResponse.self, from: cancelReplyLine)
        #expect(cancelReply.id == .number(42))
        #expect(cancelReply.error?.code == -32_012)
        #expect(service.paneObserverCount == 0)
        #expect(service.pendingCancellableCount == 0)

        // Start another pane.wait, then close the pane -> pane.wait still succeeds with reason:"closed".
        #expect(try client.sendRequest(
            id: .number(43),
            method: "pane.wait",
            params: ["pane": .string(paneID.uuidString), "until": .string("exit")]
        ))
        for _ in 0..<200 where service.paneObserverCount == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        backend.panes.removeAll()
        service.notifyPaneClosed(paneID: paneID)

        let closedWaitLine = try #require(await client.readLine())
        let closedWait = try JSONDecoder().decode(OMGControlResponse.self, from: closedWaitLine)
        #expect(closedWait.error == nil)
        #expect(closedWait.result?["reason"] == .string("closed"))

        // Non-wait pane operation targeting the closed pane returns -32004.
        let sendClosed = try #require(await client.rpc(
            id: .number(44),
            method: "pane.send",
            params: ["pane": .string(paneID.uuidString), "text": .string("hi")]
        ))
        #expect(sendClosed.error?.code == -32_004)
    }

    @Test func eventsSubscribeFilterSnapshotCommandFinishedDurationAndUnsubscribe() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockV2HostBackend()
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: backend)
        service.start(path: socket)
        defer { service.stop() }

        let paneID = try #require(UUID(uuidString: backend.panes[0].id))
        let client = try #require(TestV2Client(socketPath: socket))
        defer { client.close() }

        // Unknown topic returns -32602.
        let badSub = try #require(await client.rpc(id: .number(1), method: "events.subscribe", params: [
            "topics": .array([.string("pane.not_a_real_topic")]),
        ]))
        #expect(badSub.error?.code == -32_602)

        // Subscribe with filter & snapshot: true.
        let sub = try #require(await client.rpc(id: .number(2), method: "events.subscribe", params: [
            "topics": .array([.string("pane.command_finished"), .string("agent.activity_changed")]),
            "filter": .object(["pane_id": .string(paneID.uuidString)]),
            "snapshot": .bool(true),
        ]))
        #expect(sub.error == nil)
        let subID: String
        if case .string(let value) = sub.result?["subscription"] {
            subID = value
        } else {
            Issue.record("Expected subscription string")
            return
        }
        #expect(sub.result?["snapshot"]?["panes"] != nil)
        #expect(service.v2SubscriptionCount == 1)

        // Emit command_finished with durationNs -> duration_ms present, no command text.
        service.notifyCommandFinished(paneID: paneID, exitCode: 0, durationNs: 1_500_000_000)
        let cmdLine = try #require(await client.readLine())
        let cmdNotif = try JSONDecoder().decode(OMGControlNotification.self, from: cmdLine)
        #expect(cmdNotif.method == "event")
        #expect(cmdNotif.params["subscription"] == .string(subID))
        #expect(cmdNotif.params["topic"] == .string("pane.command_finished"))
        #expect(cmdNotif.params["data"]?["duration_ms"] == .int(1_500))
        #expect(cmdNotif.params["data"]?["command"] == nil)

        // Emit agent.activity_changed for all 5 states; events for another pane are filtered out.
        service.notifyAgentActivityChanged(paneID: UUID(), state: .working)
        service.notifyAgentActivityChanged(paneID: paneID, state: .needsAttention, attentionKind: .permission, source: "claude")
        let agentLine = try #require(await client.readLine())
        let agentNotif = try JSONDecoder().decode(OMGControlNotification.self, from: agentLine)
        #expect(agentNotif.params["topic"] == .string("agent.activity_changed"))
        #expect(agentNotif.params["data"]?["state"] == .string("needsAttention"))
        #expect(agentNotif.params["data"]?["attention_kind"] == .string("permission"))

        // events.snapshot returns seq + topology.
        let snap = try #require(await client.rpc(id: .number(3), method: "events.snapshot", params: [:]))
        #expect(snap.error == nil)
        #expect(snap.result?["snapshot"]?["workspaces"] != nil)

        // events.unsubscribe cleans up subscription.
        let unsub = try #require(await client.rpc(id: .number(4), method: "events.unsubscribe", params: [
            "subscription": .string(subID),
        ]))
        #expect(unsub.error == nil)
        #expect(unsub.result?["unsubscribed"] == .bool(true))
        #expect(service.v2SubscriptionCount == 0)
    }

    @Test func slowConsumerReceivesEventsOverflowWithoutDisconnecting() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockV2HostBackend()
        // Tiny event queue limit so backpressure/overflow is triggered deterministically.
        let service = OMGControlService(
            opener: { _ in .success(.url) },
            backend: backend,
            sendQueueLimits: .init(maxEventFrames: 2, maxEventBytes: 64 * 1_024, maxPriorityBytes: 1_024 * 1_024)
        )
        service.start(path: socket)
        defer { service.stop() }

        let paneID = try #require(UUID(uuidString: backend.panes[0].id))
        let client = try #require(TestV2Client(socketPath: socket))
        defer { client.close() }

        // Shrink client receive buffer so kernel buffer fills quickly on burst.
        var rcvBuf: Int32 = 4_096
        _ = setsockopt(client.fd, SOL_SOCKET, SO_RCVBUF, &rcvBuf, socklen_t(MemoryLayout<Int32>.size))

        let sub = try #require(await client.rpc(id: .number(1), method: "events.subscribe", params: [
            "topics": .array([.string("pane.bell")]),
        ]))
        #expect(sub.error == nil)

        // Burst large payloads (via emitEvent) without reading on the client side.
        let padding = String(repeating: "x", count: 8_192)
        for idx in 0..<25 {
            service.emitEvent(
                topic: .paneBell,
                objectID: paneID.uuidString,
                paneID: paneID.uuidString,
                data: .object(["pane_id": .string(paneID.uuidString), "idx": .int(idx), "pad": .string(padding)])
            )
        }

        // Wait briefly for background encoding + queueing to saturate the small queue.
        try await Task.sleep(for: .milliseconds(150))

        // Now drain frames on the client: connection must still be alive, and at least one
        // `events.overflow` notification should arrive (or all frames if kernel buffered them).
        var sawOverflow = false
        var receivedCount = 0
        while let line = await client.readLine(timeoutMs: receivedCount == 0 ? 3_000 : 300) {
            let notif = try JSONDecoder().decode(OMGControlNotification.self, from: line)
            receivedCount += 1
            if notif.method == "events.overflow" {
                sawOverflow = true
            }
        }
        #expect(receivedCount > 0)
        // Connection must remain alive even after heavy backpressure!
        let ping = try #require(await client.rpc(id: .number(2), method: "ping"))
        #expect(ping.error == nil && ping.result?["ok"] == .bool(true))
        // Either overflow was triggered (expected) or all 25 frames fit in kernel+queue without loss.
        #expect(sawOverflow || receivedCount == 25)
    }
}
