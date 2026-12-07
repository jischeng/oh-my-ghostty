import Foundation
import Testing
@testable import Ghostty

// MARK: - Test Socket Client Helper

private enum TestControlSocketClient {
    static func readFrame(_ fd: Int32) -> Data? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4_096)
        while true {
            if let newline = buffer.firstIndex(of: 0x0A) {
                return Data(buffer[buffer.startIndex..<newline])
            }
            guard buffer.count <= OMGControlProtocol.maximumFrameBytes else { return nil }
            let count = read(fd, &chunk, chunk.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return nil }
            buffer.append(contentsOf: chunk[..<count])
        }
    }

    static func rpc(
        socket: String,
        id: OMGControlID = .number(1),
        method: String,
        params: [String: OMGControlJSON]? = nil
    ) async -> OMGControlResponse? {
        await Task.detached {
            guard let fd = OMGControlSocket.connect(path: socket) else { return nil }
            defer { close(fd) }
            let request = OMGControlRequest(id: id, method: method, params: params.map(OMGControlJSON.object))
            guard let frame = try? request.frame(),
                  OMGControlSocket.writeAll(fd, frame + [0x0A]),
                  let reply = readFrame(fd) else { return nil }
            return try? JSONDecoder().decode(OMGControlResponse.self, from: reply)
        }.value
    }
}

// MARK: - Mock Host Backend

@MainActor
private final class MockControlHostBackend: OMGControlHostBackend {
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
    struct SentPayload {
        let paneID: String
        let text: String?
        let keys: [String]?
        let enter: Bool?
    }
    var paneOutputs: [String: String] = ["33333333-3333-4333-8333-333333333333": "line1\nline2\nline3"]
    var sentPayloads: [SentPayload] = []
    var closedPaneIDs: [String] = []
    var lastSplitParams: (params: OMGControlPaneSplitParams, waitAfterCommand: Bool)?
    var quickTerminalVisible = false

