import AppKit
import Combine
import Testing
import UserNotifications
@testable import Ghostty

@Suite(.serialized) @MainActor
struct AgentProgramStatusTests {
    @Test func completionNotificationsRespectSettingsAndDeduplicateStatusSources() {
        func activity(_ state: TabActivityState, message: String? = nil) -> TabActivity {
            .init(source: "codex", state: state, label: "Codex", message: message, detail: nil, progress: nil, icon: nil)
        }
        #expect(AgentActivityNotification.kind(previous: activity(.working), next: activity(.done),
            completionEnabled: true, attentionEnabled: true) == .completed)
        #expect(AgentActivityNotification.kind(previous: nil, next: activity(.done),
            completionEnabled: true, attentionEnabled: true) == nil)
        #expect(AgentActivityNotification.kind(previous: activity(.done), next: activity(.done, message: "changed"),
            completionEnabled: true, attentionEnabled: true) == nil)
        #expect(AgentActivityNotification.kind(previous: activity(.working), next: activity(.done),
            completionEnabled: false, attentionEnabled: true) == nil)
        #expect(AgentActivityNotification.kind(previous: activity(.working), next: activity(.needsAttention),
            completionEnabled: false, attentionEnabled: true) == .attention)
        #expect(AgentActivityNotification.kind(previous: activity(.working), next: activity(.needsAttention),
            completionEnabled: true, attentionEnabled: false) == nil)
        #expect(AgentActivityNotification.kind(previous: activity(.done), next: activity(.idle),
            completionEnabled: true, attentionEnabled: true) == nil)
    }

    @Test func systemNotificationPresentationIncludesListAndCustomSoundRespectsFocus() {
        #expect(OMGSystemNotifications.authorizationOptions == [.alert, .sound, .badge])
        #expect(OMGSystemNotifications.presentationOptions(shouldPresent: true) == [.banner, .list, .sound])
        #expect(OMGSystemNotifications.presentationOptions(shouldPresent: false) == [])
        #expect(OMGSystemNotifications.isAppLevelNotification([OMGSystemNotifications.appLevelKey: true]))
        #expect(!OMGSystemNotifications.isAppLevelNotification([:]))

        #expect(!AgentActivityNotification.shouldPlayCustomSound(
            appActive: true, windowIsKey: true, surfaceFocused: true, soundSettingEnabled: true
        ))
        #expect(AgentActivityNotification.shouldPlayCustomSound(
            appActive: false, windowIsKey: true, surfaceFocused: true, soundSettingEnabled: true
        ))
        #expect(AgentActivityNotification.shouldPlayCustomSound(
            appActive: true, windowIsKey: false, surfaceFocused: true, soundSettingEnabled: true
        ))
        #expect(AgentActivityNotification.shouldPlayCustomSound(
            appActive: true, windowIsKey: true, surfaceFocused: false, soundSettingEnabled: true
        ))
        #expect(!AgentActivityNotification.shouldPlayCustomSound(
            appActive: false, windowIsKey: false, surfaceFocused: false, soundSettingEnabled: false
        ))
    }

    @Test func codexNativeReportsReplaceStateAndOptionalFields() throws {
        var status = AgentProgramStatus()
        #expect(status.consume("state=idle:app=codex") == true)
        #expect(status.activity?.source == "codex")
        #expect(status.consume("state=working:app=codex:progress=50:msg=aGVsbG8=") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.progress == 0.5)
        #expect(status.activity?.message == "hello")
        #expect(status.consume("state=done:app=codex") == true)
        #expect(status.activity?.state == .done)
        #expect(status.activity?.progress == nil && status.activity?.message == nil)
        #expect(status.acknowledge() == true)
        #expect(status.activity?.state == .idle)
        #expect(status.consume("state=done:app=codex") == true)
        #expect(status.activity?.state == .idle)
        #expect(status.consume("state=blocked:app=codex:kind=question") == true)
        #expect(status.activity?.attentionKind == .question)
        #expect(status.consume("state=clear") == true)
        #expect(status.activity == nil && status.records.isEmpty)
    }

    @Test func antigravityNativeReportsSupportStatesAttentionAndAliases() {
        var status = AgentProgramStatus()
        #expect(status.consume("state=working:app=antigravity") == true)
        #expect(status.activity?.source == "antigravity" && status.activity?.state == .working)
        #expect(status.consume("state=blocked:kind=permission:app=antigravity:msg=QWx3YXlzIGFsbG93") == true)
        #expect(status.activity?.state == .needsAttention && status.activity?.attentionKind == .permission)
        #expect(status.activity?.message == "Always allow")
        #expect(status.consume("state=blocked:kind=question:app=agy:msg=V2hpY2ggb3B0aW9uPw==") == true)
        #expect(status.activity?.source == "antigravity" && status.activity?.attentionKind == .question)
        #expect(status.consume("state=done:app=jetski:msg=Q29tcGxldGVk") == true)
        #expect(status.activity?.source == "antigravity" && status.activity?.state == .done)
        #expect(status.consume("state=error:app=antigravity-cli:msg=RmFpbGVk") == true)
        #expect(status.activity?.state == .error)
        #expect(status.consume("state=idle:app=antigravity") == true)
        #expect(status.activity?.state == .idle)
    }

    @Test func malformedReportsCannotClearAnotherNamespace() {
        var status = AgentProgramStatus()
        #expect(status.consume("state=working:app=claude:id=one/child") == true)
        #expect(status.consume("state=done:app=codex:id=two") == true)
        #expect(status.consume("state=clear:id=../") == false)
        #expect(status.records.count == 2)
        #expect(status.consume("state=future:app=codex") == false)
        #expect(status.consume("state=working:app=codex:msg=AA==") == false)
        #expect(status.activity?.state == .working)
        #expect(status.consume("state=clear:id=one") == true)
        #expect(status.records.map(\.id) == ["two"])
        #expect(status.activity?.state == .done)
        for index in 0..<40 {
            #expect(status.consume("state=idle:app=codex:id=task\(index)") == true)
        }
        #expect(status.records.count == 32)
    }

    @Test func nativeStatusSurvivesLegacyHooksAndRemoteMetadata() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let connection = "omg-ssh-program-status-test"
        surface.contextSignal = .init(action: .start, id: connection,
            metadata: "type=remote;targethost=cloud;cwd=/tmp")
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=codex")
        #expect(controller.agentActivities[surface.id]?.state == .working)
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-42",
            metadata: "type=app;omg_agent=codex;omg_scope=remote;omg_state=idle")
        #expect(controller.agentActivities[surface.id]?.state == .working)
        surface.contextSignal = .init(action: .start, id: connection,
            metadata: "type=remote;targethost=cloud;cwd=/tmp")
        #expect(controller.agentActivities[surface.id]?.state == .working)
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=codex")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        let snapshot = try #require(controller.capturePaneSessionState(for: surface.id))
        #expect(snapshot.programStatus?.activity?.state == .done)
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        surface.contextSignal = .init(action: .end, id: connection, metadata: "status=0;cwd=/tmp")
        #expect(controller.agentActivities[surface.id] == nil)
    }

    @Test func actualPTYDeliversCodex7501ThroughTheCoreToTheController() async throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let script = """
        printf '\\033]7501;state=idle:app=codex\\007'
        sleep 0.1
        printf '\\033]7501;state=working:app=codex\\033\\\\'
        sleep 0.1
        printf '\\033]7501;state=done:app=codex\\007'
        sleep 15
        """
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sh -c " + Ghostty.Shell.quote(script)
        let controller = TerminalController(app, withBaseConfig: config)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        var states: [TabActivityState] = []
        let observation = controller.$agentActivities.sink {
            if let state = $0[surface.id]?.state, states.last != state { states.append(state) }
        }
        defer { observation.cancel() }
        for _ in 0..<300 where states.last != .done {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(states == [.idle, .working, .done])
        #expect(controller.agentActivities[surface.id]?.icon == SupportedAgent.codex.icon)
    }

    @Test func antigravityTier1ProgramStatusHasStrictAuthorityOverSameAgentHooks() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())

        // Startup native OSC 7501 `state=idle:app=antigravity` establishes Tier 1 ownership.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=idle:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // Same-agent Tier 2 Hook (`working`, `done`, `needsAttention`) is metadata-only
        // and MUST NOT resurface over Tier 1 `idle`.
        surface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_conversation=conv-1")
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // When Tier 1 reports `working`, same-agent Tier 2 `needsAttention` MUST NOT
        // override Tier 1 because `antigravity` natively supports OSC 7501 `blocked`.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .working)
        surface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=needsAttention;omg_attention=question;omg_conversation=conv-1")
        #expect(controller.agentActivities[surface.id]?.state == .working)

        // Native OSC 7501 `blocked` drives attention directly.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=blocked:kind=permission:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .needsAttention)
        #expect(controller.agentActivities[surface.id]?.attentionKind == .permission)

        // Native OSC 7501 `done` is NOT cross-channel-wiped by a Tier 2 `working` hook,
        // and user acknowledgement clears it back to `idle` without stale Tier 2 resurfacing.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        surface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt;omg_conversation=conv-1")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
    }

    @Test func acknowledgedRemoteCompletionStaysIdleAfterSessionRestoreAndRuntimeSnapshotReplay() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)

        // Simulate an SSH session where both OSC 3008 Hook and native OSC 7501 completed (`done`),
        // then the user cleared/acknowledged the completion before closing OMG.
        surface.contextSignal = .init(action: .start, id: "omg-ssh-ack-restore",
            metadata: "type=remote;targethost=cloud;cwd=/srv")
        surface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-77",
            metadata: "type=app;omg_agent=antigravity;omg_scope=remote;omg_state=done;omg_conversation=conv-ssh")
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=antigravity:msg=RG9uZQ==")
        #expect(controller.agentActivities[surface.id]?.state == .done)

        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus != nil)

        // Archive workspace state, apply inline->direct runtime replacement on quit, and restore.
        var archived = TerminalWorkspaceSessionState(controller)
        let replacementID = UUID()
        let remoteRuntime = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "cloud", localWorkingDirectory: "/tmp"),
            revision: "remote",
            policy: .init()
        )
        archived.prepareRuntimeQuit([
            surface.id: .init(pane: replacementID, descriptor: remoteRuntime, create: false),
        ])
        let restoredTreeState = try archived.instantiate(restoreSessions: true)
        let restoredController = TerminalController(
            app,
            withSurfaceTree: restoredTreeState.surfaceTree,
            workspaceCoordinator: coordinator
        )
        _ = restoredController.window
        defer { restoredController.window?.delegate = nil; restoredController.window?.close() }
        let restoredSurface = try #require(restoredController.surfaceTree.first)
        #expect(restoredSurface.id == replacementID)
        #expect(restoredSurface.acknowledgedAgentStatus == surface.acknowledgedAgentStatus)

        // Even if an empty outer runtime sync arrives before the remote snapshot,
        // the replayed `done` snapshot stays `.idle` instead of re-marking as `.done`.
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-77",
            metadata: "type=app;omg_agent=antigravity;omg_scope=remote;omg_state=done;omg_conversation=conv-ssh")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=antigravity:msg=RG9uZQ==")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end")
        #expect(restoredController.agentActivities[restoredSurface.id]?.state == .idle)

        // Starting a new live turn clears the persisted acknowledgement, so a subsequent
        // detached completion while OMG is closed DOES surface as `.done` on reopen.
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-77",
            metadata: "type=app;omg_agent=antigravity;omg_scope=remote;omg_state=working;omg_conversation=conv-ssh")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        #expect(restoredController.agentActivities[restoredSurface.id]?.state == .working)
        #expect(restoredSurface.acknowledgedAgentStatus == nil)

        let secondArchive = TerminalWorkspaceSessionState(restoredController)
        let secondRestoredState = try secondArchive.instantiate(restoreSessions: true)
        let secondController = TerminalController(
            app,
            withSurfaceTree: secondRestoredState.surfaceTree,
            workspaceCoordinator: coordinator
        )
        _ = secondController.window
        defer { secondController.window?.delegate = nil; secondController.window?.close() }
        let secondSurface = try #require(secondController.surfaceTree.first)
        secondSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin")
        secondSurface.contextSignal = .init(action: .start, id: "omg-agent-antigravity-77",
            metadata: "type=app;omg_agent=antigravity;omg_scope=remote;omg_state=done;omg_conversation=conv-ssh")
        secondSurface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=antigravity:msg=RG9uZQ==")
        secondSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end")
        #expect(secondController.agentActivities[secondSurface.id]?.state == .done)

        // Restore Tabs mode never carries acknowledged completion state into fresh tabs.
        let restoreTabsState = try archived.instantiate(restoreSessions: false)
        #expect(restoreTabsState.surfaceTree.first?.acknowledgedAgentStatus == nil)
    }

    @Test func preObserverSnapshotReplayAndPidHookPollingPreserveAcknowledgedIdleState() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)

        // PID-scoped hook agent (`pi`) completes under its own live node PID while the outer
        // wrapper process group has a distinct PGID.
        let pid = ProcessInfo.processInfo.processIdentifier
        let wrapperPGID: pid_t = pid == 42424 ? 42425 : 42424
        surface.contextSignal = .init(action: .start, id: "omg-agent-pi-\(pid)",
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=done")
        #expect(controller.agentActivities[surface.id]?.state == .done)

        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus != nil)

        // Foreground process polling with a different wrapper PGID or an incoming `.idle` signal
        // must NOT overwrite the PID-scoped signal or wipe `acknowledgedAgentStatus`.
        controller.applyDetectedAgent(.pi, processGroupID: Int(wrapperPGID), surfaceID: surface.id)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus != nil)

        surface.contextSignal = .init(action: .start, id: "omg-agent-pi-\(pid)",
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=idle")
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus != nil)

        // Archive workspace state and emit the replayed runtime `omg-agent-sync` batch onto
        // `restoredSurface` BEFORE `TerminalController` loads its window and subscribes.
        let archived = TerminalWorkspaceSessionState(controller)
        let restoredTreeState = try archived.instantiate(restoreSessions: true)
        let restoredSurface = try #require(restoredTreeState.surfaceTree.first)
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-pi-\(pid)",
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=done")
        restoredSurface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end")

        let restoredController = TerminalController(
            app,
            withSurfaceTree: restoredTreeState.surfaceTree,
            workspaceCoordinator: coordinator
        )
        _ = restoredController.window
        defer { restoredController.window?.delegate = nil; restoredController.window?.close() }
        #expect(restoredController.agentActivities[restoredSurface.id]?.state == .idle)
        #expect(restoredSurface.acknowledgedAgentStatus != nil)
    }

    @Test func subRecordsInheritAppIdentityAndPrioritizeBlockedOverWorking() {
        var status = AgentProgramStatus()
        #expect(status.consume("state=working:app=codex:id=main") == true)
        // Sub-record without `app=` inherits `codex` from parent `main` and outranks `working`.
        #expect(status.consume("state=blocked:kind=permission:id=main/approval:msg=QWxsb3c=") == true)
        #expect(status.activity?.source == "codex")
        #expect(status.activity?.state == .needsAttention)
        #expect(status.activity?.attentionKind == .permission)
        #expect(status.activity?.message == "Allow")

        // Parent heartbeat `working` must not mask child `blocked`.
        #expect(status.consume("state=working:app=codex:id=main") == true)
        #expect(status.activity?.state == .needsAttention)

        // Clearing child `main/approval` restores parent `working`.
        #expect(status.consume("state=clear:id=main/approval") == true)
        #expect(status.activity?.state == .working)

        // Pane fallback agent resolves `app=` when a sub-record arrives before any explicit `app=`.
        var fallbackStatus = AgentProgramStatus()
        #expect(fallbackStatus.consume("state=blocked:kind=question:id=prompt", fallbackAgent: .claude) == true)
        #expect(fallbackStatus.activity?.source == "claude")
        #expect(fallbackStatus.activity?.state == .needsAttention)
        #expect(fallbackStatus.activity?.attentionKind == .question)

        // New foreground working turn supersedes unacknowledged prior-turn `done`.
        var multiTurn = AgentProgramStatus()
        #expect(multiTurn.consume("state=done:app=codex:id=turn1") == true)
        #expect(multiTurn.activity?.state == .done)
        #expect(multiTurn.consume("state=working:app=codex:id=turn2") == true)
        #expect(multiTurn.activity?.state == .working)
        #expect(multiTurn.consume("state=idle:app=codex:id=turn2") == true)
        #expect(multiTurn.activity?.state == .idle)
    }

    @Test func hookAttentionSurfacesOverGenericProgramWorkingAndPassiveEventsDoNotAcknowledge() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())

        // For an agent without native OSC 7501 `blocked` support (`codex`), generic OSC 7501
        // `working` still allows an explicit Tier 2 Hook `needsAttention` for the same agent.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=codex")
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-\(pgid)",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=needsAttention;omg_attention=permission")
        #expect(controller.agentActivities[surface.id]?.state == .needsAttention)
        #expect(controller.agentActivities[surface.id]?.attentionKind == .permission)

        // Tier 1 `done` is NOT wiped by a Tier 2 Hook `working` signal; clear Tier 1 before
        // testing pure Hook completion acknowledgement timing below.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=codex")
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-\(pgid)",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=clear")

        // Sub-150ms / pre-arrival passive events must NOT wipe a fresh `done` badge.
        let beforeDone = ProcessInfo.processInfo.systemUptime
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-\(pgid)",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=done")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface, eventTimestamp: beforeDone - 0.5)
        #expect(controller.agentActivities[surface.id]?.state == .done)
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface, eventTimestamp: beforeDone + 0.05)
        #expect(controller.agentActivities[surface.id]?.state == .done)

        // Intentional interaction after arrival cleanly acknowledges `done -> idle`.
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface, eventTimestamp: ProcessInfo.processInfo.systemUptime + 0.25)
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // Synthetic AppKit/Accessibility events with `eventTimestamp == 0` normalize to `systemUptime`
        // rather than being permanently blocked by `0 < arrived + 0.15`.
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-\(pgid)",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt")
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-\(pgid)",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=done")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        Thread.sleep(forTimeInterval: 0.17)
        controller.acknowledgeTerminalAgentStateFromUserInput(on: surface, eventTimestamp: 0)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
    }

    @Test func claudeCodeNativeStatusClearAndAgentPreservation() throws {
        #expect(AgentProgramStatus.resolveAgent("claude-code") == .claude)
        #expect(AgentProgramStatus.resolveAgent("Claude Code") == .claude)
        #expect(AgentProgramStatus.resolveAgent("CLAUDE-CODE") == .claude)

        // Empty status with no app and no fallback must not insert a zombie nil-agent record.
        var empty = AgentProgramStatus()
        #expect(empty.consume("state=idle") == false)
        #expect(empty.records.isEmpty)
        #expect(empty.consume("state=working:app=unknown-non-agent") == false)
        #expect(empty.records.isEmpty)

        // Resolved `app=claude-code` is preserved across subsequent app-less updates and
        // is never clobbered by an unrecognized `app=` token.
        var status = AgentProgramStatus()
        #expect(status.consume("state=idle:app=claude-code") == true)
        #expect(status.activity?.source == "claude")
        #expect(status.activity?.state == .idle)
        #expect(status.activity?.icon == SupportedAgent.claude.icon)

        #expect(status.consume("state=working") == true)
        #expect(status.activity?.source == "claude")
        #expect(status.activity?.state == .working)

        #expect(status.consume("state=working:app=unknown-non-agent") == false)
        #expect(status.activity?.source == "claude")
        #expect(status.activity?.state == .working)

        #expect(status.consume("state=clear") == true)
        #expect(status.records.isEmpty)
        #expect(status.activity == nil)

        // Controller integration: `state=clear` removes `agentProgramStatuses[surface.id]`
        // so Tier 3 title spinner detection is never permanently locked out.
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)

        // Establish a non-typed local Claude context (Tier 3 eligible).
        controller.applyDetectedAgent(.claude, processGroupID: Int(getpgrp()), surfaceID: surface.id)
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // Native OSC 7501 `app=claude-code` takes Tier 1 ownership, then `state=clear` releases it.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=claude-code")
        #expect(controller.agentActivities[surface.id]?.source == "claude")
        #expect(controller.agentActivities[surface.id]?.state == .working)

        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=clear")
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // Tier 3 title spinner immediately works again because `agentProgramStatuses` was cleared.
        controller.updateAgentTitleActivity("◐ Claude Code", for: surface.id)
        #expect(controller.agentActivities[surface.id]?.state == .working)
    }

    @Test func claudeStopFailureErrorSurfacesOverNativeOSC7501WorkingAndIdle() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pid = ProcessInfo.processInfo.processIdentifier

        // 1. OSC 7501 working -> StopFailure error -> OSC 7501 idle -> acknowledge -> idle.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=claude-code"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-claude-\(pid)",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pid;omg_state=error;omg_conversation=conv-err-1"
        )
        #expect(controller.agentActivities[surface.id]?.state == .error)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=idle:app=claude-code"
        )
        // Tier 1 `idle` must NOT swallow unacknowledged Tier 2 `StopFailure` `error`!
        #expect(controller.agentActivities[surface.id]?.state == .error)

        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // 2. OSC 7501 working -> StopFailure error -> OSC 7501 idle -> next working turn -> working.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=claude-code"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-claude-\(pid)",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pid;omg_state=error;omg_conversation=conv-err-1"
        )
        #expect(controller.agentActivities[surface.id]?.state == .error)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=idle:app=claude-code"
        )
        #expect(controller.agentActivities[surface.id]?.state == .error)

        // Next turn `OSC 7501 state=working` acknowledges prior reducer `error` and resumes `working`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=claude-code"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
    }

    @Test func osc7501ChildRecordMapsToBackgroundAndPreservesRootDone() {
        var status = AgentProgramStatus()
        #expect(status.consume("state=working:app=claude-code") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.phase == nil)

        // Child task under root is background working, so foreground root still wins.
        #expect(status.consume("state=working:app=claude-code:id=bg_1") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.phase == nil)

        // Root completes: child task surfaces as background working (purple).
        #expect(status.consume("state=done:app=claude-code") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.phase == .background)

        // Second child arrives while root is done: must not wipe root `done`.
        #expect(status.consume("state=working:app=claude-code:id=bg_2") == true)
        #expect(status.consume("state=clear:id=bg_1") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.phase == .background)

        // Clearing all children restores root `done`.
        #expect(status.consume("state=clear:id=bg_2") == true)
        #expect(status.activity?.state == .done)
        #expect(status.activity?.phase == nil)
    }

    @Test func tier2BackgroundWorkSurfacesOverTier1DoneIdleAndWaitingRoot() {
        func makeActivity(
            source: String,
            state: TabActivityState,
            phase: TabActivityPhase? = nil
        ) -> TabActivity {
            TabActivity(
                source: source,
                state: state,
                phase: phase,
                label: nil,
                message: nil,
                detail: nil,
                progress: nil,
                icon: nil
            )
        }

        // 1. Codex: Tier 1 `done` / `idle` yields to same-agent Tier 2 background subagent.
        let codexDone = makeActivity(source: "codex", state: .done)
        let codexIdle = makeActivity(source: "codex", state: .idle)
        let codexBg = makeActivity(source: "codex", state: .working, phase: .background)
        let overDone = AgentProgramStatus.preferredActivity(program: codexDone, fallback: codexBg)
        #expect(overDone?.state == .working)
        #expect(overDone?.phase == .background)
        let overIdle = AgentProgramStatus.preferredActivity(program: codexIdle, fallback: codexBg)
        #expect(overIdle?.state == .working)
        #expect(overIdle?.phase == .background)

        // Codex manifest registers SubagentStart and SubagentStop hooks.
        let codexEvents = Set(SupportedAgent.codex.definition.hook.events.map(\.name))
        #expect(codexEvents.contains("SubagentStart"))
        #expect(codexEvents.contains("SubagentStop"))

        // 2. Antigravity: Tier 1 root stays `working` while waiting for background subagent,
        //    whereas Tier 2 root Hook already stopped (`done`) and child Hook is `working(.background)`.
        var reducer = AgentContextSignalReducer()
        let agyWorking = makeActivity(source: "antigravity", state: .working)
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt"
        ))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=child-1;omg_phase=background"
        ))
        #expect(reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == false)
        let whileRootActive = AgentProgramStatus.preferredActivity(
            program: agyWorking,
            fallback: reducer.currentActivity,
            hasStoppedRootHook: reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity")
        )
        #expect(whileRootActive?.state == .working)
        #expect(whileRootActive?.phase == nil)

        // Root Stop arrives (`done`) while child subagent is still running.
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        ))
        #expect(reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == true)
        let whileWaitingBg = AgentProgramStatus.preferredActivity(
            program: agyWorking,
            fallback: reducer.currentActivity,
            hasStoppedRootHook: reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity")
        )
        #expect(whileWaitingBg?.state == .working)
        #expect(whileWaitingBg?.phase == .background)

        // New user prompt on root immediately restores foreground working.
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt"
        ))
        #expect(reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == false)
        let resumedFg = AgentProgramStatus.preferredActivity(
            program: agyWorking,
            fallback: reducer.currentActivity,
            hasStoppedRootHook: reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity")
        )
        #expect(resumedFg?.state == .working)
        #expect(resumedFg?.phase == nil)

        // 3. Antigravity root `Stop(fullyIdle: false)` emits root `done` + `_bg` background sentinel,
        //    which surfaces purple even without any child subagent hook arriving yet, and clears on
        //    root `PreInvocation` or `Stop(fullyIdle: true)`.
        var bgReducer = AgentContextSignalReducer()
        _ = bgReducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        ))
        _ = bgReducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        ))
        #expect(bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == true)
        #expect(bgReducer.hasExplicitBackgroundWork(forSource: "antigravity") == false)
        let bgFromFullyIdleFalse = AgentProgramStatus.preferredActivity(
            program: agyWorking,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity"),
            allowsBackgroundOverTerminal: bgReducer.hasExplicitBackgroundWork(forSource: "antigravity")
        )
        #expect(bgFromFullyIdleFalse?.state == .working)
        #expect(bgFromFullyIdleFalse?.phase == .background)

        // Synthetic `_bg` sentinel must NEVER override Tier 1 `done` or `idle` (e.g. when a
        // swarm monitor finishes without re-waking the root conversation).
        let agyDone = makeActivity(source: "antigravity", state: .done)
        let agyIdle = makeActivity(source: "antigravity", state: .idle)
        let doneWithStaleSentinel = AgentProgramStatus.preferredActivity(
            program: agyDone,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity"),
            allowsBackgroundOverTerminal: bgReducer.hasExplicitBackgroundWork(forSource: "antigravity")
        )
        #expect(doneWithStaleSentinel?.state == .done)
        #expect(doneWithStaleSentinel?.phase == nil)
        let idleWithStaleSentinel = AgentProgramStatus.preferredActivity(
            program: agyIdle,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity"),
            allowsBackgroundOverTerminal: bgReducer.hasExplicitBackgroundWork(forSource: "antigravity")
        )
        #expect(idleWithStaleSentinel?.state == .idle)
        #expect(idleWithStaleSentinel?.phase == nil)

        // Explicit clearing on Tier 1 terminal/idle drops `_bg` while preserving root state.
        #expect(bgReducer.clearSyntheticBackgroundSentinel(forSource: "antigravity") == true)
        #expect(bgReducer.clearSyntheticBackgroundSentinel(forSource: "antigravity") == false)
        #expect(bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == false)
        #expect(bgReducer.currentActivity?.state == .done)

        // For Antigravity (`nativeOSC7501TracksBackground == true`), even an orphaned named
        // subagent context (e.g. a killed swarm worker that never emitted `Stop`) must NOT
        // override Tier 1 `done`/`idle`, while still surfacing purple when Tier 1 is `working`.
        _ = bgReducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-killed;omg_phase=background"
        ))
        #expect(bgReducer.hasExplicitBackgroundWork(forSource: "antigravity") == true)
        let killedWorkerWhileWorking = AgentProgramStatus.preferredActivity(
            program: agyWorking,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity"),
            allowsBackgroundOverTerminal: bgReducer.hasExplicitBackgroundWork(forSource: "antigravity")
        )
        #expect(killedWorkerWhileWorking?.state == .working)
        #expect(killedWorkerWhileWorking?.phase == .background)
        let killedWorkerOverIdle = AgentProgramStatus.preferredActivity(
            program: agyIdle,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity"),
            allowsBackgroundOverTerminal: bgReducer.hasExplicitBackgroundWork(forSource: "antigravity")
        )
        #expect(killedWorkerOverIdle?.state == .idle)
        #expect(killedWorkerOverIdle?.phase == nil)
        #expect(bgReducer.clearBackgroundContexts(forSource: "antigravity") == true)
        #expect(bgReducer.hasExplicitBackgroundWork(forSource: "antigravity") == false)

        // Contrast: for agents whose Tier 1 does not track background subagents (e.g. Claude),
        // named background subagent contexts still surface over Tier 1 `done`/`idle`.
        var claudeReducer = AgentContextSignalReducer()
        _ = claudeReducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-9001",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-named;omg_phase=background"
        ))
        let claudeIdle = makeActivity(source: "claude", state: .idle)
        let namedOverIdle = AgentProgramStatus.preferredActivity(
            program: claudeIdle,
            fallback: claudeReducer.currentActivity,
            hasStoppedRootHook: claudeReducer.hasStoppedRootWithBackgroundWork(forSource: "claude"),
            allowsBackgroundOverTerminal: claudeReducer.hasExplicitBackgroundWork(forSource: "claude")
        )
        #expect(namedOverIdle?.state == .working)
        #expect(namedOverIdle?.phase == .background)

        // Clearing `_bg` on root `Stop(fullyIdle: true)` restores root `done`.
        _ = bgReducer.consume(.init(
            action: .end,
            id: "omg-agent-antigravity-4242",
            metadata: "omg_context=_bg"
        ))
        _ = bgReducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        ))
        #expect(bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == false)
        let finishedRoot = AgentProgramStatus.preferredActivity(
            program: agyDone,
            fallback: bgReducer.currentActivity,
            hasStoppedRootHook: bgReducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity")
        )
        #expect(finishedRoot?.state == .done)
        #expect(finishedRoot?.phase == nil)
    }

    @Test func runtimeSnapshotMatchingPersistedAckResyncsRuntimeAcknowledgement() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pid = ProcessInfo.processInfo.processIdentifier

        var ackCalls = 0
        controller.onAcknowledgeRuntimeActivityForTesting = { id in
            if id == surface.id { ackCalls += 1 }
        }

        // 1. Live `done` acknowledged by user sets `acknowledgedAgentStatus` and calls runtime ack.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(ackCalls == 1)
        #expect(surface.acknowledgedAgentStatus?.program != nil)

        // 2. If a replayed `'G'` (`omg-agent-sync`) snapshot still carries `state=done`
        //    (for example after an `'O'`/`'G'` revision race), matching `acknowledgedAgentStatus`
        //    keeps the pane `.idle` AND re-syncs runtime acknowledgement to clear `omgd`.
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin;mode=live")
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end;mode=live")
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(ackCalls == 2)

        // 3. When OSC 7501 transitions `done -> idle` with a stale Tier 2 hook `done`,
        //    clearing the Tier 2 reducer also syncs runtime acknowledgement to `omgd`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        let callsBeforeSelfIdle = ackCalls
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=idle:app=antigravity"
        )
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(ackCalls == callsBeforeSelfIdle + 1)
    }

    @Test func acknowledgingInlineSSHSessionDispatchesRemoteAckOnlyWhenLiveInThisBoot() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)

        var localAckCount = 0
        var inlineAcks: [(URL, UUID)] = []
        controller.onAcknowledgeRuntimeActivityForTesting = { id in
            if id == surface.id { localAckCount += 1 }
        }
        controller.onAcknowledgeInlineActivityForTesting = { socket, pane in
            inlineAcks.append((socket, pane))
        }

        let remoteDescriptor = SessionRuntimeDescriptor(
            connection: try GitSSHConnection(destination: "devbox", options: [], localWorkingDirectory: "/tmp"),
            revision: "rev-test",
            policy: .init()
        )
        let remotePane = UUID()
        let relaySocket = URL(fileURLWithPath: "/tmp/inline-ack-\(UUID().uuidString).sock")
        surface.runtimeInlineSession = SessionRuntimeInlineSession(
            descriptor: remoteDescriptor,
            pane: remotePane,
            connectionID: "omg-ssh-inline-ack",
            socket: relaySocket,
            helperPID: ProcessInfo.processInfo.processIdentifier,
            bootID: try #require(SessionRuntimeInlineSession.currentBootID)
        )

        // 1. Live inline SSH session: dismissing `done` dispatches both local and inline relay acks.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(localAckCount == 1)
        #expect(inlineAcks.count == 1)
        #expect(inlineAcks.first?.0 == relaySocket)
        #expect(inlineAcks.first?.1 == remotePane)

        // 2. Stale inline session from a previous boot: local ack runs, inline relay ack is skipped.
        surface.runtimeInlineSession = SessionRuntimeInlineSession(
            descriptor: remoteDescriptor,
            pane: remotePane,
            connectionID: "omg-ssh-inline-ack",
            socket: relaySocket,
            helperPID: ProcessInfo.processInfo.processIdentifier,
            bootID: UUID()
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(localAckCount == 2)
        #expect(inlineAcks.count == 1)
    }

    @Test func osc7501ClearDoneReplayPreservesAcknowledgementInModel() {
        // 1. Acknowledged `done` survives `state=clear` -> `state=done` replay (e.g. Pi Ctrl+G / Ctrl+Z).
        var status = AgentProgramStatus()
        #expect(status.consume("state=done:app=pi:msg=RG9uZQ==") == true)
        #expect(status.activity?.state == .done)
        #expect(status.acknowledge() == true)
        #expect(status.activity?.state == .idle)

        #expect(status.consume("state=clear") == true)
        #expect(status.records.isEmpty)
        #expect(status.activity == nil)
        #expect(status.preservedAcknowledgedRecord == .init(
            id: "",
            agent: "pi",
            state: .done,
            message: "Done"
        ))

        // Replayed identical fingerprint stays acknowledged (`.idle`).
        #expect(status.consume("state=done:app=pi:msg=RG9uZQ==") == true)
        #expect(status.activity?.state == .idle)
        #expect(status.hasAcknowledgedTerminalRecord == true)

        // Second `clear` -> `done` cycle also stays acknowledged.
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=done:app=pi:msg=RG9uZQ==") == true)
        #expect(status.activity?.state == .idle)

        // 2. Background working after `clear` does not discard the preserved fingerprint.
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=working:app=pi:id=bg_1:phase=background") == true)
        #expect(status.activity?.state == .working)
        #expect(status.activity?.phase == .background)
        #expect(status.consume("state=done:app=pi:msg=RG9uZQ==") == true)
        #expect(status.consume("state=clear:id=bg_1") == true)
        #expect(status.activity?.state == .idle)

        // 3. Different message after `clear` notifies normally.
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=done:app=pi:msg=TmV3") == true)
        #expect(status.activity?.state == .done)
        #expect(status.activity?.message == "New")

        // 4. Different terminal state (`error` instead of `done`) after `clear` notifies normally.
        #expect(status.acknowledge() == true)
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=error:app=pi:msg=TmV3") == true)
        #expect(status.activity?.state == .error)

        // 5. Acknowledged `error` also survives `clear` -> `error` replay.
        #expect(status.acknowledge() == true)
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=error:app=pi:msg=TmV3") == true)
        #expect(status.activity?.state == .idle)

        // 6. New foreground `working` turn clears the preserved fingerprint so the next `done` notifies.
        #expect(status.consume("state=clear") == true)
        #expect(status.consume("state=working:app=pi") == true)
        #expect(status.preservedAcknowledgedRecord == nil)
        #expect(status.consume("state=error:app=pi:msg=TmV3") == true)
        #expect(status.activity?.state == .error)
    }

    @Test func piClearDoneReplayDoesNotRetriggerDoneInController() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)

        // 1. Pi finishes a turn and the user acknowledges it.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=pi"
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus?.program == .init(
            id: "",
            agent: "pi",
            state: .done,
            message: nil
        ))

        // 2. Runtime `omg-agent-sync` echoing acknowledged `state=idle` preserves `ack.program`.
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin;mode=live")
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=idle:app=pi"
        )
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end;mode=live")
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus?.program != nil)

        // 3. Opening QuickInput sends Ctrl+G -> Pi emits `state=clear` then re-emits `state=done`.
        //    OMG must stay `.idle` instead of falsely re-triggering `.done`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=clear"
        )
        #expect(controller.agentProgramStatuses[surface.id] == nil)
        #expect(surface.acknowledgedAgentStatus?.program != nil)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=pi"
        )
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(surface.acknowledgedAgentStatus?.program != nil)

        // 4. A second `clear` -> `done` cycle (second Ctrl+G) also stays `.idle`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=clear"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=pi"
        )
        #expect(controller.agentActivities[surface.id]?.state == .idle)

        // 5. Starting a new foreground `working` turn clears `ack.program`, so the next `done` notifies.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=pi"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(surface.acknowledgedAgentStatus?.program == nil)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=pi"
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)

        // 6. Switching to a different message after `clear` notifies normally.
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=clear"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=pi:msg=RG9uZTI="
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)
        #expect(controller.agentActivities[surface.id]?.message == "Done2")
    }

    @Test func nativeOSC7501TracksBackgroundManifestCapability() {
        #expect(SupportedAgent.antigravity.definition.nativeOSC7501TracksBackground == true)
        #expect(SupportedAgent.claude.definition.nativeOSC7501TracksBackground == false)
        #expect(SupportedAgent.codex.definition.nativeOSC7501TracksBackground == false)
    }

    @Test func wildcardContextEndClearsOnlySameAgentSubContexts() {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        ))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        ))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-killed;omg_phase=background"
        ))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-9001",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=claude-sub;omg_phase=background"
        ))

        // `claude-sub` was added last with equal priority, so it remains `currentRecord`
        // and the wildcard clear returns `nil` while still purging Antigravity's sub-contexts.
        let update = reducer.consume(.init(
            action: .end,
            id: "omg-agent-antigravity-4242",
            metadata: "omg_context=*"
        ))
        #expect(update == nil)
        #expect(reducer.hasExplicitBackgroundWork(forSource: "antigravity") == false)
        #expect(reducer.hasStoppedRootWithBackgroundWork(forSource: "antigravity") == false)
        #expect(reducer.hasExplicitBackgroundWork(forSource: "claude") == true)

        // Percent-encoded `%2A` also triggers wildcard clear while keeping root record;
        // here `sub-2` is top `currentRecord`, so clearing it returns `.set` back to `claude-sub`.
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-antigravity-4242",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-2;omg_phase=background"
        ))
        #expect(reducer.hasExplicitBackgroundWork(forSource: "antigravity") == true)
        let encodedUpdate = reducer.consume(.init(
            action: .end,
            id: "omg-agent-antigravity-4242",
            metadata: "omg_context=%2A"
        ))
        guard case .set(let afterEncodedClear) = encodedUpdate else {
            Issue.record("Expected %2A wildcard clear to return .set(claude-sub)")
            return
        }
        #expect(afterEncodedClear.source == "claude")
        #expect(afterEncodedClear.phase == .background)
        #expect(reducer.hasExplicitBackgroundWork(forSource: "antigravity") == false)

        // Removing Claude's sub-context reveals Antigravity's preserved root `done`.
        _ = reducer.consume(.init(
            action: .end,
            id: "omg-agent-claude-9001",
            metadata: "omg_context=claude-sub"
        ))
        #expect(reducer.currentActivity?.source == "antigravity")
        #expect(reducer.currentActivity?.state == .done)
    }

    @Test func snapshotReplayPurgesOrphanedBackgroundSoNextWorkingDoesNotFlashPurple() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())

        // Replay a snapshot containing root `done`, an orphaned named subagent, `_bg`,
        // and Tier 1 `done` for Antigravity.
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin;mode=live")
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-orphan;omg_phase=background"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end;mode=live")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        // Starting the next turn via OSC 7501 `working` must NOT flash purple.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)
    }

    @Test func lateBackgroundHookIgnoredOverTier1DoneIdleAndStateClearPurgesZombies() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        controller.agentBackgroundPhaseDebounceInterval = 0
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())

        // Establish Tier 1 `done` with root hook `done`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=done:app=antigravity"
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)

        // Late Tier 2 background `working` signals (named subagent and `_bg`) arriving over
        // Tier 1 `done` must be dropped so they cannot flash purple on the next turn.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-late;omg_phase=background"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        // Same drop behavior over Tier 1 `idle`.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=idle:app=antigravity"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-late-idle;omg_phase=background"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        // Tier 1 `state=clear` must purge background contexts so it never unmasks a zombie.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-zombie;omg_phase=background"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == .background)
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=clear"
        )
        #expect(controller.agentActivities[surface.id]?.state == .done)
        #expect(controller.agentActivities[surface.id]?.phase == nil)
    }

    @Test func backgroundPhaseDebounceSuppressesTransientFlashAndPromotesSustainedBackground() async throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        controller.agentBackgroundPhaseDebounceInterval = 0.08
        _ = controller.window
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())

        // 1. Start foreground working, then briefly receive Stop(fullyIdle: false)
        //    followed immediately by PreInvocation wakeup: must never flash purple.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-program-status",
            metadata: "state=working:app=antigravity"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        surface.contextSignal = .init(
            action: .end,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "omg_context=_bg"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt"
        )
        try await Task.sleep(nanoseconds: 140_000_000)
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)

        // 2. Sustained Stop(fullyIdle: false) promotes to `.background` after debounce elapses.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=_bg;omg_phase=background"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == nil)
        try await Task.sleep(nanoseconds: 140_000_000)
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == .background)

        // 3. Once in `.background`, further updates stay `.background` immediately without reverting.
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-antigravity-\(pgid)",
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-1;omg_phase=background"
        )
        #expect(controller.agentActivities[surface.id]?.state == .working)
        #expect(controller.agentActivities[surface.id]?.phase == .background)
    }
}
