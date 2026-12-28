import AppKit
import SwiftUI
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct SessionRuntimeQuitTests {
    private func descriptor(local: Bool) throws -> SessionRuntimeDescriptor {
        .init(connection: local ? nil : try GitSSHConnection(destination: "quit-fixture"),
              revision: "quit-fixture-unavailable", policy: .init(), localWorkingDirectory: local ? "/tmp" : nil)
    }

    private func inline(_ local: UUID, descriptor: SessionRuntimeDescriptor) -> SessionRuntimeInlineSession {
        .init(descriptor: descriptor, pane: UUID(), connectionID: "quit-fixture",
              socket: URL(fileURLWithPath: "/tmp/quit-fixture.sock"),
              helperPID: 0, bootID: UUID(), localPane: local)
    }

    @Test func localAndSSHPreferencesAreIndependentAndPersist() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("settings.json")
        let settings = OhMyGhosttySettings(fileURL: url)
        #expect(settings.runtimeQuitPolicy == .init())
        for local in [false, true] {
            for ssh in [false, true] {
                settings.keepLocalSessionsOnQuit = local
                settings.keepSSHSessionsOnQuit = ssh
                let restored = OhMyGhosttySettings(fileURL: url)
                #expect(restored.runtimeQuitPolicy == .init(keepLocal: local, keepSSH: ssh))
            }
        }
        let english = SettingsSearchCatalog.entries(strings: SettingsStrings(language: .english))
        let chinese = SettingsSearchCatalog.entries(strings: SettingsStrings(language: .simplifiedChinese))
        #expect(english.contains { $0.prefixes.contains("sessions.keep") && $0.keywords.contains("quit") })
        #expect(chinese.contains { $0.prefixes.contains("sessions.keep") && $0.keywords.contains("退出") })
        let controller = NativeSettingsController(settings: settings, initialSelection: .terminal)
        let window = NSWindow(
            contentRect: .init(x: 0, y: 0, width: 860, height: 640),
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.close() }
        controller.view.layoutSubtreeIfNeeded()
        let bitmap = try #require(controller.view.bitmapImageRepForCachingDisplay(in: controller.view.bounds))
        controller.view.cacheDisplay(in: controller.view.bounds, to: bitmap)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: "/tmp/omg-quit-policy-settings.png"))
    }

    @Test func allQuitPoliciesTargetOnlyOwnedSessionsAndPreserveInlineSSHIdentity() throws {
        let local = try descriptor(local: true)
        let remote = try descriptor(local: false)
        let localPane = UUID(), directRemote = UUID(), carrier = UUID()
        let viewer = inline(carrier, descriptor: remote)
        let sessions = [
            SessionRuntimeQuitSession(pane: localPane, descriptor: local, workingDirectory: "/tmp/current"),
            SessionRuntimeQuitSession(pane: directRemote, descriptor: remote),
            SessionRuntimeQuitSession(pane: carrier, descriptor: local, inline: viewer)
        ]
        for keepLocal in [false, true] {
            for keepSSH in [false, true] {
                let plan = SessionRuntimeQuitPlan(sessions: sessions, policy: .init(keepLocal: keepLocal, keepSSH: keepSSH))
                var expected = Set<UUID>()
                if !keepLocal { expected.formUnion([localPane, carrier]) }
                if !keepSSH { expected.formUnion([directRemote, viewer.pane]) }
                #expect(Set(plan.requests.map(\.pane)) == expected)
                #expect(plan.requests.allSatisfy { $0.descriptor == local || $0.descriptor == remote })
                if !keepLocal && keepSSH {
                    let replacement = try #require(plan.replacements[carrier])
                    #expect(replacement.pane == viewer.pane)
                    #expect(replacement.descriptor == remote)
                    #expect(!replacement.create)
                }
                if !keepLocal {
                    let replacement = try #require(plan.replacements[localPane])
                    #expect(replacement.pane != localPane && replacement.create)
                    #expect(replacement.descriptor.initialWorkingDirectory == "/tmp/current")
                }
                if !keepSSH {
                    #expect(plan.replacements[directRemote]?.create == true)
                    #expect(plan.sockets[viewer.pane] == viewer.socket)
                }
                if keepLocal && keepSSH { #expect(plan.isEmpty) }
            }
        }
    }

    @Test func retainedRemoteOutlivesAnOrdinaryLocalCarrier() throws {
        let local = UUID()
        let remote = try descriptor(local: false)
        let viewer = inline(local, descriptor: remote)
        let plan = SessionRuntimeQuitPlan(sessions: [.init(pane: local, descriptor: nil, inline: viewer)], policy: .init())
        #expect(plan.requests.isEmpty)
        #expect(plan.replacements[local]?.pane == viewer.pane)
        #expect(plan.replacements[local]?.create == false)
    }

    @Test func inlineCheckpointRestoresOnlyTheRemoteIdentityAcrossBoots() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = try descriptor(local: true)
        controller.focusedSurface = surface
        var viewer = inline(surface.id, descriptor: try descriptor(local: false))
        viewer.workingDirectory = "/srv/project"
        surface.runtimeInlineSession = viewer
        let data = try JSONEncoder().encode(TerminalWorkspaceSessionState(controller))
        #expect(data.range(of: Data("helperPID".utf8)) == nil)
        var checkpoint = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: data)
        checkpoint.restoreInlineTargets(currentBoot: viewer.bootID)
        #expect(checkpoint.paneIDs == [surface.id])
        var layoutOnly = checkpoint
        layoutOnly.remapPaneIDsForRestoreTabs()
        #expect(layoutOnly.surfaceTree.root?.panes.first?.inlineTarget == nil)
        var closed = checkpoint
        let plan = SessionRuntimeQuitPlan(sessions: [.init(surface)], policy: .init(keepSSH: false))
        closed.prepareRuntimeQuit(plan.replacements)
        closed.restoreInlineTargets(currentBoot: UUID())
        #expect(closed.paneIDs == [surface.id])
        checkpoint.restoreInlineTargets(currentBoot: UUID())
        let pane = try #require(checkpoint.surfaceTree.root?.panes.first)
        #expect(checkpoint.paneIDs == [viewer.pane])
        #expect(checkpoint.focusedSurface == viewer.pane.uuidString)
        #expect(pane.pwd == "/srv/project")
        #expect(pane.runtimeDescriptor?.connection == viewer.descriptor.connection)
        #expect(pane.inlineTarget == nil)
        var config = Ghostty.SurfaceConfiguration()
        try pane.runtimeDescriptor?.configureSavedRestore(&config, createRuntime: false)
        #expect(config.environmentVariables[SessionRuntimeDescriptor.attachExistingEnvironmentKey] == "1")
        #expect(config.environmentVariables[SessionRuntimeDescriptor.recreateIfGoneEnvironmentKey] == "")
        surface.runtimeInlineSession = nil
        var exited = TerminalWorkspaceSessionState(controller)
        exited.restoreInlineTargets(currentBoot: UUID())
        #expect(exited.paneIDs == [surface.id])
    }

    @Test func inlineSplitWithSharedLocalDirectoryRestoresEachRemoteIndependently() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let app = try #require(fixture.app.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        config.workingDirectory = "/tmp"
        let surfaces = (0..<2).map { _ in Ghostty.SurfaceView(app, baseConfig: config) }
        let tree = SplitTree<Ghostty.SurfaceView>(root: .split(.init(
            direction: .horizontal, ratio: 0.5, left: .leaf(view: surfaces[0]), right: .leaf(view: surfaces[1])
        )), zoomed: nil)
        let tab = TerminalController(fixture.app, withSurfaceTree: tree, workspaceCoordinator: fixture.coordinator)
        fixture.controllers.append(tab)
        let remote = try descriptor(local: false)
        let local = try descriptor(local: true)
        var remoteIDs: [UUID] = []
        for (index, surface) in surfaces.enumerated() {
            surface.runtimeDescriptor = local
            var viewer = inline(surface.id, descriptor: remote)
            viewer.workingDirectory = "/srv/work-\(index)"
            surface.runtimeInlineSession = viewer
            remoteIDs.append(viewer.pane)
        }
        tab.focusedSurface = surfaces[1]
        let data = try JSONEncoder().encode(TerminalWorkspaceSessionState(tab))
        var checkpoint = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: data)
        checkpoint.restoreInlineTargets(currentBoot: UUID())
        #expect(checkpoint.paneIDs == remoteIDs)
        #expect(checkpoint.focusedSurface == remoteIDs[1].uuidString)
        #expect(checkpoint.surfaceTree.root?.panes.compactMap(\.pwd) == ["/srv/work-0", "/srv/work-1"])
    }

    @Test func checkpointReplacesClosedIdentityAndUpdatesFocus() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = try descriptor(local: true)
        controller.focusedSurface = surface
        var state = TerminalWorkspaceSessionState(controller)
        let originalID = surface.id
        let plan = SessionRuntimeQuitPlan(sessions: [.init(surface)], policy: .init(keepLocal: false))
        state.prepareRuntimeQuit(plan.replacements)
        let newID = try #require(plan.replacements[originalID]?.pane)
        #expect(state.paneIDs == [newID])
        #expect(state.focusedSurface == newID.uuidString)
        let decoded = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: JSONEncoder().encode(state))
        #expect(decoded.surfaceTree.root?.panes.first?.runtimeCreateOnRestore == true)
        #expect(TerminalWorkspaceSessionState(controller).surfaceTree.root?.panes.first?.runtimeCreateOnRestore == nil)
        #expect(surface.id == originalID)
    }

    @Test func closeHelpersFinishRemoteBeforeLocalAndOnlyAcknowledgedRequestsDisappear() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("pending.json")
        let queue = SessionRuntimeCloseQueue(url: url)
        let local = SessionRuntimeCloseRequest(pane: UUID(), descriptor: try descriptor(local: true))
        let remote = SessionRuntimeCloseRequest(pane: UUID(), descriptor: try descriptor(local: false))
        try queue.enqueue([local, remote])
        var order: [Bool] = []
        var processes: [Process] = []
        await queue.finishForQuit(timeout: .milliseconds(100)) { request in
            if request.descriptor.isLocal { #expect(processes.allSatisfy { !$0.isRunning }) }
            order.append(request.descriptor.isLocal)
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-c", request == remote ? "exit 0" : "exit 1"]
            try process.run()
            processes.append(process)
            return process
        }
        #expect(order.first == false)
        #expect(order.dropFirst().allSatisfy { $0 })
        #expect(queue.requests == [local])
        #expect(SessionRuntimeCloseQueue(url: url).requests == [local])
    }

    @Test func closeDeadlineLeavesDurableIntentAndStopsItsHelper() async throws {
        let queue = SessionRuntimeCloseQueue(url: nil)
        let request = SessionRuntimeCloseRequest(pane: UUID(), descriptor: try descriptor(local: false))
        try queue.enqueue([request])
        var helper: Process?
        let clock = ContinuousClock()
        let start = clock.now
        await queue.finishForQuit(timeout: .milliseconds(50)) { _ in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sleep")
            process.arguments = ["30"]
            try process.run()
            helper = process
            return process
        }
        #expect(start.duration(to: clock.now) < .seconds(1))
        #expect(queue.requests == [request])
        try await waitForAppKit { helper?.isRunning == false }
    }

    @Test func manyClosesBoundControlProcessesAndDrainEveryRequest() async throws {
        let queue = SessionRuntimeCloseQueue(url: nil)
        let local = try descriptor(local: true)
        try queue.enqueue((0..<40).map { _ in .init(pane: UUID(), descriptor: local) })
        var helpers: [Process] = []
        var peak = 0
        await queue.finishForQuit { _ in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sleep")
            process.arguments = ["0.03"]
            try process.run()
            helpers.append(process)
            peak = max(peak, helpers.filter(\.isRunning).count)
            return process
        }
        #expect(helpers.count == 40)
        #expect(peak <= 16)
        #expect(queue.requests.isEmpty)
    }

    @Test func quitCopyReflectsBothSettingsWhileWindowCloseKeepsItsContract() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = try descriptor(local: true)
        surface.runtimeInlineSession = inline(surface.id, descriptor: try descriptor(local: false))
        let strings = SettingsStrings(language: .simplifiedChinese)
        let copy = SessionRuntimeCloseCopy(surfaces: [surface], quitPolicy: .init(keepLocal: false, keepSSH: true))
        #expect(copy.quitMessage(multipleWindows: false, strings: strings).contains("本地会话会被结束"))
        #expect(copy.quitMessage(multipleWindows: false, strings: strings).contains("SSH 会话会在远端继续"))
        let repeated = SessionRuntimeCloseCopy(surfaces: [surface, surface], quitPolicy: .init())
        let message = repeated.quitMessage(multipleWindows: true, strings: strings)
        #expect(message.contains("1 × 本地会话"))
        #expect(message.contains("1 × SSH 会话"))
        let held = SessionRuntimeCloseCopy(surfaces: [surface], quitPolicy: .init(), deferred: [surface.id])
        let pending = held.quitMessage(multipleWindows: true, strings: strings)
        #expect(!pending.contains("本地会话会在后台继续"))
        #expect(pending.contains("1 × 仅为撤销暂留"))
        #expect(pending.contains("1 × SSH 会话"))
        #expect(copy.windowMessage(allWindows: false, strings: strings).contains("持久会话会在后台继续"))
    }

    @Test func closeTabAndSplitCopyDetectsInlineAndDescriptorRuntimes() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        let en = SettingsStrings(language: .english)
        let zh = SettingsStrings(language: .simplifiedChinese)

        surface.runtimeDescriptor = nil
        surface.runtimeInlineSession = nil
        let ordinaryCopy = SessionRuntimeCloseCopy(surfaces: [surface])
        #expect(!ordinaryCopy.hasRuntimeSession)
        #expect(ordinaryCopy.tabMessage(retentionMinutes: 3, strings: en).contains("process will be killed"))

        surface.runtimeInlineSession = inline(surface.id, descriptor: try descriptor(local: false))
        let inlineCopy = SessionRuntimeCloseCopy(surfaces: [surface])
        #expect(inlineCopy.hasRuntimeSession)
        #expect(inlineCopy.hasRemoteSSH)
        #expect(inlineCopy.tabMessage(retentionMinutes: 3, strings: en).contains("Cmd+Shift+T / Cmd+Z"))
        #expect(inlineCopy.tabMessage(retentionMinutes: 3, strings: en).contains("remote SSH sessions"))
        #expect(inlineCopy.splitMessage(retentionMinutes: 3, strings: zh).contains("3 分钟"))
        #expect(inlineCopy.tabMessage(retentionMinutes: 0, strings: zh).contains("立即结束"))

        surface.runtimeInlineSession = nil
        surface.runtimeDescriptor = try descriptor(local: true)
        let localRuntimeCopy = SessionRuntimeCloseCopy(surfaces: [surface])
        #expect(localRuntimeCopy.hasRuntimeSession)
        #expect(!localRuntimeCopy.hasRemoteSSH)
        #expect(localRuntimeCopy.splitMessage(retentionMinutes: 3, strings: en).contains("3 minutes"))
        #expect(localRuntimeCopy.splitMessage(retentionMinutes: 0, strings: en).contains("process will be killed"))
    }

    @Test func rewrittenQuitCheckpointIsCompleteAndCancellationRestoresLiveIdentity() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = try descriptor(local: true)
        fixture.sessions.start(fixture.app)
        fixture.sessions.capture()
        fixture.sessions.prepareToQuit()
        let plan = SessionRuntimeQuitPlan(sessions: [.init(surface)], policy: .init(keepLocal: false))
        try fixture.sessions.prepareRuntimeQuit(plan.replacements)
        let url = fixture.directory.appendingPathComponent("state.json")
        func snapshot() throws -> TerminalWorkspaceSessionStore.Snapshot {
            try JSONDecoder().decode(TerminalWorkspaceSessionStore.Snapshot.self, from: Data(contentsOf: url))
        }
        let saved = try snapshot()
        #expect(saved.isComplete)
        let state = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: #require(saved.tabs.first?.state))
        #expect(state.paneIDs != [surface.id])
        fixture.sessions.cancelQuit()
        fixture.sessions.flush()
        let restored = try snapshot()
        #expect(restored.isComplete)
        let live = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: #require(restored.tabs.first?.state))
        #expect(live.paneIDs == [surface.id])
        #expect(live.surfaceTree.root?.panes.first?.runtimeCreateOnRestore == nil)
    }

    @Test func unconfirmedFailedLocalCreatePersistsCreateOnRestoreAndUnrecordedLocalPaneSelfHeals() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let native = try #require(app.app)
        let unavailableSSH = try descriptor(local: false)
        var createConfig = Ghostty.SurfaceConfiguration()
        try unavailableSSH.configure(&createConfig)
        let failedCreateView = Ghostty.SurfaceView(native, baseConfig: createConfig)
        #expect(failedCreateView.runtimeNeedsCreationOnRestore)
        let failedPane = TerminalWorkspaceSessionState.Pane(failedCreateView)
        #expect(failedPane.runtimeCreateOnRestore == true)

        var attachConfig = Ghostty.SurfaceConfiguration()
        try unavailableSSH.configureAttachExisting(&attachConfig)
        let failedAttachView = Ghostty.SurfaceView(native, baseConfig: attachConfig)
        #expect(failedAttachView.runtimeNeedsCreationOnRestore)
        #expect(TerminalWorkspaceSessionState.Pane(failedAttachView).runtimeCreateOnRestore == true)

        let unavailableLocal = try descriptor(local: true)
        var localCreateConfig = Ghostty.SurfaceConfiguration()
        try unavailableLocal.configure(&localCreateConfig)
        let localFallbackView = Ghostty.SurfaceView(native, baseConfig: localCreateConfig)
        #expect(localFallbackView.surface != nil)
        #expect(localFallbackView.error == nil)
        #expect(localFallbackView.runtimeDescriptor == nil)
        #expect(localFallbackView.runtimeConnectionState == nil)

        let tempHome = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let tempSupport = tempHome.appendingPathComponent("Support", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempHome) }
        let stateDir = SessionRuntimeConnections.localStateDirectory(
            for: unavailableLocal,
            applicationSupportRoot: tempSupport,
            homeDirectory: tempHome
        )
        let sessionsDir = stateDir.appendingPathComponent("sessions", isDirectory: true)
        let paneID = UUID()
        // Without any initialized local sessions directory, do not assume unrecorded.
        #expect(!SessionRuntimeConnections.shouldCreateUnrecordedLocalSessionOnRestore(
            for: unavailableLocal,
            pane: paneID,
            applicationSupportRoot: tempSupport,
            homeDirectory: tempHome,
            isRunningTests: false
        ))
        try FileManager.default.createDirectory(at: sessionsDir, withIntermediateDirectories: true)
        #expect(SessionRuntimeConnections.shouldCreateUnrecordedLocalSessionOnRestore(
            for: unavailableLocal,
            pane: paneID,
            applicationSupportRoot: tempSupport,
            homeDirectory: tempHome,
            isRunningTests: false
        ))
        let siblingSessions = stateDir
            .deletingLastPathComponent()
            .appendingPathComponent("older-revision/sessions", isDirectory: true)
        try FileManager.default.createDirectory(at: siblingSessions, withIntermediateDirectories: true)
        let marker = siblingSessions.appendingPathComponent("\(paneID.uuidString.lowercased()).created")
        try Data().write(to: marker)
        #expect(!SessionRuntimeConnections.shouldCreateUnrecordedLocalSessionOnRestore(
            for: unavailableLocal,
            pane: paneID,
            applicationSupportRoot: tempSupport,
            homeDirectory: tempHome,
            isRunningTests: false
        ))
    }
}