    func listWorkspaces() -> [OMGControlWorkspaceInfo] { workspaces }

    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo {
        guard let idx = workspaces.firstIndex(where: { $0.id == identifier || $0.name == identifier }) else {
            throw OMGControlError.notFound("Workspace `\(identifier)` not found")
        }
        for i in workspaces.indices { workspaces[i].isActive = (i == idx) }
        return workspaces[idx]
    }

    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo {
        let ws = OMGControlWorkspaceInfo(
            id: UUID().uuidString,
            name: name ?? "Workspace \(workspaces.count + 1)",
            isActive: switchToNew,
            windowCount: 0,
            tabCount: 0
        )
        if switchToNew {
            for i in workspaces.indices { workspaces[i].isActive = false }
        }
        workspaces.append(ws)
        return ws
    }

    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] {
        windows.filter { win in
            if let workspace { return win.workspaceID == workspace || win.workspaceName == workspace }
            return allWorkspaces || !win.isParked
        }
    }

    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        let winID = UUID().uuidString
        let tabID = UUID().uuidString
        let paneID = UUID().uuidString
        let pane = OMGControlPaneInfo(
            id: paneID, tabID: tabID, windowID: winID, workspaceID: workspaces.first?.id,
            workspaceName: workspaces.first?.name, title: params.title ?? "shell", cwd: params.cwd,
            isFocused: params.focus ?? true, isZoomed: false, isReadonly: false, isParked: false,
            processExited: false, blocksProgrammaticInput: false, cols: 80, rows: 24
        )
        let tab = OMGControlTabInfo(
            id: tabID, windowID: winID, workspaceID: workspaces.first?.id, workspaceName: workspaces.first?.name,
            title: params.title ?? "shell", index: 0, isSelected: true, isFocused: params.focus ?? true,
            isParked: false, paneCount: 1, activePaneID: paneID
        )
        let win = OMGControlWindowInfo(
            id: winID, title: params.title ?? "shell", workspaceID: workspaces.first?.id,
            workspaceName: workspaces.first?.name, isFocused: params.focus ?? true, isFullscreen: false,
            isParked: false, tabCount: 1, activeTabID: tabID
        )
        windows.append(win)
        tabs.append(tab)
        panes.append(pane)
        return (win, tab, pane)
    }

    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo {
        guard let win = windows.first(where: { params.window == nil || $0.id == params.window }) else {
            throw OMGControlError.notFound("Window not found")
        }
        return win
    }

    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String {
        guard let idx = windows.firstIndex(where: { params.window == nil || $0.id == params.window }) else {
            throw OMGControlError.notFound("Window not found")
        }
        return windows.remove(at: idx).id
    }

    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] {
        tabs.filter { tab in
            if let window, tab.windowID != window { return false }
            if let workspace, tab.workspaceID != workspace && tab.workspaceName != workspace { return false }
            return allWorkspaces || !tab.isParked
        }
    }

    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        let tabID = UUID().uuidString
        let paneID = UUID().uuidString
        let winID = params.window ?? windows.first?.id
        let pane = OMGControlPaneInfo(
            id: paneID, tabID: tabID, windowID: winID, workspaceID: workspaces.first?.id,
            workspaceName: workspaces.first?.name, title: params.title ?? "tab", cwd: params.cwd,
            isFocused: params.focus ?? true, isZoomed: false, isReadonly: false, isParked: false,
            processExited: false, blocksProgrammaticInput: false, cols: 80, rows: 24
        )
        let tab = OMGControlTabInfo(
            id: tabID, windowID: winID, workspaceID: workspaces.first?.id, workspaceName: workspaces.first?.name,
            title: params.title ?? "tab", index: tabs.count, isSelected: true, isFocused: params.focus ?? true,
            isParked: false, paneCount: 1, activePaneID: paneID
        )
        tabs.append(tab)
        panes.append(pane)
        return (tab, pane)
    }

    func focusTab(id: String) throws -> OMGControlTabInfo {
        guard let tab = tabs.first(where: { $0.id == id }) else {
            throw OMGControlError.notFound("Tab `\(id)` not found")
        }
        return tab
    }

    func closeTab(_ params: OMGControlTabTargetParams) throws -> String {
        guard let idx = tabs.firstIndex(where: { params.tab == nil || $0.id == params.tab }) else {
            throw OMGControlError.notFound("Tab not found")
        }
        return tabs.remove(at: idx).id
    }

    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] {
        panes.filter { pane in
            if let tab, pane.tabID != tab { return false }
            if let window, pane.windowID != window { return false }
            if let workspace, pane.workspaceID != workspace && pane.workspaceName != workspace { return false }
            return allWorkspaces || !pane.isParked
        }
    }

    func splitPane(
        _ params: OMGControlPaneSplitParams,
        waitAfterCommand: Bool
    ) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?) {
        lastSplitParams = (params, waitAfterCommand)
        guard let anchor = resolvePane(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Anchor pane not found")
        }
        let paneID = UUID().uuidString
        let pane = OMGControlPaneInfo(
            id: paneID, tabID: anchor.tabID, windowID: anchor.windowID,
            workspaceID: anchor.workspaceID, workspaceName: anchor.workspaceName,
            title: params.command?.first ?? "split", cwd: params.cwd ?? anchor.cwd,
            isFocused: params.focus ?? true, isZoomed: false, isReadonly: false, isParked: false,
            processExited: false, blocksProgrammaticInput: false, cols: 80, rows: 24
        )
        panes.append(pane)
        paneOutputs[paneID] = "hello from run"
        return (pane, anchor.tabID, anchor.windowID)
    }

    func focusPane(id: String) throws -> OMGControlPaneInfo {
        guard let pane = panes.first(where: { $0.id == id }) else {
            throw OMGControlError.notFound("Pane `\(id)` not found")
        }
        return pane
    }

    func closePane(_ params: OMGControlPaneTargetParams) throws -> String {
        guard let target = resolvePane(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab),
              let idx = panes.firstIndex(where: { $0.id == target.id }) else {
            throw OMGControlError.notFound("Pane not found")
        }
        let removed = panes.remove(at: idx)
        closedPaneIDs.append(removed.id)
        return removed.id
    }

    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) {
        guard let target = resolvePane(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab),
              let idx = panes.firstIndex(where: { $0.id == target.id }) else {
            throw OMGControlError.notFound("Pane not found")
        }
        switch (params.state ?? "toggle").lowercased() {
        case "on": panes[idx].isZoomed = true
        case "off": panes[idx].isZoomed = false
        case "toggle": panes[idx].isZoomed.toggle()
        default: throw OMGControlError.invalidParams("invalid state")
        }
        return (panes[idx].id, panes[idx].isZoomed)
    }

    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        guard let target = resolvePane(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        if target.blocksProgrammaticInput {
            throw OMGControlError.blocked("`pane.send` rejected: pane is in secure/password input mode")
        }
        if target.isReadonly {
            throw OMGControlError.blocked("`pane.send` rejected: pane is read-only")
        }
        sentPayloads.append(SentPayload(paneID: target.id, text: params.text, keys: params.keys, enter: params.enter))
        let bytes = (params.text?.utf8.count ?? 0) + (params.keys?.count ?? 0) + (params.enter == true ? 1 : 0)
        return (target.id, bytes)
    }

    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        guard let target = resolvePane(id: params.pane, callerPane: params.callerPane, callerTab: params.callerTab) else {
            throw OMGControlError.notFound("Pane not found")
        }
        if target.blocksProgrammaticInput {
            throw OMGControlError.blocked("`pane.read` rejected: pane is in secure/password input mode")
        }
        if target.isReadonly {
            throw OMGControlError.blocked("`pane.read` rejected: pane is read-only")
        }
        let scope = (params.scope ?? "viewport").lowercased()
        let raw = paneOutputs[target.id] ?? ""
        let bounded = OMGControlTextBounds.bound(raw, lines: params.lines, maxBytes: params.maxBytes)
        return OMGControlPaneReadResult(
            paneID: target.id, scope: scope, text: bounded.text, truncated: bounded.truncated,
            cols: target.cols ?? 0, rows: target.rows ?? 0
        )
    }

    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? {
        resolvePane(id: id, callerPane: callerPane, callerTab: callerTab)
    }

    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? {
        guard let target = panes.first(where: { $0.id == paneID.uuidString }),
              !target.blocksProgrammaticInput, !target.isReadonly,
              let raw = paneOutputs[target.id] else { return nil }
        return OMGControlTextBounds.bound(raw, lines: lines, maxBytes: maxBytes)
    }

    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool {
        switch action {
        case .toggle: quickTerminalVisible.toggle()
        case .show: quickTerminalVisible = true
        case .hide: quickTerminalVisible = false
        }
        return quickTerminalVisible
    }

    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        ("1.2.3", "1.3.0-omg", ".fast")
    }

    private func resolvePane(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? {
        if let id { return panes.first(where: { $0.id == id }) }
        if let callerPane, let found = panes.first(where: { $0.id == callerPane }) { return found }
        if let callerTab, let found = panes.first(where: { $0.tabID == callerTab }) { return found }
        return panes.first
    }
}

