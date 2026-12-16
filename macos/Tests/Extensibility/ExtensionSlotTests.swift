import AppKit
import Foundation
import Testing
@testable import Ghostty

// MARK: - Local Test Helpers

private final class SlotTestClient: @unchecked Sendable {
    let fd: Int32
    private var readBuffer = Data()
    private var closed = false

    init?(socketPath: String) {
        guard let fd = OMGControlSocket.connect(path: socketPath) else { return nil }
        self.fd = fd
    }

    deinit { close() }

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

    func hello(id: Int = 1, capabilities: [String] = ["slots", "ui.prompt", "actions"]) async throws {
        let resp = try await rpc(
            id: .number(id),
            method: "client.hello",
            params: [
                "protocol": .object(["min": .int(2), "max": .int(2)]),
                "client": .object(["kind": .string("lua"), "name": .string("slot-test")]),
                "capabilities": .array(capabilities.map(OMGControlJSON.string)),
            ]
        )
        #expect(resp?.error == nil)
    }
}

@MainActor
private final class SlotMockBackend: OMGControlHostBackend {
    let defaultPaneID = UUID()
    var insertedDrafts: [(text: String, paneID: String?, replace: Bool)] = []
    var sentToPTYCount = 0

    func listWorkspaces() -> [OMGControlWorkspaceInfo] { [] }
    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo {
        throw OMGControlError.notFound(identifier)
    }
    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo {
        throw OMGControlError.unsupported()
    }
    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] { [] }
    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        throw OMGControlError.unsupported()
    }
    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo {
        throw OMGControlError.unsupported()
    }
    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String {
        throw OMGControlError.unsupported()
    }
    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] { [] }
    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        throw OMGControlError.unsupported()
    }
    func focusTab(id: String) throws -> OMGControlTabInfo { throw OMGControlError.unsupported() }
    func closeTab(_ params: OMGControlTabTargetParams) throws -> String { throw OMGControlError.unsupported() }
    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] { [] }
    func splitPane(_ params: OMGControlPaneSplitParams, waitAfterCommand: Bool) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?) {
        throw OMGControlError.unsupported()
    }
    func focusPane(id: String) throws -> OMGControlPaneInfo { throw OMGControlError.unsupported() }
    func closePane(_ params: OMGControlPaneTargetParams) throws -> String { throw OMGControlError.unsupported() }
    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) {
        throw OMGControlError.unsupported()
    }
    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        sentToPTYCount += 1
        return (params.pane ?? defaultPaneID.uuidString, (params.text ?? "").utf8.count)
    }
    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        throw OMGControlError.unsupported()
    }
    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? { nil }
    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? { nil }
    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool { false }
    func insertQuickInputDraft(text: String, paneID: String?, replace: Bool) throws -> String {
        insertedDrafts.append((text: text, paneID: paneID, replace: replace))
        return paneID ?? defaultPaneID.uuidString
    }
    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        ("0.30.0", "1.0.0", ".debug")
    }
}

private final class DummyConnectionMarker {}

// MARK: - Phase 3 Extension Slot Tests

@MainActor
struct ExtensionSlotTests {
    // MARK: 1. Lease Store: Monotonic Revision, TTL Expiry, Disconnect & Target Revocation

