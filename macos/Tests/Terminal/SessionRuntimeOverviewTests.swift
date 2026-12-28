import AppKit
import Foundation
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct SessionRuntimeOverviewTests {
    private func report(error: Bool = false) throws -> SessionRuntimeOverviewReport {
        let failures = error ? #"{"host":"offline","message":"unavailable"}"# : ""
        return try JSONDecoder().decode(SessionRuntimeOverviewReport.self, from: Data("""
        {"sessions":[{"endpoint_id":"fixture","host":"This Mac","revision":"old",
        "id":"11111111-1111-4111-8111-111111111111","generation":"generation",
        "created_at":1,"updated_at":2,"pid":42,"ended":null,"resume":null,"cwd":"/tmp"}],
        "errors":[\(failures)],"closed":0}
        """.utf8))
    }
    @Test func incompleteInventoryDisablesBulkCloseAndCompleteInventoryRefreshesAfterClose() async throws {
        var closes = 0
        var incomplete = true
        let model = SessionRuntimeOverviewModel { close in
            if close { closes += 1 }
            return try report(error: incomplete)
        }
        model.refresh()
        try await waitForAppKit { !model.busy }
        #expect(model.runningCount == 1 && !model.canCloseAll)
        model.closeAll()
        #expect(closes == 0)
        incomplete = false
        model.refresh()
        try await waitForAppKit { !model.busy }
        #expect(model.canCloseAll)
        model.closeAll()
        try await waitForAppKit { !model.busy }
        #expect(closes == 1)
    }
    @Test func endingOneSessionRequiresASelectionAndKeepsTheExactPane() async throws {
        let model = SessionRuntimeOverviewModel { _ in try report() }
        let controller = OverviewController(model: model, catalog: SessionRuntimeCatalog(url: nil))
        _ = controller.view
        model.refresh()
        try await waitForAppKit { !model.busy }
        #expect(controller.selectedCloseRequest == nil)
        controller.selectRow(0)
        #expect(controller.selectedCloseRequest?.pane == model.report.sessions.first?.session.paneID)
        #expect(controller.selectedCloseRequest?.descriptor.isLocal == true)
        controller.selectRow(-1)
        #expect(controller.selectedCloseRequest == nil)
    }

    @Test func cancelledRefreshDoesNotPublishLateInventory() async throws {
        let model = SessionRuntimeOverviewModel { _ in
            try? await Task.sleep(for: .milliseconds(50))
            return try report()
        }
        model.refresh()
        model.cancel()
        try await Task.sleep(for: .milliseconds(80))
        #expect(!model.busy && model.report.sessions.isEmpty)
    }

    @Test func backgroundStoreGatesTimerToActiveSubscribersAndResolvesTargetedPIDs() {
        let store = SessionRuntimeBackgroundStore(enabledInTests: true)
        #expect(!store.isPollingTimerRunning)

        let firstObserver = store.beginUIObservation()
        #expect(store.isPollingTimerRunning)
        let secondObserver = store.beginUIObservation()
        #expect(store.isPollingTimerRunning)

        store.endUIObservation(firstObserver)
        #expect(store.isPollingTimerRunning)
        store.endUIObservation(secondObserver)
        #expect(!store.isPollingTimerRunning)

        let currentPID = Int(ProcessInfo.processInfo.processIdentifier)
        let destinations = SessionRuntimeBackgroundStore.activeSSHDestinations(forLeaderPIDs: [currentPID])
        #expect(destinations[currentPID] == nil)
    }

    @Test func localLostSessionsAreAttachableAndClosableInOverviewModel() async throws {
        let decoded = try JSONDecoder().decode(SessionRuntimeOverviewReport.self, from: Data("""
        {"sessions":[
          {"endpoint_id":"local","host":"This Mac","revision":"rev",
           "id":"22222222-2222-4222-8222-222222222222","generation":"gen1",
           "created_at":1,"updated_at":2,"pid":null,"ended":"lost","resume":null,"cwd":"/tmp/project"},
          {"endpoint_id":"remote","host":"cloud","revision":"rev",
           "id":"33333333-3333-4333-8333-333333333333","generation":"gen2",
           "created_at":1,"updated_at":2,"pid":null,"ended":"lost","resume":null,"cwd":"/tmp/remote"}
        ],"errors":[],"closed":0}
        """.utf8))

        #expect(decoded.sessions.count == 2)
        #expect(decoded.sessions[0].isLocalEndpoint)
        #expect(decoded.sessions[0].isAttachable)
        #expect(decoded.sessions[0].isClosable)
        #expect(!decoded.sessions[1].isLocalEndpoint)
        #expect(!decoded.sessions[1].isAttachable)
        #expect(!decoded.sessions[1].isClosable)

        var closeCount = 0
        let model = SessionRuntimeOverviewModel { close in
            if close { closeCount += 1 }
            return decoded
        }
        model.refresh()
        try await waitForAppKit { !model.busy }
        #expect(model.runningCount == 0)
        #expect(model.closableCount == 1)
        #expect(model.canCloseAll)
        model.closeAll()
        try await waitForAppKit { !model.busy }
        #expect(closeCount == 1)
    }

    @Test func openSelectedSynthesizesLocalDescriptorForOlderRevisionAndMobileCreatedLocalSessions() async throws {
        let catalog = SessionRuntimeCatalog(url: nil)
        let newerLocal = SessionRuntimeDescriptor(
            connection: nil,
            revision: "rev-2026-new",
            policy: .init()
        )
        catalog.remember(newerLocal)
        #expect(catalog.endpoints.count == 1)

        let decoded = try JSONDecoder().decode(SessionRuntimeOverviewReport.self, from: Data("""
        {"sessions":[
          {"endpoint_id":"unrecorded-prior-local-sha256","host":"This Mac","revision":"rev-2026-old",
           "id":"44444444-4444-4444-8444-444444444444","generation":"gen-old",
           "created_at":10,"updated_at":20,"pid":null,"ended":"lost","resume":null,"cwd":"/tmp/prior"},
          {"endpoint_id":"unrecorded-mobile-local-sha256","host":"This Mac","revision":"rev-mobile-1",
           "id":"55555555-5555-4555-8555-555555555555","generation":"gen-mobile",
           "created_at":11,"updated_at":21,"pid":777,"ended":null,"resume":null,"cwd":"/tmp/mobile"},
          {"endpoint_id":"unrecorded-remote-sha256","host":"prod-box","revision":"rev-2026-old",
           "id":"66666666-6666-4666-8666-666666666666","generation":"gen-remote",
           "created_at":12,"updated_at":22,"pid":888,"ended":null,"resume":null,"cwd":"/tmp/remote"},
          {"endpoint_id":"invalid-local-rev","host":"This Mac","revision":"../bad-rev",
           "id":"77777777-7777-4777-8777-777777777777","generation":"gen-bad",
           "created_at":13,"updated_at":23,"pid":999,"ended":null,"resume":null,"cwd":"/tmp/bad"}
        ],"errors":[],"closed":0}
        """.utf8))

        let customPolicy = SessionRuntimePolicy(detachedTTLSeconds: 7_200, closeOnAgentDone: true)
        let model = SessionRuntimeOverviewModel { _ in decoded }
        var openedCalls: [(SessionRuntimeCatalogSession, SessionRuntimeDescriptor)] = []
        let controller = OverviewController(
            model: model,
            catalog: catalog,
            policyProvider: { customPolicy },
            openHandler: { session, descriptor in
                openedCalls.append((session, descriptor))
            }
        )
        _ = controller.view
        model.refresh()
        try await waitForAppKit { !model.busy }

        // 1. Prior-revision post-reboot ("lost") local session whose endpointID was evicted by `rev-2026-new`.
        controller.selectRow(0)
        #expect(controller.isOpenButtonEnabled)
        controller.openSelected()
        #expect(openedCalls.count == 1)
        #expect(openedCalls.first?.0.id == "44444444-4444-4444-8444-444444444444")
        let entry = decoded.sessions[0]
        let held = SessionRuntimeCloseRequest(pane: try #require(entry.session.paneID), descriptor: newerLocal)
        let registry = SessionRuntimeDeferredCloseRegistry.shared
        let token = registry.register(requests: [held, held], surfaces: [])
        defer { _ = registry.take(token) }
        #expect(controller.pendingStatus(for: entry) != nil)
        controller.selectRow(0)
        #expect(!controller.isOpenButtonEnabled)
        #expect(controller.selectedCloseRequest == nil)
        controller.openSelected()
        #expect(openedCalls.count == 1)
        _ = registry.take(token)
        #expect(controller.pendingStatus(for: entry) == nil)
        #expect(openedCalls.first?.1 == SessionRuntimeDescriptor(
            connection: nil,
            revision: "rev-2026-old",
            policy: customPolicy
        ))

        // 2. Mobile-created local session when `catalog.endpoints` has zero endpoints recorded at all.
        let emptyCatalog = SessionRuntimeCatalog(url: nil)
        #expect(emptyCatalog.endpoints.isEmpty)
        let mobileDescriptor = decoded.sessions[1].resolvedDescriptor(
            in: emptyCatalog.endpoints,
            policy: customPolicy
        )
        #expect(mobileDescriptor == SessionRuntimeDescriptor(
            connection: nil,
            revision: "rev-mobile-1",
            policy: customPolicy
        ))
        controller.selectRow(1)
        #expect(controller.isOpenButtonEnabled)
        controller.openSelected()
        #expect(openedCalls.count == 2)
        #expect(openedCalls.last?.0.id == "55555555-5555-4555-8555-555555555555")
        #expect(openedCalls.last?.1.revision == "rev-mobile-1")
        #expect(openedCalls.last?.1.isLocal == true)

        // 3. Unrecorded remote session is never synthesized as a local descriptor.
        controller.selectRow(2)
        controller.openSelected()
        #expect(openedCalls.count == 2)

        // 4. Malformed revision strings are rejected safely.
        controller.selectRow(3)
        controller.openSelected()
        #expect(openedCalls.count == 2)
    }

    private func makeItem(
        paneID: UUID = UUID(), cwd: String = "/tmp", paused: Bool = false,
        generation: String = "gen1", mobile: Bool = false
    ) throws -> SessionRuntimeBackgroundItem {
        let descriptor = SessionRuntimeDescriptor(connection: nil, revision: "rev-test", policy: .init())
        let session = try JSONDecoder().decode(SessionRuntimeCatalogSession.self, from: Data("""
        {"id":"\(paneID.uuidString.lowercased())","generation":"\(generation)",
        "created_at":1,"updated_at":2,"pid":\(paused ? "null" : "42"),
        "ended":\(paused ? "\"lost\"" : "null"),"resume":null,"cwd":"\(cwd)"}
        """.utf8))
        return SessionRuntimeBackgroundItem(
            id: "\(descriptor.identity)/\(session.id)/\(session.generation)",
            session: session,
            descriptor: descriptor,
            workspaceID: nil,
            agent: nil,
            sshDestination: nil,
            workingDirectory: cwd,
            isMobileCreated: mobile
        )
    }

    @Test func backgroundLabelsDistinguishIdenticalDirectoriesAndPausedSessions() throws {
        let english = SessionRuntimeLibraryStrings(language: .english)
        let chinese = SessionRuntimeLibraryStrings(language: .simplifiedChinese)
        let first = try makeItem(cwd: "/Users/test")
        let paused = try makeItem(cwd: "/Users/test", paused: true, mobile: true)
        let nested = try makeItem(cwd: "/Users/test/code/omg")
        let sibling = try makeItem(cwd: "/Users/test2/code/rex")
        let items = [first, paused, nested, sibling]
        let rows = SessionRuntimeBackgroundRow.rows(for: items, strings: chinese, home: "/Users/test")
        #expect(rows.map(\.title) == ["终端", "终端", "omg", "rex"])
        #expect(rows.map(\.directory) == ["~", "~", "~/code/omg", "/Users/test2/code/rex"])
        #expect(rows[0].shortID == String(first.session.id.prefix(8)))
        #expect(rows[1].shortID == String(paused.session.id.prefix(8)))
        #expect(rows[2].shortID.isEmpty)
        #expect(rows[1].status == "移动端 · 已暂停")
        #expect(SessionRuntimeBackgroundRow.header(items, strings: english) == "Background · 3 running · 1 paused")
        #expect(SessionRuntimeBackgroundRow.header([paused], strings: chinese) == "后台会话 · 1 个已暂停")
        #expect(SessionRuntimeBackgroundRow.header([], strings: chinese) == "后台会话")
    }

    @Test func backgroundSummarySeparatesUndoAndEndingByEndpoint() throws {
        let local = SessionRuntimeDescriptor(connection: nil, revision: "test", policy: .init())
        let remote = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "remote"),
            revision: "test", policy: .init()
        )
        let held = SessionRuntimeCloseRequest(pane: UUID(), descriptor: local)
        let ending = SessionRuntimeCloseRequest(pane: UUID(), descriptor: local)
        let ssh = SessionRuntimeCloseRequest(pane: UUID(), descriptor: remote)
        let strings = SessionRuntimeLibraryStrings(language: .english)
        let deferred = [held, held, ending, ssh]
        #expect(SessionRuntimeBackgroundRow.pendingSummary(
            deferred: deferred, closing: [ending], endpoint: nil, strings: strings
        ) == "Held for Undo: 1  ·  Ending: 1")
        #expect(SessionRuntimeBackgroundRow.pendingSummary(
            deferred: deferred, closing: [ending], endpoint: remote, strings: strings
        ) == "Held for Undo: 1")
        #expect(SessionRuntimeBackgroundRow.pendingSummary(
            deferred: [ssh], closing: [], endpoint: nil, strings: strings
        ).isEmpty)
    }

    @Test func backgroundListPreservesSelectionAndScrollAcrossPolling() throws {
        let strings = SessionRuntimeLibraryStrings(language: .english)
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 328, height: 288))
        let table = SessionRuntimeBackgroundList(frame: scroll.bounds)
        scroll.documentView = table
        let items = try (0..<80).map { _ in try makeItem() }
        table.update(items, strings: strings)
        scroll.layoutSubtreeIfNeeded()
        table.selectRowIndexes([42], byExtendingSelection: false)
        table.scroll(NSPoint(x: 0, y: table.rect(ofRow: 40).minY + 7))
        let anchor = table.visibleRect.origin.y
        let cell = try #require(table.view(atColumn: 0, row: 42, makeIfNecessary: true))
        table.update(items, strings: strings)
        #expect(table.view(atColumn: 0, row: 42, makeIfNecessary: true) === cell)
        #expect(table.visibleRect.origin.y == anchor)
        #expect(table.selectedRow == 42)
        let inserted = try makeItem()
        table.update([inserted] + items, strings: strings)
        #expect(table.selectedRow == 43)
        #expect(table.visibleRect.origin.y == anchor + table.rowHeight)
        table.update([inserted], strings: strings)
        #expect(table.selectedRow == -1)
        #expect(table.visibleRect.origin.y == 0)
    }

    @Test func returningToTheSameSSHTargetReloadsItsBackgroundSessions() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let catalog = SessionRuntimeCatalog(url: nil)
        let remote = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "fixture"),
            revision: "test", policy: .init()
        )
        catalog.remember(remote)
        var loads = 0
        let session = try makeItem(cwd: "/Users/test").session
        let model = SessionRuntimeLibraryModel(catalog: catalog) { _ in
            loads += 1
            return [session]
        }
        let popover = SessionRuntimeBackgroundPopover(controller: try fixture.tab(), libraryModel: model) {}
        _ = popover.view
        for count in 1...2 {
            popover.selectTarget(remote.identity)
            try await waitForAppKit { model.loadState == .loaded }
            #expect(loads == count)
            #expect(model.sessions == [session])
            popover.selectTarget("local")
            #expect(model.sessions.isEmpty)
        }
    }

    @Test func endingBackgroundSessionRequiresConfirmationAndUsesTheCurrentGeneration() throws {
        let strings = SessionRuntimeLibraryStrings(language: .simplifiedChinese)
        let store = SessionRuntimeBackgroundStore()
        let queue = SessionRuntimeCloseQueue(url: nil)
        let paneID = UUID()
        let initial = try makeItem(paneID: paneID)
        let alert = initial.closeConfirmation(using: strings)
        #expect(alert.buttons.map(\.title) == [strings.cancelAction, strings.endConfirmationAction])
        #expect(alert.buttons[1].hasDestructiveAction)
        #expect(alert.informativeText.contains(initial.session.id.prefix(8)))
        let replacement = try makeItem(paneID: paneID, paused: true, generation: "gen2")
        #expect(replacement.closeConfirmation(using: strings).messageText.contains("暂停"))
        store.replaceItemsForTesting([replacement])
        #expect(try !store.close(initial, queue: queue))
        #expect(queue.requests.isEmpty)
        #expect(try store.close(replacement, queue: queue))
        #expect(queue.requests.map(\.pane) == [paneID])
        #expect(store.items.isEmpty)
    }

    @Test func failedBackgroundClosePreservesTheRowAndItsHistory() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: root)
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = SessionRuntimeCloseQueue(url: root.appendingPathComponent("closes.json"))
        let store = SessionRuntimeBackgroundStore()
        let paneID = UUID()
        let item = try makeItem(paneID: paneID)
        let descriptor = item.descriptor
        defer { SessionRuntimeHistoryStore.remove(for: descriptor, paneID: paneID) }
        try #require(SessionRuntimeHistoryStore.save(
            commands: [], workingDirectory: "/tmp", for: descriptor, paneID: paneID
        ))
        store.replaceItemsForTesting([item])
        #expect(throws: (any Error).self) { try store.close(item, queue: queue) }
        #expect(store.items == [item])
        #expect(queue.requests.isEmpty)
        #expect(SessionRuntimeHistoryStore.load(for: descriptor, paneID: paneID) != nil)
    }

    @Test func aBackgroundRowCannotEndAPaneReopenedDuringConfirmation() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let pane = try #require(controller.surfaceTree.first)
        let item = try makeItem(paneID: pane.id)
        let queue = SessionRuntimeCloseQueue(url: nil)
        let store = SessionRuntimeBackgroundStore()
        store.replaceItemsForTesting([item])
        #expect(try !store.close(item, queue: queue))
        #expect(queue.requests.isEmpty)
    }

    @Test func backgroundStoreSuppressesExplicitlyClosingSessionsImmediately() throws {
        let store = SessionRuntimeBackgroundStore(enabledInTests: false)
        let closingPaneID = UUID()
        let survivingPaneID = UUID()
        let descriptor = SessionRuntimeDescriptor(connection: nil, revision: "rev-test", policy: .init())
        store.replaceItemsForTesting([
            try makeItem(paneID: closingPaneID),
            try makeItem(paneID: survivingPaneID),
        ])
        #expect(store.items.count == 2)

        store.suppressClosing(paneIDs: [closingPaneID])
        #expect(store.items.count == 1)
        #expect(store.items.first?.session.paneID == survivingPaneID)

        // Even if an item is still present in the cached array while a close
        // request sits in SessionRuntimeCloseQueue, items(for:) must hide it.
        let pendingRequest = SessionRuntimeCloseRequest(pane: survivingPaneID, descriptor: descriptor)
        try SessionRuntimeCloseQueue.shared.enqueue([pendingRequest])
        defer { try? SessionRuntimeCloseQueue.shared.acknowledge(pendingRequest) }

        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        #expect(store.items(for: controller).isEmpty)
    }
}