// MARK: - Protocol & Utility Unit Tests

struct OMGControlProtocolTests {
    @Test func socketPathIsChannelIsolatedAndFallsBackForLongHomes() {
        let base = URL(fileURLWithPath: "/Users/dev/Library/Application Support")
        #expect(OMGControlSocketPath.path(channel: "release", applicationSupportBase: base, uid: 501) ==
            "/Users/dev/Library/Application Support/OMG/control/v1.sock")
        #expect(OMGControlSocketPath.path(channel: "debug", applicationSupportBase: base, uid: 501) ==
            "/Users/dev/Library/Application Support/OMG Dev/control/v1.sock")
        #expect(OMGControlSocketPath.path(channel: "debug-workspace", applicationSupportBase: base, uid: 501) ==
            "/Users/dev/Library/Application Support/OMG Dev Workspace/control/v1.sock")
        #expect(OMGControlSocketPath.path(channel: "debug-pty", applicationSupportBase: base, uid: 501) ==
            "/Users/dev/Library/Application Support/OMG Dev PTY/control/v1.sock")
        #expect(OMGControlSocketPath.path(channel: "../evil", applicationSupportBase: base, uid: 501) ==
            "/Users/dev/Library/Application Support/OMG/control/v1.sock")

        let long = URL(fileURLWithPath: "/Users/" + String(repeating: "x", count: 70) + "/Library/Application Support")
        let fallback = OMGControlSocketPath.path(channel: "debug-workspace", applicationSupportBase: long, uid: 501)
        #expect(fallback == "/tmp/omg-control-501-debug-workspace/v1.sock")
        #expect(OMGControlSocket.address(path: fallback) != nil)
        #expect(OMGControlSocket.address(path: long.path + "/OMG/control/v1.sock") == nil)

        let own = OMGControlSocketPath.path()
        #expect(own.hasPrefix(OMGApplicationEnvironment.applicationSupportURL().path + "/control/") ||
            own.hasPrefix("/tmp/omg-control-"))
    }

    @Test func framerSplitsLinesAndRefusesOversizedFrames() throws {
        var framer = OMGControlLineFramer()
        let first = try framer.append(Data("{\"a\":1}\n{\"b\"".utf8))
        let second = try framer.append(Data(":2}\n\n".utf8))
        #expect(first == [Data("{\"a\":1}".utf8)])
        #expect(second == [Data("{\"b\":2}".utf8)])

        var oversized = OMGControlLineFramer()
        let atLimit = try oversized.append(Data(repeating: 0x61, count: OMGControlProtocol.maximumFrameBytes))
        #expect(atLimit.isEmpty)
        var refused = false
        do { _ = try oversized.append(Data([0x61])) } catch is OMGControlFrame.TooLarge { refused = true }
        #expect(refused)
    }

    @Test func requestsNotificationsAndErrorsRoundTrip() throws {
        let request = OMGControlRequest(
            id: .number(7),
            method: "editor.open",
            params: try OMGControlJSON.from(OMGControlOpenParams(
                path: "a \"b\"\n.txt:3", cwd: "/tmp", pane: "P", tab: nil, destination: "right", wait: true
            ))
        )
        let frame = try request.frame()
        #expect(!frame.contains(0x0A))
        #expect(try OMGControlFrame.decodeRequest(frame).get() == request)

        // Omitted params are valid for parameterless methods like `ping`.
        let pingReq = try OMGControlFrame.decodeRequest(Data(#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.utf8)).get()
        #expect(pingReq.typedMethod == .ping)
        #expect(pingReq.params == nil)

        func failure(_ json: String) -> OMGControlResponse? {
            if case .failure(let response) = OMGControlFrame.decodeRequest(Data(json.utf8)) { return response }
            return nil
        }
        #expect(failure("not json")?.error?.code == -32_700)
        #expect(failure(#"{"jsonrpc":"1.0","id":1,"method":"editor.open"}"#)?.error?.code == -32_600)
        #expect(failure(#"{"jsonrpc":"2.0","method":"editor.open"}"#)?.error?.code == -32_600)
        let unknown = failure(#"{"jsonrpc":"2.0","id":"x","method":"pane.unknown_op","params":{}}"#)
        #expect(unknown?.error?.code == -32_601)
        #expect(unknown?.id == .string("x"))
        #expect(failure(#"{"jsonrpc":"2.0","id":1,"method":"ping","params":[1,2]}"#)?.error?.code == -32_602)

        // Notification frame has no `id` field.
        let notif = try #require(OMGControlNotification.paneEvent(.init(
            event: "child_exited", paneID: "P1", tabID: "T1", timestampMs: 1_234, exitCode: 42, signal: nil, title: nil, cwd: nil
        )))
        let notifFrame = try notif.frame()
        let notifJSON = try JSONDecoder().decode(OMGControlJSON.self, from: notifFrame)
        #expect(notifJSON["id"] == nil)
        #expect(notifJSON["method"] == .string("pane.event"))
    }

    @Test func commandWrapperAndTextBoundsWorkCorrectly() {
        let wrapped = OMGControlCommandWrapper.wrappedCommand(["echo", "hello 'world'"])
        #expect(wrapped.hasPrefix("/bin/sh -c "))
        #expect(wrapped.contains("133;D;%d"))
        #expect(OMGControlCommandWrapper.decodeExitStatus(0) == (0, nil))
        #expect(OMGControlCommandWrapper.decodeExitStatus(42) == (42, nil))
        #expect(OMGControlCommandWrapper.decodeExitStatus(137) == (137, 9))

        let linesBounded = OMGControlTextBounds.bound("a\nb\nc\nd", lines: 2, maxBytes: nil)
        #expect(linesBounded.text == "c\nd" && linesBounded.truncated)

        // UTF-8 boundary safety: multi-byte emoji should never produce invalid UTF-8.
        let emoji = "hi 😀😀😀"
        let byteBounded = OMGControlTextBounds.bound(emoji, lines: nil, maxBytes: 5)
        #expect(byteBounded.truncated && byteBounded.text.utf8.count <= 5)
    }

    @Test func exitedPaneCacheEvictsByLRUAndTTL() {
        var cache = OMGControlExitedPaneCache(capacity: 2, ttl: 60)
        let t0 = Date(timeIntervalSince1970: 1_000)
        let p1 = UUID(), p2 = UUID(), p3 = UUID()
        cache.record(.init(paneID: p1, exitCode: 0, signal: nil, exitedAt: t0, capturedOutput: "one", truncated: false), now: t0)
        cache.record(.init(paneID: p2, exitCode: 1, signal: nil, exitedAt: t0, capturedOutput: "two", truncated: false), now: t0)
        // Touch p1 so p2 becomes least-recently-used.
        #expect(cache.lookup(p1, now: t0)?.exitCode == 0)
        cache.record(.init(paneID: p3, exitCode: 2, signal: nil, exitedAt: t0, capturedOutput: "three", truncated: false), now: t0)
        #expect(cache.count == 2)
        #expect(cache.lookup(p2, now: t0) == nil)
        #expect(cache.lookup(p1, now: t0)?.exitCode == 0)
        #expect(cache.lookup(p3, now: t0)?.exitCode == 2)

        // After TTL expires, entries are pruned.
        let expired = t0.addingTimeInterval(61)
        #expect(cache.lookup(p1, now: expired) == nil)
        #expect(cache.count == 0)
    }

    @Test func openRequestValidatesAndResolvesAgainstTheCallerDirectory() throws {
        func params(_ path: String, cwd: String = "/work/repo", destination: String? = nil,
                    wait: Bool? = nil, pane: String? = nil, callerPane: String? = nil) -> OMGControlOpenParams {
            .init(path: path, cwd: cwd, pane: pane, tab: nil, callerPane: callerPane, callerTab: nil,
                  destination: destination, wait: wait)
        }
        let pane = UUID()
        let edit = try OMGControlOpenRequest(
            method: .editorOpen,
            params: params("src/main.swift:12:4", destination: "down", wait: true, callerPane: pane.uuidString)
        )
        #expect(edit.target == .file(path: "/work/repo/src/main.swift", location: .init(startLine: 12, column: 4)))
        #expect(edit.destination == .splitDown)
        #expect(edit.wait && edit.createsMissingFile)
        #expect(edit.pane == pane)

        let view = try OMGControlOpenRequest(method: .viewerOpen, params: params("/abs/README.md", wait: true, pane: "stale"))
        #expect(view.target == .file(path: "/abs/README.md", location: nil))
        #expect(!view.wait && !view.createsMissingFile && view.pane == nil && view.destination == nil)

        #expect(try OMGControlOpenRequest(method: .viewerOpen, params: params("https://example.com/a")).target ==
            .url("https://example.com/a"))
        #expect(throws: OMGControlError.self) {
            try OMGControlOpenRequest(method: .editorOpen, params: params("https://example.com/a"))
        }
        #expect(throws: OMGControlError.self) {
            try OMGControlOpenRequest(method: .editorOpen, params: params("a.txt", cwd: "relative"))
        }
        #expect(throws: OMGControlError.self) {
            try OMGControlOpenRequest(method: .editorOpen, params: params("a.txt", destination: "sideways"))
        }
        #expect(throws: OMGControlError.self) {
            try OMGControlOpenRequest(method: .editorOpen, params: params(""))
        }
    }

    @Test func surfaceConfigurationNamesItsPane() {
        var configuration = Ghostty.SurfaceConfiguration()
        let pane = UUID()
        OMGControlService.configure(&configuration, pane: pane)
        #expect(configuration.environmentVariables["OMG_PANE_ID"] == pane.uuidString)
        #expect(OMGControlServer.maximumConnections == 256)
    }
}