    @Test func leaseStoreEnforcesMonotonicRevisionAndTTLExpiry() throws {
        let store = ExtensionSlotLeaseStore<String>(autoScheduleExpiry: false)
        let owner = ExtensionSlotOwner(id: "user", tier: .userLua)
        let t0 = Date(timeIntervalSince1970: 1_000)

        let first = try store.upsert(
            owner: owner,
            slot: .tabDecoration,
            target: "tab-1",
            revision: 1,
            ttlMilliseconds: 5_000,
            value: "v1",
            now: t0
        )
        #expect(first.revision == 1)
        #expect(store.winningLease(slot: .tabDecoration, target: "tab-1", now: t0)?.value == "v1")

        // Equal or lower revision is rejected.
        #expect(throws: ExtensionSlotLeaseError.staleRevision(expectedGreaterThan: 1, received: 1)) {
            _ = try store.upsert(
                owner: owner,
                slot: .tabDecoration,
                target: "tab-1",
                revision: 1,
                value: "stale",
                now: t0
            )
        }
        #expect(throws: ExtensionSlotLeaseError.staleRevision(expectedGreaterThan: 1, received: 0)) {
            _ = try store.upsert(
                owner: owner,
                slot: .tabDecoration,
                target: "tab-1",
                revision: 0,
                value: "stale-0",
                now: t0
            )
        }

        // Invalid TTL (0 or > 24h) is rejected.
        #expect(throws: ExtensionSlotLeaseError.invalidTTL(0)) {
            _ = try store.upsert(
                owner: owner,
                slot: .tabDecoration,
                target: "tab-1",
                revision: 2,
                ttlMilliseconds: 0,
                value: "bad-ttl",
                now: t0
            )
        }

        // Monotonic increment succeeds.
        let second = try store.upsert(
            owner: owner,
            slot: .tabDecoration,
            target: "tab-1",
            revision: 2,
            ttlMilliseconds: 5_000,
            value: "v2",
            now: t0
        )
        #expect(second.revision == 2)
        #expect(store.winningLease(slot: .tabDecoration, target: "tab-1", now: t0.addingTimeInterval(4.9))?.value == "v2")

        // After TTL expires, lease is hidden and pruned.
        let expiredAt = t0.addingTimeInterval(5.1)
        #expect(store.winningLease(slot: .tabDecoration, target: "tab-1", now: expiredAt) == nil)
        let pruned = store.pruneExpired(at: expiredAt)
        #expect(pruned.count == 1)
        #expect(store.count == 0)
    }

    @Test func leaseStoreRevokesOnDisconnectAndTargetClose() throws {
        let store = ExtensionSlotLeaseStore<String>(autoScheduleExpiry: false)
        let connA = DummyConnectionMarker()
        let connB = DummyConnectionMarker()
        let ownerA = ExtensionSlotOwner(id: "plugin:a", tier: .plugin(installOrder: 0), connectionID: ObjectIdentifier(connA))
        let ownerB = ExtensionSlotOwner(id: "plugin:b", tier: .plugin(installOrder: 1), connectionID: ObjectIdentifier(connB))

        try store.upsert(owner: ownerA, slot: .tabDecoration, target: "tab-1", revision: 1, value: "A1")
        try store.upsert(owner: ownerA, slot: .tabDecoration, target: "tab-2", revision: 1, value: "A2")
        try store.upsert(owner: ownerB, slot: .tabDecoration, target: "tab-1", revision: 1, value: "B1")

        // Disconnect revokes all leases for connA, leaving connB intact.
        let revokedConn = store.revoke(connectionID: ObjectIdentifier(connA))
        #expect(revokedConn.count == 2)
        #expect(store.winningLease(slot: .tabDecoration, target: "tab-1")?.value == "B1")
        #expect(store.winningLease(slot: .tabDecoration, target: "tab-2") == nil)

        // Target close revokes remaining leases for tab-1.
        let revokedTarget = store.revoke(target: "tab-1", slot: .tabDecoration)
        #expect(revokedTarget.count == 1)
        #expect(store.count == 0)
    }

    // MARK: 2. Fixed Arbitration Order & Tab Decoration Guardrails

    @Test func leaseArbitrationFollowsFixedPriorityNotLastWriterWins() throws {
        let store = ExtensionSlotLeaseStore<String>(autoScheduleExpiry: false)
        let userManual = ExtensionSlotOwner(id: "manual", tier: .userManual)
        let agent = ExtensionSlotOwner(id: "agent", tier: .agentState)
        let userLua = ExtensionSlotOwner(id: "user", tier: .userLua)
        let pluginFirst = ExtensionSlotOwner(id: "plugin:first", tier: .plugin(installOrder: 0))
        let pluginSecond = ExtensionSlotOwner(id: "plugin:second", tier: .plugin(installOrder: 1))

        // Write from highest to lowest so lower-priority writers are ALWAYS last writers.
        try store.upsert(owner: userManual, slot: .tabDecoration, target: "t", revision: 1, value: "manual")
        try store.upsert(owner: agent, slot: .tabDecoration, target: "t", revision: 1, value: "agent")
        try store.upsert(owner: userLua, slot: .tabDecoration, target: "t", revision: 1, value: "lua")
        try store.upsert(owner: pluginFirst, slot: .tabDecoration, target: "t", revision: 1, value: "p0")
        try store.upsert(owner: pluginSecond, slot: .tabDecoration, target: "t", revision: 1, value: "p1")

        let ordered = store.orderedLeases(slot: .tabDecoration, target: "t").map(\.value)
        #expect(ordered == ["manual", "agent", "lua", "p0", "p1"])
        #expect(store.winningLease(slot: .tabDecoration, target: "t")?.value == "manual")

        // Clearing higher tiers steps down strictly in arbitration order.
        _ = try store.clear(ownerID: "manual", slot: .tabDecoration, target: "t")
        #expect(store.winningLease(slot: .tabDecoration, target: "t")?.value == "agent")
        _ = try store.clear(ownerID: "agent", slot: .tabDecoration, target: "t")
        #expect(store.winningLease(slot: .tabDecoration, target: "t")?.value == "lua")
        _ = try store.clear(ownerID: "user", slot: .tabDecoration, target: "t")
        #expect(store.winningLease(slot: .tabDecoration, target: "t")?.value == "p0")
        _ = try store.clear(ownerID: "plugin:first", slot: .tabDecoration, target: "t")
        #expect(store.winningLease(slot: .tabDecoration, target: "t")?.value == "p1")
    }

    @Test func tabDecorationNeverOverwritesAgentLogoOrWorkingStatus() throws {
        let provider = ExtensionTabDecorationProvider(autoScheduleExpiry: false)
        let tabID = UUID()
        let userOwner = ExtensionSlotOwner(id: "user", tier: .userLua)
        let pluginOwner = ExtensionSlotOwner(id: "plugin:ports", tier: .plugin(installOrder: 0))

        // User Lua outranks third-party plugin even when plugin writes later.
        try provider.decorate(
            owner: userOwner,
            tabID: tabID,
            revision: 1,
            decoration: .init(icon: "star.fill", badge: "dev", subtitle: "user-sub", tooltip: "user-tip")
        )
        try provider.decorate(
            owner: pluginOwner,
            tabID: tabID,
            revision: 1,
            decoration: .init(icon: "network", badge: "ports", subtitle: "plugin-sub", tooltip: "plugin-tip")
        )

        #expect(provider.decoration(for: tabID)?.icon == "star.fill")

        let composite = CompositeGhosttyTabIconProvider(overrides: [.init(provider)])

        // 1. Plain terminal tab (no Agent activity, default SF symbol): extension icon applies.
        let plainCtx = GhosttyTabIconContext(
            tabID: tabID,
            title: "zsh",
            activity: nil,
            defaultIcon: .systemSymbol("terminal")
        )
        #expect(composite.icon(for: plainCtx) == .systemSymbol("star.fill"))

        // 2. Active Agent state (working ring / right-hand status): extension NEVER overwrites it.
        let agentActivity = TabActivity(
            source: "claude",
            state: .working,
            label: "Claude Code",
            message: "Editing",
            detail: nil,
            progress: nil,
            icon: .init(kind: .bundledAsset, name: "claude-logo")
        )
        let activeAgentCtx = GhosttyTabIconContext(
            tabID: tabID,
            title: "Claude",
            activity: agentActivity,
            defaultIcon: .asset("claude-logo")
        )
        #expect(provider.icon(for: activeAgentCtx) == nil)
        #expect(composite.icon(for: activeAgentCtx) == .asset("claude-logo"))

        // 3. Focused Surface Agent logo (bundled asset even when idle): extension NEVER overwrites it.
        let idleAgentCtx = GhosttyTabIconContext(
            tabID: tabID,
            title: "Codex",
            activity: nil,
            defaultIcon: .asset("codex-logo")
        )
        #expect(provider.icon(for: idleAgentCtx) == nil)
        #expect(composite.icon(for: idleAgentCtx) == .asset("codex-logo"))
    }

    // MARK: 3. Inspector Lazy Visibility, Declarative Caps & .plugin Action Routing

    @Test func inspectorLazyVisibilityCapsAndActionRouting() throws {
        let registry = InspectorRegistry()
        let bridge = ExtensionInspectorBridge(registry: registry, autoScheduleExpiry: false)
        let owner = ExtensionSlotOwner(id: "user", tier: .userLua)

        var visibilityEvents: [ExtensionInspectorBridge.VisibilityEvent] = []
        var actionEvents: [ExtensionInspectorBridge.ActionEvent] = []
        bridge.onVisibilityChanged = { _, event in visibilityEvents.append(event) }
        bridge.onAction = { _, event in actionEvents.append(event) }

        try bridge.registerPane(owner: owner, id: "ext.ports", title: "Ports", icon: "network")

        // Registration alone must NOT trigger visibility (lazy computation).
        #expect(visibilityEvents.isEmpty)

        let tabID = UUID()
        let surfaceID = UUID()
        let ctx1 = InspectorPaneContext(tabID: tabID, surfaceID: surfaceID, title: "zsh", workingDirectory: "/tmp")
        let ctx1Retitled = InspectorPaneContext(tabID: tabID, surfaceID: surfaceID, title: "vim", workingDirectory: "/tmp")

        // Opening the pane emits appeared once.
        registry.presentationDidChange(to: "ext.ports", context: ctx1)
        #expect(visibilityEvents.count == 1)
        #expect(visibilityEvents[0].visible == true)
        #expect(visibilityEvents[0].paneID == "ext.ports")

        // Title-only change on the same location must NOT churn disappeared/appeared.
        registry.presentationDidChange(to: "ext.ports", context: ctx1Retitled)
        #expect(visibilityEvents.count == 1)

        // Closing the inspector emits disappeared once.
        registry.presentationDidChange(to: nil, context: ctx1Retitled)
        #expect(visibilityEvents.count == 2)
        #expect(visibilityEvents[1].visible == false)

        // Declarative node validation caps: >512 nodes rejected.
        let tooManyChildren = (0..<512).map { idx in
            InspectorNode.text(text: "row \(idx)", style: .body, tone: .default)
        }
        let oversizedTree = InspectorNode.section(
            title: "Huge",
            collapsible: false,
            collapsed: false,
            children: tooManyChildren
        )
        #expect(throws: InspectorNodeValidationError.nodeCountExceeded(limit: 512)) {
            try bridge.updateContent(owner: owner, paneID: "ext.ports", tabID: tabID, content: oversizedTree, revision: 1)
        }

        // Depth > 16 rejected.
        var deepNode = InspectorNode.separator
        for _ in 0..<16 {
            deepNode = .section(title: nil, collapsible: false, collapsed: false, children: [deepNode])
        }
        #expect(throws: InspectorNodeValidationError.depthExceeded(limit: 16)) {
            try bridge.updateContent(owner: owner, paneID: "ext.ports", tabID: tabID, content: deepNode, revision: 1)
        }

        // Text > 16384 bytes rejected.
        let hugeText = InspectorNode.text(
            text: String(repeating: "a", count: InspectorNode.maximumTextBytes + 1),
            style: nil,
            tone: nil
        )
        #expect(throws: InspectorNodeValidationError.textLengthExceeded(limit: 16_384)) {
            try bridge.updateContent(owner: owner, paneID: "ext.ports", tabID: tabID, content: hugeText, revision: 1)
        }

        // Valid declarative node round-trips JSON with "kind" tag and updates registry.
        let validTree = InspectorNode.section(
            title: "Listening",
            collapsible: true,
            collapsed: false,
            children: [
                .list(items: [
                    .init(
                        id: "3000",
                        title: "localhost:3000",
                        subtitle: "node",
                        icon: "network",
                        badge: "TCP",
                        action: "open",
                        actions: [.init(id: "kill", title: "Kill", icon: "xmark", role: .destructive, payload: .int(3000))]
                    ),
                ]),
                .toggle(title: "Auto-refresh", value: true, action: "toggle_refresh", disabled: false),
            ]
        )
        let encoded = try JSONEncoder().encode(validTree)
        let decoded = try JSONDecoder().decode(InspectorNode.self, from: encoded)
        #expect(decoded == validTree)

        try bridge.updateContent(owner: owner, paneID: "ext.ports", tabID: tabID, content: validTree, revision: 1)
        #expect(registry.content(for: "ext.ports", context: ctx1) == .declarative(validTree))

        // .plugin action routes back to owner via bridge.onAction.
        registry.performAction(
            paneID: "ext.ports",
            action: .init(
                context: ctx1,
                kind: .plugin(actionID: "kill", itemID: "3000", payload: .int(3000))
            )
        )
        #expect(actionEvents.count == 1)
        #expect(actionEvents[0].paneID == "ext.ports")
        #expect(actionEvents[0].action == "kill")
        #expect(actionEvents[0].itemID == "3000")
        #expect(actionEvents[0].payload == .int(3000))
    }

    // MARK: 4. slot.status.set Virtual Context omg-lua-<owner> & Pipeline Arbitration

    @Test func statusBridgeVirtualContextNormalizesAndCleansUp() throws {
        var reducers: [UUID: AgentContextSignalReducer] = [:]
        var latestActivities: [UUID: TabActivity] = [:]
        let bridge = ExtensionStatusBridge(autoScheduleExpiry: false) { paneID, contextID, state, message in
            var reducer = reducers[paneID] ?? AgentContextSignalReducer()
            let update: AgentActivityUpdate?
            if let state {
                update = reducer.setVirtualExtensionStatus(contextID: contextID, state: state, message: message)
            } else {
                update = reducer.clearVirtualExtensionStatus(contextID: contextID)
            }
            reducers[paneID] = reducer
            if let update {
                switch update {
                case .set(let activity): latestActivities[paneID] = activity
                case .clear: latestActivities.removeValue(forKey: paneID)
                }
            }
        }

        let paneID = UUID()
        let conn = DummyConnectionMarker()
        let userOwner = ExtensionSlotOwner(id: "user", tier: .userLua, connectionID: ObjectIdentifier(conn))
        let pluginOwner = ExtensionSlotOwner(id: "plugin:ci", tier: .plugin(installOrder: 0))
        let t0 = Date(timeIntervalSince1970: 2_000)

        let lease = try bridge.setStatus(
            owner: userOwner,
            paneID: paneID,
            state: .working,
            message: "Building",
            ttlMilliseconds: 3_000,
            now: t0
        )
        #expect(lease.value.contextID == "omg-lua-user")
        #expect(latestActivities[paneID]?.source == "omg-lua-user")
        #expect(latestActivities[paneID]?.state == .working)
        #expect(latestActivities[paneID]?.message == "Building")

        // Lower-priority plugin cannot override user Lua status.
        _ = try bridge.setStatus(
            owner: pluginOwner,
            paneID: paneID,
            state: .error,
            message: "CI failed",
            now: t0
        )
        #expect(latestActivities[paneID]?.source == "omg-lua-user")
        #expect(latestActivities[paneID]?.state == .working)

        // Real Agent signal in the same 32-context reducer outranks virtual extension status.
        var reducer = reducers[paneID] ?? AgentContextSignalReducer()
        let agentSignal = Ghostty.ContextSignal(
            action: .start,
            id: "omg-agent-claude-12345",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_state=needsAttention"
        )
        if let update = reducer.consume(agentSignal), case .set(let activity) = update {
            latestActivities[paneID] = activity
        }
        reducers[paneID] = reducer
        #expect(latestActivities[paneID]?.source == "claude")
        #expect(latestActivities[paneID]?.state == .needsAttention)

        // When user Lua lease expires by TTL, plugin status becomes winning virtual status.
        bridge.pruneExpired(at: t0.addingTimeInterval(3.5))
        #expect(bridge.activeStatus(for: paneID, now: t0.addingTimeInterval(3.5))?.contextID == "omg-lua-plugin_ci")

        // Pane close revokes all remaining status leases for the pane.
        bridge.revoke(paneID: paneID)
        #expect(bridge.activeStatus(for: paneID, now: t0.addingTimeInterval(3.5)) == nil)
    }

    // MARK: 5. quick_input.insert Writes Draft Only (Never Sends to PTY)

    @Test func quickInputInsertWritesDraftOnlyWithoutSendingToPTY() async throws {
        let backend = SlotMockBackend()
        let registry = InspectorRegistry()
        let inspectorBridge = ExtensionInspectorBridge(registry: registry, autoScheduleExpiry: false)
        let tabProvider = ExtensionTabDecorationProvider(autoScheduleExpiry: false)
        let statusBridge = ExtensionStatusBridge(autoScheduleExpiry: false) { _, _, _, _ in }

        let service = OMGControlService(
            backend: backend,
            inspectorBridge: inspectorBridge,
            tabDecorationProvider: tabProvider,
            statusBridge: statusBridge
        )
        let socketDir = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("omg-p3-slot-\(UUID().uuidString.prefix(8))", isDirectory: true)
        let socketPath = socketDir.appendingPathComponent("v1.sock").path
        service.start(path: socketPath)
        defer {
            service.stop()
            try? FileManager.default.removeItem(at: socketDir)
        }

        guard let client = SlotTestClient(socketPath: socketPath) else {
            Issue.record("Failed to connect to test socket")
            return
        }
        defer { client.close() }

        try await client.hello()

        let resp = try await client.rpc(
            id: .number(2),
            method: "quick_input.insert",
            params: [
                "text": .string("git status"),
                "replace": .bool(true),
            ]
        )
        #expect(resp?.error == nil)
        #expect(backend.insertedDrafts.count == 1)
        #expect(backend.insertedDrafts[0].text == "git status")
        #expect(backend.insertedDrafts[0].replace == true)
        #expect(backend.sentToPTYCount == 0)

        // Also verify AgentQuickInputModel draft insertion directly touches only `draft`.
        let model = AgentQuickInputModel()
        let surfaceID = UUID()
        model.present(for: surfaceID)
        model.useHistoryText("echo draft only", mode: .replace)
        #expect(model.draft == "echo draft only")
        model.useHistoryText("second line", mode: .append)
        #expect(model.draft == "echo draft only\nsecond line")
    }

    // MARK: 6. End-to-End Control Socket Slot Wiring & Disconnect Revocation

    @Test func controlServiceSlotRPCsAndDisconnectRevocation() async throws {
        let backend = SlotMockBackend()
        let registry = InspectorRegistry()
        let inspectorBridge = ExtensionInspectorBridge(registry: registry, autoScheduleExpiry: false)
        let tabProvider = ExtensionTabDecorationProvider(autoScheduleExpiry: false)
        var statusCalls: [(UUID, String, TabActivityState?)] = []
        let statusBridge = ExtensionStatusBridge(autoScheduleExpiry: false) { paneID, ctxID, state, _ in
            statusCalls.append((paneID, ctxID, state))
        }

        let service = OMGControlService(
            backend: backend,
            inspectorBridge: inspectorBridge,
            tabDecorationProvider: tabProvider,
            statusBridge: statusBridge
        )
        let socketDir = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("omg-p3-rpc-\(UUID().uuidString.prefix(8))", isDirectory: true)
        let socketPath = socketDir.appendingPathComponent("v1.sock").path
        service.start(path: socketPath)
        defer {
            service.stop()
            try? FileManager.default.removeItem(at: socketDir)
        }

        guard let client = SlotTestClient(socketPath: socketPath) else {
            Issue.record("Failed to connect to test socket")
            return
        }

        try await client.hello()

        // 1. Register Inspector pane & update declarative content.
        let regResp = try await client.rpc(
            id: .number(10),
            method: "slot.inspector.register",
            params: [
                "id": .string("user.ports"),
                "title": .string("Ports"),
                "icon": .string("network"),
            ]
        )
        #expect(regResp?.error == nil)
        #expect(registry.descriptor(id: "user.ports")?.title == "Ports")

        let tabID = UUID()
        let paneID = UUID()
        let updateResp = try await client.rpc(
            id: .number(11),
            method: "slot.inspector.update",
            params: [
                "pane_id": .string("user.ports"),
                "tab_id": .string(tabID.uuidString),
                "revision": .int(1),
                "content": .object([
                    "kind": .string("text"),
                    "text": .string("localhost:3000"),
                    "style": .string("monospaced"),
                ]),
            ]
        )
        #expect(updateResp?.error == nil)

        // 2. Decorate tab & register tab menu.
        let decResp = try await client.rpc(
            id: .number(12),
            method: "slot.tab.decorate",
            params: [
                "tab_id": .string(tabID.uuidString),
                "revision": .int(1),
                "icon": .string("bolt.fill"),
                "badge": .string("3"),
            ]
        )
        #expect(decResp?.error == nil)
        #expect(tabProvider.decoration(for: tabID)?.icon == "bolt.fill")

        let menuResp = try await client.rpc(
            id: .number(13),
            method: "slot.tab.menu",
            params: [
                "items": .array([
                    .object([
                        "id": .string("copy-url"),
                        "title": .string("Copy URL"),
                        "action": .string("copy_url"),
                    ]),
                ]),
            ]
        )
        #expect(menuResp?.error == nil)
        #expect(tabProvider.menuItems().map(\.id) == ["copy-url"])

        // 3. Set virtual status.
        let statusResp = try await client.rpc(
            id: .number(14),
            method: "slot.status.set",
            params: [
                "pane_id": .string(paneID.uuidString),
                "state": .string("done"),
                "message": .string("Tests passed"),
            ]
        )
        #expect(statusResp?.error == nil)
        #expect(statusBridge.activeStatus(for: paneID)?.state == .done)

        // 4. Disconnect revokes Inspector pane, tab decoration, tab menu, and status.
        client.close()
        for _ in 0..<40 where service.activeSessionCount > 0 {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(service.activeSessionCount == 0)
        #expect(registry.descriptor(id: "user.ports") == nil)
        #expect(tabProvider.decoration(for: tabID) == nil)
        #expect(tabProvider.menuItems().isEmpty)
        #expect(statusBridge.activeStatus(for: paneID) == nil)
        #expect(statusCalls.last?.2 == nil)
    }
}
