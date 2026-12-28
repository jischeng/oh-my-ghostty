import AppKit
import GhosttyKit
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct TerminalWorkspaceTabActionsTests {
    private struct WorkspaceTabs {
        let personal: [TerminalController]
        let work: [TerminalController]
        let workID: UUID
    }

    private func makeWorkspaceTabs(
        _ fixture: TerminalWorkspaceRefactorTests.Fixture,
        personalCount: Int = 2,
        workCount: Int = 3,
        tabLayout: Ghostty.Config.MacOSTabLayout = .vertical
    ) async throws -> WorkspaceTabs {
        let first = try fixture.tab(tabLayout: tabLayout)
        first.showWindow(nil)
        var personal = [first]
        for _ in 1..<personalCount {
            personal.append(try fixture.tab(parent: try #require(personal.last), tabLayout: tabLayout))
        }
        try await Task.sleep(for: .milliseconds(100))
        let personalSelection = personal[personal.count - 1]
        personalSelection.window?.makeKeyAndOrderFront(nil)
        fixture.coordinator.didActivate(personalSelection)

        let workID = try #require(fixture.store.create(name: "Work actions", symbol: "briefcase", color: "blue"))
        let firstWorkTab = try #require(fixture.coordinator.switchWorkspace(to: workID, from: personalSelection))
        fixture.controllers.append(firstWorkTab)
        var work = [firstWorkTab]
        for _ in 1..<workCount {
            work.append(try fixture.tab(workspace: workID, parent: try #require(work.last), tabLayout: tabLayout))
        }
        try await Task.sleep(for: .milliseconds(100))
        let workSelection = work[work.count - 1]
        workSelection.window?.makeKeyAndOrderFront(nil)
        fixture.coordinator.didActivate(workSelection)
        try await Task.sleep(for: .milliseconds(80))
        return .init(personal: personal, work: work, workID: workID)
    }

    @Test func numericAndNextTabUseOnlyTheCurrentWorkspaceProjection() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture)
        let firstWork = try #require(tabs.work.first)
        let group = try #require(firstWork.window?.tabGroup)
        let workspaceWindows = firstWork.workspaceTabWindows
        let secondWindow = try #require(workspaceWindows.dropFirst().first)
        let thirdWindow = try #require(workspaceWindows.last)

        #expect(Set(firstWork.workspaceTabWindows.compactMap {
            ($0.windowController as? TerminalController)?.tabSessionID
        }) == Set(tabs.work.map(\.tabSessionID)))
        #expect(group.windows.count > firstWork.workspaceTabWindows.count)
        #expect(TerminalController.selectTab(digit: 2, in: firstWork.window))
        #expect(group.selectedWindow === secondWindow)

        guard let selectedController = secondWindow.windowController as? TerminalController,
              let focused = selectedController.focusedSurface else {
            Issue.record("The tab action fixture must have a focused surface.")
            return
        }
        NotificationCenter.default.post(
            name: Ghostty.Notification.ghosttyGotoTab,
            object: focused,
            userInfo: [Ghostty.Notification.GotoTabKey: GHOSTTY_GOTO_TAB_NEXT]
        )
        #expect(group.selectedWindow === thirdWindow)
        #expect(!tabs.personal.contains { $0.window === group.selectedWindow })
    }

    @Test func closeOtherAndRightLeaveParkedWorkspaceTabsAlone() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 2, workCount: 3)
        let parkedSurfaces = Dictionary(uniqueKeysWithValues: tabs.personal.map {
            ($0.tabSessionID, Array($0.surfaceTree).map(ObjectIdentifier.init))
        })
        let workFirst = try #require(tabs.work.first)
        let workGroup = try #require(workFirst.window?.tabGroup)

        workFirst.closeOtherTabsImmediately()
        try await Task.sleep(for: .milliseconds(80))
        #expect(tabs.work.dropFirst().allSatisfy {
            !fixture.coordinator.liveControllers.contains($0)
        })
        for parked in tabs.personal {
            #expect(parked.workspacePresentationIsParked)
            #expect(Array(parked.surfaceTree).map(ObjectIdentifier.init) ==
                (try #require(parkedSurfaces[parked.tabSessionID])))
        }

        let notesID = try #require(fixture.store.create(name: "Notes actions", symbol: "doc.text", color: "mint"))
        let firstNotesTab = try #require(fixture.coordinator.switchWorkspace(to: notesID, from: workFirst))
        fixture.controllers.append(firstNotesTab)
        let secondNotesTab = try fixture.tab(workspace: notesID, parent: firstNotesTab)
        let thirdNotesTab = try fixture.tab(workspace: notesID, parent: secondNotesTab)
        firstNotesTab.window?.makeKeyAndOrderFront(nil)
        fixture.coordinator.didActivate(firstNotesTab)
        try await Task.sleep(for: .milliseconds(100))

        firstNotesTab.closeTabsOnTheRightImmediately()
        try await Task.sleep(for: .milliseconds(80))
        #expect(!fixture.coordinator.liveControllers.contains(secondNotesTab))
        #expect(!fixture.coordinator.liveControllers.contains(thirdNotesTab))
        #expect(tabs.personal.allSatisfy { $0.isAvailableForWorkspace })
        #expect(fixture.coordinator.liveControllers.contains(workFirst))
        #expect(workFirst.window?.tabGroup === workGroup)
    }

    @Test func closingTheLastParkedTabPreservesTheSelectedWorkspace() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 1, workCount: 1)
        let parked = try #require(tabs.personal.first)
        let active = try #require(tabs.work.first)
        let group = try #require(active.window?.tabGroup)
        let activeSurface = try #require(active.surfaceTree.first)

        #expect(parked.workspacePresentationIsParked)
        #expect(group.selectedWindow === active.window)
        parked.closeTabImmediately(registerRedo: false)

        #expect(group.selectedWindow === active.window)
        #expect(active.isAvailableForWorkspace)
        #expect(active.window?.contentView != nil)
        #expect(active.surfaceTree.first === activeSurface)
        #expect(fixture.coordinator.store.snapshot.windows?[active.windowSessionID]?.currentWorkspace == tabs.workID)
    }

    @Test func closingTheLastActiveTabKeepsOtherWorkspaceSurfaces() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 2, workCount: 1)
        let active = try #require(tabs.work.first)
        let parked = try #require(tabs.personal.first)
        let selectedPersonal = try #require(tabs.personal.last)
        let parkedSurface = try #require(parked.surfaceTree.first)
        let originalGroup = try #require(active.window?.tabGroup)

        active.closeTabImmediately(registerRedo: false)

        #expect(!fixture.coordinator.liveControllers.contains(active))
        #expect(parked.isAvailableForWorkspace)
        #expect(parked.window?.contentView != nil)
        #expect(parked.surfaceTree.first === parkedSurface)
        #expect(fixture.coordinator.store.snapshot.windows?[selectedPersonal.windowSessionID]?.currentWorkspace == selectedPersonal.workspaceID)
        #expect(fixture.coordinator.store.snapshot.windows?[selectedPersonal.windowSessionID]?.previousWorkspace == nil)
        #expect(!selectedPersonal.workspacePresentationIsParked)
        #expect(selectedPersonal.window?.isVisible == true)
        #expect(selectedPersonal.window?.tabGroup === originalGroup)
        #expect(originalGroup.selectedWindow === selectedPersonal.window)
        #expect(fixture.store.workspaces.contains { $0.id == tabs.workID })
    }

    @Test func closingTheLastActiveTabPrefersPreviousWorkspaceOverAdjacent() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 1, workCount: 1)
        let personal = try #require(tabs.personal.first)
        let work = try #require(tabs.work.first)

        // Switch back to Personal, then open Notes so previousWorkspace is Personal
        // while the adjacent workspace to the left of Notes is Work.
        _ = try #require(fixture.coordinator.switchWorkspace(to: personal.workspaceID, from: work))
        let notesID = try #require(fixture.store.create(name: "Notes fallback", symbol: "doc.text", color: "mint"))
        let notes = try #require(fixture.coordinator.switchWorkspace(to: notesID, from: personal))
        fixture.controllers.append(notes)
        try await Task.sleep(for: .milliseconds(80))

        #expect(fixture.coordinator.store.snapshot.windows?[notes.windowSessionID]?.previousWorkspace == personal.workspaceID)

        notes.closeTabImmediately(registerRedo: false)

        #expect(!fixture.coordinator.liveControllers.contains(notes))
        #expect(fixture.coordinator.store.snapshot.windows?[personal.windowSessionID]?.currentWorkspace == personal.workspaceID)
        #expect(!personal.workspacePresentationIsParked)
        #expect(personal.window?.tabGroup?.selectedWindow === personal.window)
        #expect(work.workspacePresentationIsParked)
    }

    @Test func closingTheLastActiveTabInHorizontalLayoutSwitchesToFallbackWorkspace() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 1, workCount: 1, tabLayout: .horizontal)
        let personal = try #require(tabs.personal.first)
        let work = try #require(tabs.work.first)

        #expect(!fixture.coordinator.usesRetainedNativeTabs(in: work.windowSessionID))
        work.closeTabImmediately(registerRedo: false)

        #expect(!fixture.coordinator.liveControllers.contains(work))
        #expect(fixture.coordinator.store.snapshot.windows?[personal.windowSessionID]?.currentWorkspace == personal.workspaceID)
        #expect(!personal.workspacePresentationIsParked)
        #expect(personal.window?.isVisible == true)
    }

    @Test func closingTheLastTabAcrossAllWorkspacesClosesTheWindow() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let only = try fixture.tab()
        only.showWindow(nil)
        only.window?.makeKeyAndOrderFront(nil)
        fixture.coordinator.didActivate(only)
        try await Task.sleep(for: .milliseconds(80))

        only.closeTabImmediately(registerRedo: false)

        #expect(!fixture.coordinator.liveControllers.contains(only))
        #expect(fixture.coordinator.liveControllers.isEmpty)
        #expect(only.window?.isVisible != true)
    }

    @Test func nativePerformCloseCannotCloseParkedWorkspaceWindows() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 2, workCount: 2)
        let active = try #require(tabs.work.first)
        let activeWindow = try #require(active.window)
        let parkedSurfaces = Dictionary(uniqueKeysWithValues: tabs.personal.map {
            ($0.tabSessionID, Array($0.surfaceTree).map(ObjectIdentifier.init))
        })

        activeWindow.performClose(nil)
        for _ in 0..<30 {
            if let sheet = activeWindow.attachedSheet {
                NSApp.endSheet(sheet, returnCode: NSApplication.ModalResponse.cancel.rawValue)
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(50))

        for parked in tabs.personal {
            #expect(parked.isAvailableForWorkspace)
            #expect(Array(parked.surfaceTree).map(ObjectIdentifier.init) ==
                (try #require(parkedSurfaces[parked.tabSessionID])))
        }
    }

    @Test func reorderingWorkspaceTabsDoesNotReorderForeignTabs() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 3, workCount: 2)
        let personal = tabs.personal
        let work = tabs.work
        let workTab = try #require(work.first)
        _ = try #require(fixture.coordinator.switchWorkspace(to: personal[0].workspaceID, from: workTab))
        let group = try #require(personal[0].window?.tabGroup)
        let originalSelection = group.selectedWindow
        let interleavedForeignWindow = try #require(work.last?.window)
        let arrangement = TerminalWorkspacePresentationTransaction([])
        group.removeWindow(interleavedForeignWindow)
        group.insertWindow(interleavedForeignWindow, at: 1)
        group.selectedWindow = originalSelection
        arrangement.publish { TerminalController.refreshTabs(in: group) }
        try await Task.sleep(for: .milliseconds(80))
        try #require(fixture.store.snapshot.windows?[personal[0].windowSessionID]?.currentWorkspace == personal[0].workspaceID)
        try #require(group.selectedWindow === personal[2].window)
        let foreignBefore = group.windows.filter {
            ($0.windowController as? TerminalController)?.workspaceID != personal[0].workspaceID
        }
        let activeBefore = personal[0].workspaceTabWindows
        let movedWindow = try #require(personal[2].window)
        let sourceIndex = try #require(activeBefore.firstIndex(of: movedWindow))
        let destinationIndex = VerticalTabDropPolicy.destinationIndex(
            sourceIndex: sourceIndex,
            insertionIndex: 0,
            tabCount: activeBefore.count
        )
        var expectedActiveOrder = activeBefore
        expectedActiveOrder.remove(at: sourceIndex)
        expectedActiveOrder.insert(movedWindow, at: destinationIndex)

        #expect(personal[2].workspaceID == personal[0].workspaceID)
        #expect(activeBefore.count == 3)
        #expect(sourceIndex > 0)
        #expect(personal[0].window?.tabGroup === group)
        #expect(personal[2].window?.tabGroup === group)
        let selectedBefore = group.selectedWindow
        let committed = personal[0].reorderTab(personal[2], toInsertionIndex: 0)
        #expect(committed)
        #expect(personal[0].workspaceTabWindows == expectedActiveOrder)
        #expect(group.selectedWindow === selectedBefore)
        #expect(fixture.store.snapshot.windows?[personal[0].windowSessionID]?.currentWorkspace == personal[0].workspaceID)
        try await Task.sleep(for: .milliseconds(120))
        let foreignAfter = group.windows.filter {
            ($0.windowController as? TerminalController)?.workspaceID != personal[0].workspaceID
        }
        #expect(personal[0].workspaceTabWindows == expectedActiveOrder)
        #expect(foreignAfter == foreignBefore)
        #expect(group.selectedWindow === selectedBefore)
        #expect(work.allSatisfy { $0.workspacePresentationIsParked })
    }

    @Test func undoCloseLastTabInWorkspaceSwitchesBackAndAttachesToHostGroup() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 2, workCount: 1)
        let personal = try #require(tabs.personal.first)
        let workTab = try #require(tabs.work.first)
        let host = workTab.windowSessionID
        let undoManager = try #require(workTab.undoManager)
        undoManager.removeAllActions()

        workTab.closeTabImmediately()
        try await Task.sleep(for: .milliseconds(80))
        #expect(fixture.store.snapshot.windows?[host]?.currentWorkspace == personal.workspaceID)
        #expect(undoManager.canUndo)

        #expect(undoManager.undoSafely())
        try await Task.sleep(for: .milliseconds(100))

        #expect(fixture.store.snapshot.windows?[host]?.currentWorkspace == tabs.workID)
        let restored = try #require(fixture.coordinator.liveControllers.first { $0.workspaceID == tabs.workID })
        fixture.controllers.append(restored)
        #expect(!restored.workspacePresentationIsParked)
        #expect(restored.window?.tabGroup === personal.window?.tabGroup)
        #expect(personal.workspacePresentationIsParked)
        #expect(restored.window?.tabGroup?.selectedWindow === restored.window)
    }

    @Test func emptyWorkspaceReopensUsingLastRecordedLocalDirectory() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 1, workCount: 1)
        let personal = try #require(tabs.personal.first)
        let workTab = try #require(tabs.work.first)

        let tempBase = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-ws-cwd-\(UUID().uuidString)", isDirectory: true)
        let personalDir = tempBase.appendingPathComponent("ws1-other", isDirectory: true)
        let workDir = tempBase.appendingPathComponent("ws3-project", isDirectory: true)
        try FileManager.default.createDirectory(at: personalDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempBase) }

        personal.focusedSurface?.pwd = personalDir.path
        workTab.focusedSurface?.pwd = workDir.path
        workTab.closeTabImmediately(registerRedo: false)
        try await Task.sleep(for: .milliseconds(80))

        #expect(fixture.store.snapshot.workspaces.first { $0.id == tabs.workID }?.lastWorkingDirectory == workDir.path)
        let config = fixture.coordinator.localShellConfiguration(forEmptyWorkspace: tabs.workID, from: personal)
        #expect(config?.workingDirectory == workDir.path)
        #expect(config?.environmentVariables[SessionRuntimeDescriptor.environmentKey] == nil)
        #expect(config?.environmentVariables["OMG_RUNTIME_SOCKET"] == nil)
        #expect(config?.environmentVariables["OMG_RUNTIME_PANE_ID"] == nil)

        let reopened = try #require(fixture.coordinator.switchWorkspace(to: tabs.workID, from: personal))
        fixture.controllers.append(reopened)
        #expect(reopened.workspaceID == tabs.workID)
        #expect(reopened.surfaceTree.first?.runtimeDescriptor == nil)
        let directory = try #require(reopened.surfaceTree.first?.pwd)
        #expect(URL(fileURLWithPath: directory).resolvingSymlinksInPath().path == workDir.resolvingSymlinksInPath().path)
    }

    @Test func closeSplitSupportsUndoAndRestoresBothPanes() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tab = try fixture.tab(tabLayout: .vertical)
        tab.showWindow(nil)
        try await Task.sleep(for: .milliseconds(80))

        let firstSurface = try #require(tab.focusedSurface)
        let secondSurface = try #require(tab.newSplit(at: firstSurface, direction: .right))
        #expect(tab.surfaceTree.count == 2)

        let undoManager = try #require(tab.undoManager)
        undoManager.removeAllActions()
        let secondNode = try #require(tab.surfaceTree.root?.node(view: secondSurface))
        tab.closeSurface(secondNode, withConfirmation: false)
        #expect(tab.surfaceTree.count == 1)
        #expect(undoManager.canUndo)

        #expect(undoManager.undoSafely())
        #expect(tab.surfaceTree.count == 2)
        #expect(tab.surfaceTree.contains(secondSurface))
    }

    @Test func expiredCloseTabUndoReopensFreshTerminalInOriginalDirectory() async throws {
        ClosedTabReopenHistory.shared.clear()
        defer { ClosedTabReopenHistory.shared.clear() }

        #expect(OhMyGhosttySettings.shared.closeUndoRetentionMinutes == 3)

        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 1, workCount: 1)
        let workTab = try #require(tabs.work.first)
        let originalSurface = try #require(workTab.focusedSurface)
        let host = workTab.windowSessionID
        let undoManager = try #require(workTab.undoManager)
        undoManager.removeAllActions()

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-reopen-dir-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        originalSurface.pwd = tempDir.path
        workTab.closeTabImmediately()
        try await Task.sleep(for: .milliseconds(80))
        #expect(undoManager.canUndo)
        #expect(!ClosedTabReopenHistory.shared.canReopen)

        // Simulate the retention window expiring without an undo.
        undoManager.removeAllActions()
        #expect(!undoManager.canUndo)
        #expect(ClosedTabReopenHistory.shared.canReopen)
        #expect(ClosedTabReopenHistory.shared.entries.last?.workingDirectory == tempDir.path)
        #expect(ClosedTabReopenHistory.shared.entries.last?.workspaceID == tabs.workID)

        // Post-expiry undo opens a fresh terminal in the original workspace & directory.
        #expect(ClosedTabReopenHistory.shared.reopenLast(ghostty: workTab.ghostty))
        try await Task.sleep(for: .milliseconds(100))

        #expect(fixture.store.snapshot.windows?[host]?.currentWorkspace == tabs.workID)
        let reopened = try #require(fixture.coordinator.liveControllers.first { $0.workspaceID == tabs.workID })
        fixture.controllers.append(reopened)
        #expect(reopened !== workTab)
        #expect(reopened.focusedSurface !== originalSurface)
        #expect(reopened.surfaceTree.first?.runtimeDescriptor == nil)
        let directory = try #require(reopened.surfaceTree.first?.pwd)
        #expect(URL(fileURLWithPath: directory).resolvingSymlinksInPath().path == tempDir.resolvingSymlinksInPath().path)
        #expect(!reopened.workspacePresentationIsParked)
    }

    /// Regression: in native fullscreen, AppKit raised
    /// `windowToTakeFrom should be in FS` from `insertWindow(_:at:)` while a
    /// reopened tab was moved to its original index, aborting the app. A
    /// failed native reorder must roll back and keep the reopen entry.
    @Test func reopenSurvivesFailedNativeReorderAndKeepsEntry() async throws {
        ClosedTabReopenHistory.shared.clear()
        defer { ClosedTabReopenHistory.shared.clear() }

        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let tabs = try await makeWorkspaceTabs(fixture, personalCount: 2, workCount: 3)
        let closing = try #require(tabs.work.first)
        let survivor = try #require(tabs.work.last)
        let host = closing.windowSessionID
        let undoManager = try #require(closing.undoManager)
        undoManager.removeAllActions()

        closing.closeTabImmediately()
        try await Task.sleep(for: .milliseconds(80))
        undoManager.removeAllActions()
        #expect(ClosedTabReopenHistory.shared.entries.last?.tabIndex == 0)
        let workBefore = fixture.coordinator.controllers(in: tabs.workID).map(\.tabSessionID)
        #expect(workBefore.count == 2)

        let native = fixture.coordinator.native
        let originalInsert = native.insert
        var failedInserts = 0
        var failedRequest: SessionRuntimeCloseRequest?
        native.insert = { _, window, _ in
            failedInserts += 1
            if failedRequest == nil, let controller = window.windowController as? TerminalController,
               controller.workspaceID == tabs.workID, !workBefore.contains(controller.tabSessionID),
               let surface = controller.surfaceTree.first {
                #expect(surface.runtimeDescriptor == nil)
                let descriptor = SessionRuntimeDescriptor(connection: nil, revision: "reopen-fixture", policy: .init())
                surface.runtimeDescriptor = descriptor
                failedRequest = .init(pane: surface.id, descriptor: descriptor)
            }
            return false
        }
        defer {
            native.insert = originalInsert
            if let failedRequest {
                try? SessionRuntimeCloseQueue.shared.acknowledge(failedRequest)
                SessionRuntimeBackgroundStore.shared.unsuppressClosing(paneIDs: [failedRequest.pane])
            }
        }

        #expect(!ClosedTabReopenHistory.shared.reopenLast(ghostty: survivor.ghostty))
        try await Task.sleep(for: .milliseconds(100))
        #expect(failedInserts > 0, "Reopening at index 0 must exercise the native reorder")
        let orphan = try #require(failedRequest)
        #expect(SessionRuntimeCloseQueue.shared.requests.contains(orphan))
        #expect(ClosedTabReopenHistory.shared.canReopen, "A failed reopen must keep its entry")
        #expect(fixture.coordinator.controllers(in: tabs.workID).map(\.tabSessionID) == workBefore)
        #expect(fixture.store.snapshot.windows?[host]?.currentWorkspace == tabs.workID)

        native.insert = originalInsert
        #expect(ClosedTabReopenHistory.shared.reopenLast(ghostty: survivor.ghostty))
        try await Task.sleep(for: .milliseconds(100))
        #expect(!ClosedTabReopenHistory.shared.canReopen)
        let workAfter = fixture.coordinator.controllers(in: tabs.workID)
        fixture.controllers.append(contentsOf: workAfter.filter { !workBefore.contains($0.tabSessionID) })
        #expect(workAfter.count == 3)
        #expect(Array(workAfter.map(\.tabSessionID).dropFirst()) == workBefore)
    }
}