// MARK: - Service & Socket End-to-End Tests

@MainActor
struct OMGControlServiceTests {
    private func socketDirectory() throws -> URL {
        let directory = URL(fileURLWithPath: "/tmp/omg-ct-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                               attributes: [.posixPermissions: 0o700])
        return directory
    }

    @Test func serverKeepsALiveSocketAndReplacesAStaleOne() throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let first = OMGControlServer()
        try first.start(path: socket) { _, _ in }
        let second = OMGControlServer()
        #expect(throws: OMGControlServer.Failure.alreadyListening) {
            try second.start(path: socket) { _, _ in }
        }
        #expect(OMGControlSocket.connect(path: socket).map { close($0) } != nil)

        first.stop()
        let stale = try #require(OMGControlSocket.address(path: socket))
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        var address = stale
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        close(fd)
        #expect(bound == 0)
        #expect(OMGControlSocket.connect(path: socket) == nil)
        try second.start(path: socket) { _, _ in }
        defer { second.stop() }
        #expect(OMGControlSocket.connect(path: socket).map { close($0) } != nil)

        let open = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: open) }
        #expect(chmod(open.path, 0o755) == 0)
        #expect(throws: OMGControlServer.Failure.notPrivate) {
            try OMGControlServer().start(path: open.appendingPathComponent("v1.sock").path) { _, _ in }
        }
    }

    @Test func serverAnswersMalformedFramesAndDropsOversizedOnes() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: MockControlHostBackend())
        service.start(path: socket)
        defer { service.stop() }

        let reply = await Task.detached { () -> OMGControlResponse? in
            guard let fd = OMGControlSocket.connect(path: socket) else { return nil }
            defer { close(fd) }
            guard OMGControlSocket.writeAll(fd, Data("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"nope\"}\n".utf8)),
                  let frame = TestControlSocketClient.readFrame(fd) else { return nil }
            return try? JSONDecoder().decode(OMGControlResponse.self, from: frame)
        }.value
        #expect(reply?.error?.code == -32_601)
        #expect(reply?.id == .number(3))

        let dropped = await Task.detached { () -> Bool in
            guard let fd = OMGControlSocket.connect(path: socket) else { return false }
            defer { close(fd) }
            let flood = Data(repeating: 0x61, count: OMGControlProtocol.maximumFrameBytes + 2)
            _ = OMGControlSocket.writeAll(fd, flood)
            return TestControlSocketClient.readFrame(fd) == nil
        }.value
        #expect(dropped)
    }

    @Test func coreControlPlaneMethodsWorkEndToEnd() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockControlHostBackend()
        let service = OMGControlService(opener: { _ in .success(.external(path: "/work/a.txt")) }, backend: backend)
        service.start(path: socket)
        defer { service.stop() }

        // ping & doctor
        let ping = try #require(await TestControlSocketClient.rpc(socket: socket, method: "ping"))
        #expect(ping.error == nil)
        #expect(ping.result?["ok"] == .bool(true))
        #expect(ping.result?["protocol_version"] == .int(1))

        let doctor = try #require(await TestControlSocketClient.rpc(socket: socket, method: "doctor"))
        #expect(doctor.error == nil)
        #expect(doctor.result?["build_mode"] == .string(".fast"))
        #expect(doctor.result?["pane_count"] == .int(1))

        // workspace.new & workspace.list & workspace.switch
        let wsNew = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "workspace.new", params: ["name": .string("Work")]
        ))
        #expect(wsNew.error == nil)
        let wsList = try #require(await TestControlSocketClient.rpc(socket: socket, method: "workspace.list"))
        if case .array(let items) = wsList.result?["workspaces"] {
            #expect(items.count == 2)
        } else {
            Issue.record("Expected workspaces array")
        }
        let wsSwitch = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "workspace.switch", params: ["workspace": .string("Personal")]
        ))
        #expect(wsSwitch.error == nil)

        // pane.send & pane.read allowed out-of-the-box
        let sendOK = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.send", params: ["text": .string("echo hi"), "enter": .bool(true)]
        ))
        #expect(sendOK.error == nil)
        #expect(backend.sentPayloads.count == 1)

        let readOK = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.read", params: ["scope": .string("viewport"), "lines": .int(2)]
        ))
        #expect(readOK.error == nil)
        #expect(readOK.result?["text"] == .string("line2\nline3"))
        #expect(readOK.result?["truncated"] == .bool(true))

        // pane.send & pane.read ALWAYS rejected when blocksProgrammaticInput or readonly is active
        backend.panes[0].blocksProgrammaticInput = true
        let sendBlocked = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.send", params: ["text": .string("secret")]
        ))
        #expect(sendBlocked.error?.code == -32_002)
        let readBlocked = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.read", params: [:]
        ))
        #expect(readBlocked.error?.code == -32_002)

        backend.panes[0].blocksProgrammaticInput = false
        backend.panes[0].isReadonly = true
        let sendReadonly = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.send", params: ["text": .string("x")]
        ))
        #expect(sendReadonly.error?.code == -32_002)
        let readReadonly = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.read", params: [:]
        ))
        #expect(readReadonly.error?.code == -32_002)
        backend.panes[0].isReadonly = false

        // pane.zoom & quick_terminal
        let zoomed = try #require(await TestControlSocketClient.rpc(
            socket: socket, method: "pane.zoom", params: ["state": .string("on")]
        ))
        #expect(zoomed.result?["is_zoomed"] == .bool(true))

        let qtShow = try #require(await TestControlSocketClient.rpc(socket: socket, method: "quick_terminal.show"))
        #expect(qtShow.result?["visible"] == .bool(true))
        let qtHide = try #require(await TestControlSocketClient.rpc(socket: socket, method: "quick_terminal.hide"))
        #expect(qtHide.result?["visible"] == .bool(false))
        let qtToggle = try #require(await TestControlSocketClient.rpc(socket: socket, method: "quick_terminal.toggle"))
        #expect(qtToggle.result?["visible"] == .bool(true))
    }

    @Test func slowEditorOpenDoesNotBlockOtherRPCs() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path

        var releaseOpen: CheckedContinuation<Void, Never>?
        let service = OMGControlService(
            opener: { _ in
                await withCheckedContinuation { continuation in
                    releaseOpen = continuation
                }
                return .success(.external(path: "/work/slow.txt"))
            },
            backend: MockControlHostBackend()
        )
        service.start(path: socket)
        defer { service.stop() }

        let slowOpen = Task {
            await TestControlSocketClient.rpc(
                socket: socket, id: .number(1), method: "editor.open",
                params: ["path": .string("slow.txt"), "cwd": .string("/work")]
            )
        }
        for _ in 0..<100 where releaseOpen == nil { try await Task.sleep(for: .milliseconds(10)) }
        #expect(releaseOpen != nil)

        // While editor.open is blocked in openChain, ping completes immediately.
        let ping = try #require(await TestControlSocketClient.rpc(socket: socket, id: .number(2), method: "ping"))
        #expect(ping.error == nil && ping.result?["ok"] == .bool(true))

        releaseOpen?.resume()
        let openReply = try #require(await slowOpen.value)
        #expect(openReply.error == nil)
    }

    @Test func paneWaitMultiObserverExitCacheAndRunCloseOnExit() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockControlHostBackend()
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: backend)
        service.start(path: socket)
        defer { service.stop() }

        let paneID = try #require(UUID(uuidString: backend.panes[0].id))

        // Two concurrent waiters on the same pane both wake on OSC 133 + child_exited (macOS login=0 recovery).
        let wait1 = Task {
            await TestControlSocketClient.rpc(
                socket: socket, id: .number(10), method: "pane.wait",
                params: ["pane": .string(paneID.uuidString), "until": .string("exit"), "output": .bool(true)]
            )
        }
        let wait2 = Task {
            await TestControlSocketClient.rpc(
                socket: socket, id: .number(11), method: "pane.wait",
                params: ["pane": .string(paneID.uuidString), "until": .string("exit")]
            )
        }
        for _ in 0..<200 where service.paneObserverCount < 2 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(service.paneObserverCount == 2)

        // Simulate OSC 133 D;42 followed by macOS /usr/bin/login reporting exit_code=0.
        service.notifyCommandFinished(paneID: paneID, exitCode: 42)
        service.notifyChildExited(paneID: paneID, exitCode: 0)

        let r1 = try #require(await wait1.value)
        let r2 = try #require(await wait2.value)
        #expect(r1.result?["reason"] == .string("exited"))
        #expect(r1.result?["exit_code"] == .int(42))
        #expect(r1.result?["output"] == .string("line1\nline2\nline3"))
        #expect(r2.result?["exit_code"] == .int(42))
        #expect(service.paneObserverCount == 0)

        // Subsequent pane.wait hits exited-pane cache immediately without hanging.
        let cached = try #require(await TestControlSocketClient.rpc(
            socket: socket, id: .number(12), method: "pane.wait",
            params: ["pane": .string(paneID.uuidString), "until": .string("exit")]
        ))
        #expect(cached.result?["reason"] == .string("exited"))
        #expect(cached.result?["exit_code"] == .int(42))

        // `run` with wait + output + close_on_exit.
        let runTask = Task {
            await TestControlSocketClient.rpc(
                socket: socket, id: .number(20), method: "run",
                params: [
                    "command": .array([.string("false")]),
                    "placement": .string("right"),
                    "wait": .bool(true),
                    "output": .bool(true),
                    "close_on_exit": .bool(true),
                ]
            )
        }
        for _ in 0..<200 where backend.panes.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        let spawnedID = try #require(UUID(uuidString: backend.panes[1].id))
        #expect(backend.lastSplitParams?.waitAfterCommand == true)
        service.notifyCommandFinished(paneID: spawnedID, exitCode: 137)
        service.notifyChildExited(paneID: spawnedID, exitCode: 0)

        let runReply = try #require(await runTask.value)
        #expect(runReply.error == nil)
        #expect(runReply.result?["exit_code"] == .int(137))
        #expect(runReply.result?["signal"] == .int(9))
        #expect(runReply.result?["output"] == .string("hello from run"))
        #expect(backend.closedPaneIDs.contains(spawnedID.uuidString))
    }

    @Test func paneWaitTimeoutAndPaneEventsStreamWorkAndCleanUp() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let backend = MockControlHostBackend()
        let service = OMGControlService(opener: { _ in .success(.url) }, backend: backend)
        service.start(path: socket)
        defer { service.stop() }

        let paneID = try #require(UUID(uuidString: backend.panes[0].id))

        // Timeout returns -32003 with data.pane_id.
        let timedOut = try #require(await TestControlSocketClient.rpc(
            socket: socket, id: .number(30), method: "pane.wait",
            params: ["pane": .string(paneID.uuidString), "timeout_ms": .int(50)]
        ))
        #expect(timedOut.error?.code == -32_003)
        #expect(timedOut.error?.data?["pane_id"] == .string(paneID.uuidString))

        // pane.events streams notifications and cleans up on close.
        let fd = try #require(OMGControlSocket.connect(path: socket))
        let subReq = OMGControlRequest(id: .number(40), method: "pane.events", params: .object([
            "pane": .string(paneID.uuidString),
            "events": .array([.string("command_finished"), .string("closed")]),
        ]))
        #expect(OMGControlSocket.writeAll(fd, try subReq.frame() + [0x0A]))
        let subReplyFrame = try #require(await Task.detached { TestControlSocketClient.readFrame(fd) }.value)
        let subReply = try JSONDecoder().decode(OMGControlResponse.self, from: subReplyFrame)
        #expect(subReply.result?["subscribed"] == .bool(true))
        #expect(service.eventSubscriberCount == 1)

        service.notifyCommandFinished(paneID: paneID, exitCode: 7)
        let eventFrame = try #require(await Task.detached { TestControlSocketClient.readFrame(fd) }.value)
        let notif = try JSONDecoder().decode(OMGControlNotification.self, from: eventFrame)
        #expect(notif.method == "pane.event")
        #expect(notif.params["event"] == .string("command_finished"))
        #expect(notif.params["exit_code"] == .int(7))

        close(fd)
        for _ in 0..<200 where service.eventSubscriberCount > 0 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(service.eventSubscriberCount == 0)
    }

    @Test func waitRepliesOnlyAfterTheDocumentCloses() async throws {
        let directory = try socketDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let socket = directory.appendingPathComponent("v1.sock").path
        let file = directory.appendingPathComponent("COMMIT_EDITMSG")
        try Data("message\n".utf8).write(to: file)

        let filesystem = LocalWorkspaceFilesystem(workingDirectory: directory.path)
        let workspace = EditorWorkspace()
        defer { workspace.cancelAndClear() }
        workspace.open(path: file.path, filesystem: filesystem)
        for _ in 0..<200 where workspace.isLoading { try await Task.sleep(for: .milliseconds(10)) }
        let document = try #require(workspace.documents.first)

        let service = OMGControlService(
            opener: { _ in .success(.document(workspace: workspace, id: document.id)) },
            backend: MockControlHostBackend()
        )
        service.start(path: socket)
        defer { service.stop() }

        let waiting = Task {
            await TestControlSocketClient.rpc(
                socket: socket, id: .number(1), method: "editor.open",
                params: ["path": .string(file.path), "cwd": .string(directory.path), "wait": .bool(true)]
            )
        }
        for _ in 0..<200 where service.waiterCount == 0 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(service.waiterCount == 1)

        let abandoned = try #require(OMGControlSocket.connect(path: socket))
        let request = OMGControlRequest(id: .number(9), method: "editor.open", params: .object([
            "path": .string(file.path), "cwd": .string("/work"), "wait": .bool(true),
        ]))
        #expect(OMGControlSocket.writeAll(abandoned, try request.frame() + [0x0A]))
        for _ in 0..<200 where service.waiterCount < 2 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(service.waiterCount == 2)
        close(abandoned)
        for _ in 0..<200 where service.waiterCount > 1 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(service.waiterCount == 1)

        workspace.remove(document)
        let result = try #require(await waiting.value)
        #expect(result.error == nil)
        #expect(result.result?["status"] == .string("closed"))
        #expect(service.waiterCount == 0)
    }
}
