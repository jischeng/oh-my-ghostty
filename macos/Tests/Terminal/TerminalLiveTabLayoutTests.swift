import AppKit
import Combine
import SwiftUI
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct TerminalLiveTabLayoutTests {
    @Test func parkedTabChromeIgnoresGlobalChangesAndRefreshesWhenReactivated() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        source.showWindow(nil)
        let sourceWindow = try #require(source.window)
        let sourceChrome = try #require((sourceWindow as? TerminalWindow)?.omgTabChrome)
        let activeID = fixture.store.defaultID
        let target = try #require(fixture.coordinator.createWorkspace(
            name: "Chrome notification target", symbol: "house", color: "blue", from: source
        ))
        try await Task.sleep(for: .milliseconds(120))
        #expect(source.workspacePresentationIsParked)
        #expect(!source.isSelectedForTabLayout)
        #expect(target.isSelectedForTabLayout)
        let parkedRefreshCount = sourceChrome.refreshCount
        for _ in 0..<5 {
            fixture.store.updatePresentation(for: target.workspaceID) { $0.inspectorWidth += 1 }
        }
        try await Task.sleep(for: .milliseconds(80))
        #expect(sourceChrome.refreshCount == parkedRefreshCount)
        _ = fixture.coordinator.switchWorkspace(to: activeID, from: target)
        try await Task.sleep(for: .milliseconds(120))
        #expect(!source.workspacePresentationIsParked)
        #expect(source.isSelectedForTabLayout)
        #expect(!target.isSelectedForTabLayout)
        #expect(sourceChrome.refreshCount > parkedRefreshCount)
        #expect(sourceChrome.refreshCount < parkedRefreshCount + 6)
    }

    @Test func nativeTabCreationTimingsInBothDirections() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        source.showWindow(nil)
        for mode in [Ghostty.Config.MacOSTabLayout.vertical, .horizontal] {
            fixture.coordinator.requestTabLayout(mode, from: source)
            try await Task.sleep(for: .milliseconds(100))
            let clock = ContinuousClock()
            var durations: [Duration] = []
            var readyDurations: [Duration] = []
            for _ in 0..<3 {
                var config = Ghostty.SurfaceConfiguration()
                config.command = "/bin/sleep 60"
                let start = clock.now
                let added = try #require(TerminalController.newTab(fixture.app, from: source.window, withBaseConfig: config))
                durations.append(start.duration(to: clock.now))
                fixture.controllers.append(added)
                func ready() -> Bool {
                    guard let window = added.window else { return false }
                    return window.tabGroup?.selectedWindow === window &&
                        added.focusedSurface?.window === window &&
                        (mode != .vertical || added.tabLayoutState.sidebarHost.liveView?.window === window)
                }
                for _ in 0..<400 {
                    if ready() { break }
                    try await Task.sleep(for: .milliseconds(5))
                }
                readyDurations.append(start.duration(to: clock.now))
                #expect(ready())
                #expect(added.tabLayout == mode)
                #expect(added.window?.tabGroup === source.window?.tabGroup)
            }
            print("Native tab creation \(mode): \(durations)")
            print("Native tab mounted \(mode): \(readyDurations)")
            #expect(durations.allSatisfy { $0 < .seconds(2) })
        }
    }

    @Test func tabChromeSettlesAfterCreationAndRepeatedDirectionChanges() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        source.showWindow(nil)
        let second = try fixture.tab(parent: source)
        let window = try #require(source.window as? TerminalWindow)
        let other = try #require(second.window as? TerminalWindow)
        for mode in [Ghostty.Config.MacOSTabLayout.horizontal, .vertical, .horizontal, .vertical] {
            fixture.coordinator.requestTabLayout(mode, from: source)
            window.makeKeyAndOrderFront(nil)
            try await Task.sleep(for: .milliseconds(200))
            #expect(window.nativeTabStripIsVisible == (mode == .horizontal))
            other.makeKeyAndOrderFront(nil)
            try await Task.sleep(for: .milliseconds(200))
            #expect(other.nativeTabStripIsVisible == (mode == .horizontal))
        }
        let chrome = try #require(other.omgTabChrome)
        try await Task.sleep(for: .milliseconds(300))
        let refreshes = chrome.refreshCount
        let toggles = chrome.visibilityChangeCount
        var cpuStart = timespec()
        clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &cpuStart)
        try await Task.sleep(for: .milliseconds(300))
        var cpuEnd = timespec()
        clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &cpuEnd)
        let cpuSeconds = Double(cpuEnd.tv_sec - cpuStart.tv_sec) + Double(cpuEnd.tv_nsec - cpuStart.tv_nsec) / 1_000_000_000
        print("Tab chrome idle: \(chrome.refreshCount - refreshes) refreshes, \(chrome.visibilityChangeCount - toggles) toggles, \(cpuSeconds)s CPU / 0.3s")
        #expect(chrome.refreshCount - refreshes < 5)
        #expect(chrome.visibilityChangeCount == toggles)
        #expect(other.titlebarSeparatorStyle == .none)
    }

    @Test func nativeShortcutLabelsFollowReorderingWithoutListeningToEveryView() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let first = try fixture.tab(tabLayout: .horizontal)
        first.showWindow(nil)
        let second = try fixture.tab(parent: first, tabLayout: .horizontal)
        let third = try fixture.tab(parent: second, tabLayout: .horizontal)
        let window = try #require(first.window as? TerminalWindow)
        let group = try #require(window.tabGroup)
        func shortcutsMatchOrder() -> Bool {
            group.windows.enumerated().allSatisfy { index, member in
                (member as? TerminalWindow)?.keyEquivalent == (first.tabShortcutLabel(for: index + 1) ?? "")
            }
        }
        try await waitForAppKit { group.windows.count == 3 && shortcutsMatchOrder() }
        let unrelated = NSView()
        window.keyEquivalent = "sentinel"
        NotificationCenter.default.post(name: NSView.frameDidChangeNotification, object: unrelated)
        #expect(window.keyEquivalent == "sentinel")
        let accessory = try #require(window.tab.accessoryView)
        NotificationCenter.default.post(name: NSView.frameDidChangeNotification, object: accessory)
        try await waitForAppKit { shortcutsMatchOrder() }
        try #require(first.reorderTab(third, toInsertionIndex: 0))
        try await waitForAppKit { group.windows.first === third.window && shortcutsMatchOrder() }
        fixture.coordinator.requestTabLayout(.vertical, from: first)
        try await waitForAppKit { first.tabLayout == .vertical && window.tab.accessoryView == nil }
        window.keyEquivalent = "detached"
        first.relabelTabs()
        #expect(window.keyEquivalent == "detached")
        fixture.coordinator.requestTabLayout(.horizontal, from: first)
        try await waitForAppKit { window.tab.accessoryView === accessory && shortcutsMatchOrder() }
    }

    @Test func nativeTabAccessoriesAreDetachedAndRestoredAcrossLayoutChanges() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let first = try fixture.tab()
        first.showWindow(nil)
        let second = try fixture.tab(parent: first)
        let other = try #require(fixture.coordinator.createWorkspace(
            name: "Accessory retention", symbol: "briefcase", color: "blue", from: first
        ))
        try await Task.sleep(for: .milliseconds(120))
        #expect(first.workspacePresentationIsParked)
        #expect(second.workspacePresentationIsParked)

        fixture.coordinator.requestTabLayout(.horizontal, from: other)
        try await Task.sleep(for: .milliseconds(120))

        let controllers = [first, second, other]
        let windows = try controllers.map { try #require($0.window as? TerminalWindow) }
        let originalAccessories = try windows.map { try #require($0.tab.accessoryView as? NSStackView) }
        let originalContents = originalAccessories.map {
            $0.arrangedSubviews.map(ObjectIdentifier.init)
        }
        #expect(originalAccessories.allSatisfy {
            $0.arrangedSubviews.contains { $0 is NativeTabIconView } &&
                $0.arrangedSubviews.contains { $0 is NSImageView }
        })

        let allWindowIDs = Set(windows.map(ObjectIdentifier.init))
        let otherWindowID = ObjectIdentifier(windows[2])

        for mode in [Ghostty.Config.MacOSTabLayout.vertical, .horizontal, .vertical, .horizontal] {
            fixture.coordinator.requestTabLayout(mode, from: other)
            try await Task.sleep(for: .milliseconds(120))

            for (index, window) in windows.enumerated() {
                if mode == .vertical {
                    #expect(window.tab.accessoryView == nil)
                } else {
                    #expect(window.tab.accessoryView === originalAccessories[index])
                    #expect(originalAccessories[index].arrangedSubviews.map(ObjectIdentifier.init) ==
                        originalContents[index])
                }
                #expect(window === controllers[index].window)
            }

            if mode == .vertical {
                let group = try #require(windows[0].tabGroup)
                #expect(Set(group.windows.map(ObjectIdentifier.init)) == allWindowIDs)
                #expect(windows.allSatisfy { $0.tabGroup === group })
            } else {
                let otherGroup = try #require(windows[2].tabGroup)
                #expect(Set(otherGroup.windows.map(ObjectIdentifier.init)) == Set([otherWindowID]))
                for parked in windows.prefix(2) {
                    #expect(parked.tabGroup !== otherGroup)
                    #expect(parked.tabGroup?.windows.allSatisfy {
                        ($0.windowController as? TerminalController)?.workspaceID == first.workspaceID
                    } != false)
                }
            }
        }
    }

    @Test func splitPreviewKeepsItsWidthInAnActualPopover() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        let actions = NativeActionPopoverController(entries: (0..<4).map { index in
            .action("Pane \(index)", symbol: "terminal") {}
        })
        let panel = NativeTabPanePreviewController(controller: source, actions: actions)
        let anchor = NSView(frame: .init(x: 0, y: 0, width: 26, height: 26))
        let window = NSWindow(contentRect: .init(x: 200, y: 200, width: 400, height: 500),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView?.addSubview(anchor)
        window.orderFront(nil)
        let popover = NSPopover()
        defer { popover.close(); window.close() }
        popover.animates = false
        popover.contentViewController = panel
        popover.contentSize = panel.preferredContentSize
        popover.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: .maxX)
        try await Task.sleep(for: .milliseconds(150))
        panel.view.layoutSubtreeIfNeeded()
        #expect(abs(panel.view.bounds.width - 320) < 1)
        #expect(panel.view.bounds.height < 410)
        #expect(panel.surface.diagram?.bounds.width == 320)
        #expect(panel.surface.scroll?.documentView?.bounds.width ?? 0 > 280)
        #expect(panel.surface.scroll?.documentView?.bounds.height ?? 0 > 100)
        if let image = NSImage(data: panel.view.dataWithPDF(inside: panel.view.bounds)),
           let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
           let png = bitmap.representation(using: .png, properties: [:]) {
            try png.write(to: URL(fileURLWithPath: "/tmp/omg-fixed-pane-preview.png"))
        }
    }

    @Test(arguments: [false, true])
    func historyResumeImmediatelyShowsDirectoryForLocalAndRemoteTabs(localRuntime: Bool) throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        for scope in [AgentExecutionScope.local, .remote] {
            let controller = try fixture.tab()
            let surface = try #require(controller.surfaceTree.first)
            surface.runtimeDescriptor = localRuntime
                ? .init(connection: nil, revision: "title-test", policy: .init(), localWorkingDirectory: "/tmp") : nil
            surface.pwd = ""
            let descriptor = AgentResumeDescriptor(
                agent: .codex, conversationID: AgentConversationID("history-title"),
                scope: scope, workingDirectory: "/tmp/project"
            )
            controller.adoptAgentResumeDescriptor(descriptor, for: surface, title: "History request")
            #expect(controller.titleOverride == nil)
            #expect(surface.agentResumeDescriptor?.restoredTitle == "History request")
            #expect(controller.restoredTitleFallback(for: surface, terminalTitle: "👻") == "History request")
            #expect(controller.window?.title == "History request")
            let presentation = try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil
            ))
            let folderOnly = OhMyGhosttySettings.shared.tabPathDisplay == .folderName
            #expect(presentation.title == (folderOnly ? "project" : "/tmp/project"))
            surface.pwd = "/live/current"
            let updated = try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil
            ))
            #expect(updated.title == (scope == .remote
                ? (folderOnly ? "project" : "/tmp/project")
                : (folderOnly ? "current" : "/live/current")))
            controller.adoptAgentResumeDescriptor(descriptor, for: surface, title: "  ")
            #expect(controller.titleOverride == nil)
            #expect(surface.agentResumeDescriptor?.restoredTitle == "History request")
            #expect(controller.restoredTitleFallback(for: surface, terminalTitle: "Live title") == nil)
            controller.adoptAgentResumeDescriptor(.init(agent: .codex,
                conversationID: AgentConversationID("different-history"), scope: scope,
                workingDirectory: "/tmp/project"), for: surface)
            #expect(surface.agentResumeDescriptor?.restoredTitle == nil)
        }
    }

    @Test(arguments: [false, true])
    func resumedDirectorySurvivesInitialRuntimeHydration(localRuntime: Bool) throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = localRuntime
            ? .init(connection: nil, revision: "title-test", policy: .init(), localWorkingDirectory: "/tmp") : nil
        surface.pwd = ""
        controller.adoptAgentResumeDescriptor(.init(agent: .codex,
            conversationID: AgentConversationID("directory-hydration"), scope: .local,
            workingDirectory: "/tmp/project"), for: surface)
        #expect(surface.pwd == "/tmp/project")
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "begin")
        surface.contextSignal = .init(action: .start, id: "omg-agent-sync", metadata: "end")
        surface.pwd = ""
        surface.contextSignal = .init(action: .start, id: "omg-agent-codex-42",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_state=idle")
        let hydrated = try #require(TerminalTabPresentationResolver.resolve(
            controller, index: 0, selected: true, activities: nil
        ))
        let folderOnly = OhMyGhosttySettings.shared.tabPathDisplay == .folderName
        #expect(hydrated.title == (folderOnly ? "project" : "/tmp/project"))
        #expect(controller.agentResumeDescriptor(for: surface)?.workingDirectory == "/tmp/project")
    }

    @Test(arguments: [false, true])
    func historyTitleYieldsToLiveTitlesAndKeepsUserRenamesSeparate(localRuntime: Bool) async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = localRuntime
            ? .init(connection: nil, revision: "title-test", policy: .init(), localWorkingDirectory: "/tmp") : nil
        let descriptor = AgentResumeDescriptor(agent: .codex,
            conversationID: AgentConversationID("title-fallback"), scope: .local, workingDirectory: "/tmp")
        controller.adoptAgentResumeDescriptor(descriptor, for: surface, title: "History fallback")
        #expect(controller.presentedTerminalTitle(for: surface, terminalTitle: "") == "History fallback")
        surface.setTitle("Live terminal title")
        try await waitForAppKit { controller.window?.title == "Live terminal title" }
        #expect(controller.titleOverride == nil)
        #expect(controller.window?.title == "Live terminal title")
        controller.titleOverride = "User name"
        controller.adoptAgentResumeDescriptor(descriptor, for: surface, title: "Another history fallback")
        surface.setTitle("Another live title")
        try await waitForAppKit { surface.title == "Another live title" }
        #expect(controller.window?.title == "User name")
        let value = try #require(TerminalTabPresentationResolver.resolve(
            controller, index: 0, selected: true, activities: nil
        ))
        #expect(value.title == "User name")
    }

    @Test func conversationTitleNamesTheTabAndMovesThePathToTheSubtitle() async throws {
        let settings = OhMyGhosttySettings.shared
        let savedMode = settings.agentSessionTitleMode
        settings.agentSessionTitleMode = .native
        defer { settings.agentSessionTitleMode = savedMode }
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = nil
        surface.pwd = ""
        surface.setTitle("live title")
        try await waitForAppKit { controller.window?.title == "live title" }
        let conversation = try #require(AgentConversationID(UUID().uuidString))
        controller.adoptAgentResumeDescriptor(.init(agent: .claude, conversationID: conversation,
            scope: .local, workingDirectory: "/tmp/project"), for: surface)
        let chromePath = settings.tabPathDisplay == .folderName ? "project" : "/tmp/project"
        func resolvedInbox() throws -> GhosttyTabPresentation {
            try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil, style: .inbox))
        }
        func resolvedChrome() throws -> GhosttyTabPresentation {
            try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil, style: .chrome))
        }
        // Without a stored conversation title, the Inbox row stays a clean 1-line
        // path row (no dummy "Claude Code" title or dangling subtitle).
        #expect(try resolvedInbox().title == "/tmp/project")
        #expect(try resolvedInbox().subtitle == nil)
        #expect(try !resolvedInbox().showsSubtitle)
        #expect(try resolvedChrome().title == chromePath)
        #expect(try resolvedChrome().subtitle == nil)
        #expect(controller.tabAgentConversationTitle == nil)

        let savedShortcuts = settings.showShortcutLabels
        settings.showShortcutLabels = false
        #expect(try resolvedInbox().shortcut == nil)
        #expect(try resolvedChrome().shortcut == nil)
        settings.showShortcutLabels = savedShortcuts

        // Once named, the Inbox row renders the session name + path subtitle,
        // while .chrome and window.title remain pure non-AI terminal chrome.
        let store = AgentConversationTitleStore.shared
        #expect(store.set("Stabilise login", source: .native, agent: .claude, conversationID: conversation))
        var value = try resolvedInbox()
        #expect(value.title == "Stabilise login", "got \(value.title) / \(value.subtitle ?? "nil")")
        #expect(value.subtitle == "/tmp/project")
        #expect(value.showsSubtitle)
        #expect(value.remoteBreadcrumb == nil)
        #expect(try resolvedChrome().title == chromePath)
        #expect(try !resolvedChrome().showsSubtitle)
        #expect(controller.presentedTerminalTitle(for: surface, terminalTitle: "live title") == "live title")
        #expect(controller.window?.title == "live title")

        // It is shown in the Inbox as the Agent wrote it, not cleaned like a terminal title.
        #expect(store.set("✳ Claude Code review", source: .native, agent: .claude, conversationID: conversation))
        #expect(try resolvedInbox().title == "✳ Claude Code review")
        #expect(controller.window?.title == "live title")

        // A manual tab name always wins in every presentation and sets window.title.
        controller.titleOverride = "User name"
        value = try resolvedInbox()
        #expect(value.title == "User name")
        #expect(value.subtitle == "/tmp/project")
        #expect(value.remoteBreadcrumb == nil)
        #expect(try resolvedChrome().title == "User name")
        #expect(try resolvedChrome().subtitle == nil)
        #expect(controller.window?.title == "User name")
        controller.titleOverride = nil
        #expect(try resolvedInbox().title == "✳ Claude Code review")
        #expect(controller.window?.title == "live title")

        // Turning titles off leaves the inbox row as a 1-line path row.
        settings.agentSessionTitleMode = .off
        value = try resolvedInbox()
        #expect(value.title == "/tmp/project")
        #expect(value.subtitle == nil)
        settings.agentSessionTitleMode = .native
        #expect(try resolvedInbox().title == "✳ Claude Code review")

        // Another conversation in the same pane does not inherit the title.
        let next = try #require(AgentConversationID(UUID().uuidString))
        controller.adoptAgentResumeDescriptor(.init(agent: .claude, conversationID: next,
            scope: .local, workingDirectory: "/tmp/project"), for: surface)
        #expect(try resolvedInbox().title == "/tmp/project")
        #expect(try resolvedInbox().subtitle == nil)
    }

    @Test func aManuallyNamedTerminalShowsItsDirectoryBelowTheName() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = nil
        surface.pwd = NSHomeDirectory() + "/code/project"
        func resolved() throws -> GhosttyTabPresentation {
            try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil, style: .inbox))
        }
        // A terminal named after its path has one line.
        #expect(try resolved().subtitle == nil)
        #expect(try !resolved().showsSubtitle)

        controller.titleOverride = "Scratch"
        let named = try resolved()
        #expect(named.title == "Scratch")
        #expect(named.subtitle == "~/code/project")
        #expect(named.showsSubtitle)
        #expect(named.remoteBreadcrumb == nil)

        controller.titleOverride = nil
        #expect(try resolved().subtitle == nil)
        #expect(try !resolved().showsSubtitle)
    }

    @Test func aNamedTabsPlaceIsItsDirectoryAfterItsHost() {
        typealias Resolver = TerminalTabPresentationResolver
        let home = NSHomeDirectory()
        // The home folder is shortened without asking the file system.
        #expect(Resolver.abbreviatingHome(home + "/code/project") == "~/code/project")
        #expect(Resolver.abbreviatingHome(home) == "~")
        #expect(Resolver.abbreviatingHome(home + "-backup/project") == home + "-backup/project")
        #expect(Resolver.abbreviatingHome("/tmp/project") == "/tmp/project")
        #expect(Resolver.abbreviatingHome("/Users/me/code", home: "/Users/me") == "~/code")
        #expect(Resolver.abbreviatingHome("/code", home: "/") == "/code")

        let local = PaneSessionContext(workingDirectory: home + "/code/project", terminalTitle: "vim")
        #expect(Resolver.place(session: local, descriptor: nil) == "~/code/project")
        // An Agent pane whose shell reported no directory uses the conversation's.
        let bare = PaneSessionContext(workingDirectory: nil, terminalTitle: "")
        let agent = AgentResumeDescriptor(agent: .codex, scope: .local, workingDirectory: "/tmp/project")
        #expect(Resolver.place(session: bare, descriptor: agent) == "/tmp/project")
        #expect(Resolver.place(session: bare, descriptor: nil) == nil)

        // An SSH pane names its host first and shortens the remote home folder to `~`.
        var remote = PaneSessionContext(workingDirectory: home, terminalTitle: "ssh")
        remote.observeForegroundSSH(
            alias: "build-box", transferTarget: "me@build-box", processGroupID: 4_242,
            currentWorkingDirectory: home, currentTerminalTitle: "ssh",
            remoteWorkingDirectory: "/home/me/code/project"
        )
        #expect(Resolver.place(session: remote, descriptor: nil) == "build-box › ~/code/project")
        // The local directory belongs to the launcher while the host connects.
        var connecting = PaneSessionContext(workingDirectory: home, terminalTitle: "ssh")
        connecting.observeForegroundSSH(
            alias: "build-box", transferTarget: "me@build-box", processGroupID: 4_242,
            currentWorkingDirectory: home, currentTerminalTitle: "ssh"
        )
        #expect(Resolver.place(session: connecting, descriptor: nil) == "build-box")
        let remoteAgent = AgentResumeDescriptor(agent: .codex, scope: .remote, workingDirectory: "/srv/app")
        #expect(Resolver.place(session: connecting, descriptor: remoteAgent) == "build-box › /srv/app")
        // A remote Agent whose connection is down still names where it ran.
        #expect(Resolver.place(session: bare, descriptor: remoteAgent) == "/srv/app")

        // Never empty: what the row showed before, else the Agent, else a word.
        #expect(Resolver.namedSubtitle(location: nil, session: bare, agent: .codex, pathTitle: "Terminal")
            == "Terminal")
        #expect(Resolver.namedSubtitle(location: nil, session: bare, agent: .codex, pathTitle: "")
            == SupportedAgent.codex.displayName)
        #expect(Resolver.namedSubtitle(location: nil, session: bare, agent: nil, pathTitle: "") == "Terminal")
    }

    @Test func aTerminalTitleNamesASessionOnlyWithTheAgentsOwnDecoration() {
        typealias Resolver = TerminalTabPresentationResolver
        func name(_ title: String, _ agent: SupportedAgent, in directory: String? = "~/code/project") -> String? {
            Resolver.sessionName(fromTerminalTitle: title, agent: agent, directory: directory)
        }
        // Claude Code leads its topic with a spinner or status glyph.
        #expect(name("✳ Fix the login flow", .claude) == "Fix the login flow")
        #expect(name("⠂ Fix the login flow", .claude) == "Fix the login flow")
        #expect(name("✳ Claude Code", .claude) == nil)
        // Codex appends the project after the thread name.
        #expect(name("Write the DBX guide | project", .codex) == "Write the DBX guide")
        #expect(name("编写南天门DBX链接文档 | chengjisheng", .codex, in: "~") == "编写南天门DBX链接文档")
        // Codex animates a Braille spinner before the thread name while a turn
        // runs; the tab shows activity with its own indicator instead.
        #expect(name("⠋ 评审产线机器人故障自愈 | pp-prod-agent", .codex) == "评审产线机器人故障自愈")
        #expect(name("⠹ Write the DBX guide | project", .codex) == "Write the DBX guide")
        #expect(name("•Bullet first | project", .codex) == "•Bullet first")
        #expect(name("π - Refactor parser", .pi) == "Refactor parser")
        // What the shell leaves behind is the command line, not a name.
        #expect(name("claude --resume 1234", .claude) == nil)
        #expect(name("cd ~/code/project; claude", .claude) == nil)
        #expect(name("/tmp/run-agent.sh", .claude) == nil)
        #expect(name("~/code/project", .claude) == nil)
        #expect(name("-zsh", .claude) == nil)
        #expect(name("codex --yolo", .codex) == nil)
        #expect(name("pi", .pi) == nil)
        #expect(name("", .codex) == nil)
        // The place alone is not a name either.
        #expect(name("project | project", .codex) == nil)
        // Agents without a known decoration are never named this way.
        #expect(name("✳ Something", .opencode) == nil)
    }

    @Test func inboxRowsShowWhereAPlainTerminalIs() throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = nil
        surface.pwd = NSHomeDirectory() + "/code/project"
        func row(_ style: TerminalTabPresentationResolver.Style) throws -> GhosttyTabPresentation {
            try #require(TerminalTabPresentationResolver.resolve(
                controller, index: 0, selected: true, activities: nil, style: style))
        }
        // The inbox shows the directory itself; the Tabs view and tab chrome
        // keep following tabs.pathDisplay.
        #expect(try row(.inbox).title == "~/code/project")
        #expect(try row(.inbox).subtitle == nil)
        #expect(try row(.chrome).subtitle == nil)
        // A manual name is the title in every style; the place below it
        // belongs to the inbox, which has a second line for it.
        controller.titleOverride = "Scratch"
        for style in [TerminalTabPresentationResolver.Style.chrome, .inbox] {
            #expect(try row(style).title == "Scratch")
        }
        #expect(try row(.inbox).subtitle == "~/code/project")
        #expect(try row(.chrome).subtitle == nil)
    }

    @Test func aBoundConversationIsLookedUpAndNamesItsTab() async throws {
        let settings = OhMyGhosttySettings.shared
        let savedMode = settings.agentSessionTitleMode
        settings.agentSessionTitleMode = .native
        defer { settings.agentSessionTitleMode = savedMode }
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        surface.runtimeDescriptor = nil
        let conversation = try #require(AgentConversationID(UUID().uuidString))
        let coordinator = AgentConversationTitleCoordinator(
            store: .shared,
            generator: SilentTitleGenerator(),
            loadSeed: { target in
                guard target.agent == .codex, target.conversationID == conversation,
                      target.remoteHost == nil else { return nil }
                return AgentHistoryStore.TitleSeed(native: "Stabilise login", firstPrompt: "Fix the login test")
            },
            mode: { .native },
            sleep: { _ in }
        )
        // The app's own coordinator stays out of tests; this one stands in for it.
        let tracker = AgentConversationTitleTracker(controller: controller, coordinator: coordinator)
        var notifiedController = false
        let cancellable = NotificationCenter.default
            .publisher(for: Notification.Name("GhosttyTabPresentationDidChange"), object: controller)
            .sink { _ in notifiedController = true }
        defer { cancellable.cancel() }
        controller.adoptAgentResumeDescriptor(.init(agent: .codex, conversationID: conversation,
            scope: .local, workingDirectory: "/tmp/project"), for: surface)
        try await waitForAppKit {
            AgentConversationTitleStore.shared.title(agent: .codex, conversationID: conversation) == "Stabilise login"
                && notifiedController
        }
        withExtendedLifetime(tracker) {}
        // The inbox row carries the conversation's name, while window.title stays non-AI chrome.
        let value = try #require(TerminalTabPresentationResolver.resolve(
            controller, index: 0, selected: true, activities: nil, style: .inbox
        ))
        #expect(value.title == "Stabilise login")
        #expect(value.subtitle == "/tmp/project")
        #expect(controller.window?.title != "Stabilise login")
        #expect(AgentConversationTitleStore.shared.record(agent: .codex, conversationID: conversation)?.source == .native)
        await coordinator.waitUntilIdle()
        #expect(coordinator.inFlightCount == 0)
    }

    @Test func agentStateChangesStampTheTab() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let controller = try fixture.tab()
        let surface = try #require(controller.surfaceTree.first)
        #expect(controller.tabLastAgentActivityAt == nil)

        // Starting idle is not active agent work and does not stamp recency.
        let start = Date()
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=idle:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(controller.tabLastAgentActivityAt == nil)

        // .idle -> .working stamps recency.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .working)
        let working = try #require(controller.tabLastAgentActivityAt)
        #expect(working >= start)

        // Repeating a state is not activity.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        #expect(controller.tabLastAgentActivityAt == working)

        // .working -> .needsAttention, .error, and .done each stamp recency.
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=blocked:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .needsAttention)
        let attention = try #require(controller.tabLastAgentActivityAt)
        #expect(attention >= working)

        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        let resumedWorking = try #require(controller.tabLastAgentActivityAt)
        #expect(resumedWorking >= attention)

        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=error:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .error)
        let failed = try #require(controller.tabLastAgentActivityAt)
        #expect(failed >= resumedWorking)

        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=working:app=antigravity")
        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=done:app=antigravity")
        #expect(controller.agentActivities[surface.id]?.state == .done)
        let done = try #require(controller.tabLastAgentActivityAt)
        #expect(done >= failed)

        // Acknowledging .done -> .idle (e.g. passively viewing a finished tab) never stamps recency.
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(controller.tabLastAgentActivityAt == done)

        surface.contextSignal = .init(action: .start, id: "omg-program-status",
            metadata: "state=clear:app=antigravity")
        #expect(controller.agentActivities[surface.id] == nil)
        #expect(controller.tabLastAgentActivityAt == done)
    }

    @Test func horizontalTabsUseNativeAgentStatusAndSharedPresentation() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        source.showWindow(nil)
        fixture.coordinator.requestTabLayout(.horizontal, from: source)
        let activities = try #require(NSApp.delegate as? AppDelegate).tabActivities
        defer { activities.removeSession(source.tabSessionID) }
        let window = try #require(source.window as? TerminalWindow)
        let accessory = try #require(window.tab.accessoryView as? NSStackView)
        let badge = try #require(accessory.arrangedSubviews.compactMap { $0 as? NSImageView }.first)
        for (index, state) in [PluginSessionStatus.State.running, .waiting, .completed, .failed].enumerated() {
            #expect(activities.set(.init(sessionID: source.tabSessionID, revision: UInt64(index + 1),
                status: .init(agent: "codex", title: nil, state: state, icon: .init(kind: .systemSymbol, name: "terminal")),
                ttlMilliseconds: nil), pluginID: "test.layout", sessionExists: { $0 == source.tabSessionID }) == nil)
            try await Task.sleep(for: .milliseconds(50))
            #expect(badge.isHidden == (state == .running))
            if state != .running { #expect(badge.image != nil) }
            let value = try #require(TerminalTabPresentationResolver.resolve(source, index: 1, selected: true, activities: activities))
            #expect(window.tab.title == (value.remoteBreadcrumb?.title ?? value.title))
            #expect(window.tab.toolTip.contains("codex"))
        }
    }

    @Test func horizontalTabIconsFollowTheNativeSelectionAfterRapidCreation() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        source.showWindow(nil)
        fixture.coordinator.requestTabLayout(.horizontal, from: source)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let parent = try #require(source.window)
        for _ in 0..<6 {
            _ = try #require(TerminalController.newTab(fixture.app, from: parent, withBaseConfig: config, registerUndo: false))
        }
        try await Task.sleep(for: .milliseconds(350))
        let group = try #require(parent.tabGroup)
        #expect(group.windows.count == 7)
        for selected in group.windows.reversed() {
            group.selectedWindow = selected
            for window in group.windows {
                let accessory = try #require(window.tab.accessoryView as? NSStackView)
                let icon = try #require(accessory.arrangedSubviews.compactMap { $0 as? NativeTabIconView }.first)
                let mark = try #require(icon.subviews.compactMap { $0 as? NSImageView }.first)
                #expect((mark.contentTintColor == AgentLogoStyle.selectedColor) == (window === selected))
            }
        }
    }

    @Test func changingLayoutKeepsWindowsSurfacesAndParkedWorkspaceModes() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let first = try fixture.tab()
        let second = try fixture.tab(parent: first)
        first.showWindow(nil)
        let other = try #require(fixture.coordinator.createWorkspace(name: "Other", symbol: "briefcase", color: "blue", from: first))
        let controllers = [first, second, other]
        let windows = try controllers.map { try #require($0.window) }
        let surfaces = controllers.map { Array($0.surfaceTree).map(ObjectIdentifier.init) }
        let host = first.windowSessionID
        for mode in [Ghostty.Config.MacOSTabLayout.horizontal, .vertical, .horizontal] {
            fixture.coordinator.requestTabLayout(mode, from: other)
            try await Task.sleep(for: .milliseconds(100))
            for (index, controller) in controllers.enumerated() {
                #expect(controller.tabLayout == mode)
                #expect(controller.window === windows[index])
                #expect(Array(controller.surfaceTree).map(ObjectIdentifier.init) == surfaces[index])
                #expect(controller.windowSessionID == host)
            }
            #expect(fixture.store.snapshot.windows?[host]?.currentWorkspace == other.workspaceID)
            #expect(fixture.store.snapshot.windows?[host]?.tabLayout == mode.rawValue)
        }
        #expect(other.horizontalWorkspaceInTitlebar)
        let window = try #require(other.window as? TerminalWindow)
        func containsWorkspace(_ view: NSView) -> Bool {
            view is TerminalWorkspaceHeaderButton || view.subviews.contains(where: containsWorkspace)
        }
        let workspaceAccessory = try #require(window.titlebarAccessoryViewControllers.first { containsWorkspace($0.view) })
        #expect(workspaceAccessory.view.frame.width > 30)
        #expect(window.inspectorTitlebarPresentation.navigationInPane)
        #expect(window.inspectorControlsWidth == TerminalTitlebarMetrics.inspectorCollapsedWidth)
        let accessory = try #require(window.tab.accessoryView as? NSStackView)
        #expect(accessory.arrangedSubviews.contains { $0 is NativeTabIconView && !$0.isHidden })
        var newConfig = Ghostty.SurfaceConfiguration()
        newConfig.command = "/bin/sleep 60"
        let added = try #require(TerminalController.newTab(fixture.app, from: window, withBaseConfig: newConfig))
        fixture.controllers.append(added)
        #expect(added.tabLayout == .horizontal)
        let addedWindow = try #require(added.window)
        #expect(ObjectIdentifier(type(of: addedWindow)) == ObjectIdentifier(type(of: window)))
    }

    @Test func originallyHorizontalWindowCanUseTheNativeVerticalSidebar() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(fixture.app, withBaseConfig: config, tabLayout: .horizontal,
                                            workspaceCoordinator: fixture.coordinator)
        fixture.controllers.append(controller)
        let window = try #require(controller.window)
        let content = window.contentView
        controller.showWindow(nil)
        fixture.coordinator.requestTabLayout(.vertical, from: controller)
        try await Task.sleep(for: .milliseconds(100))
        #expect(controller.supportsSidebar)
        #expect(controller.sidebarIsShowing)
        #expect(controller.window === window && window.contentView === content)
        #expect((window as? TerminalWindow)?.nativeTabStripIsVisible == false)
        #expect(!controller.horizontalWorkspaceInTitlebar)
        fixture.coordinator.requestTabLayout(.horizontal, from: controller)
        try await Task.sleep(for: .milliseconds(100))
        #expect(!controller.supportsSidebar)
        #expect(controller.horizontalWorkspaceInTitlebar)
        #expect(controller.window === window && window.contentView === content)
        #expect(window.tabGroup?.isTabBarVisible == true)
    }

    @Test func latestLayoutRequestWaitsForNativeFullscreenCompletion() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture(nativeNotifications: NotificationCenter())
        defer { fixture.close() }
        let source = try fixture.tab()
        let window = try #require(source.window)
        fixture.nativeNotifications.post(name: NSWindow.willEnterFullScreenNotification, object: window)
        fixture.coordinator.requestTabLayout(.horizontal, from: source)
        #expect(source.tabLayout == .vertical)
        fixture.coordinator.requestTabLayout(.vertical, from: source)
        fixture.nativeNotifications.post(name: NSWindow.didEnterFullScreenNotification, object: window)
        try await Task.sleep(for: .milliseconds(50))
        #expect(source.tabLayout == .vertical)
    }

    @Test(arguments: [VerticalTabDropPolicy.Placement.before, .after])
    func joiningAnotherNativeGroupAdoptsItsHostDirection(placement: VerticalTabDropPolicy.Placement) async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let target = try fixture.tab()
        let source = try fixture.tab()
        target.showWindow(nil)
        fixture.coordinator.requestTabLayout(.horizontal, from: target)
        #expect(source.tabLayout == .vertical)
        #expect(target.attachNativeTab(source, relativeTo: target, placement: placement))
        try await Task.sleep(for: .milliseconds(50))
        #expect(source.windowSessionID == target.windowSessionID)
        #expect(source.tabLayout == .horizontal)
    }

    @Test func settingChangesOnlyTheLastMainHostAndPersistsItsDirection() async throws {
        let fixture = try TerminalWorkspaceRefactorTests.Fixture()
        defer { fixture.close() }
        let source = try fixture.tab()
        let independent = try fixture.tab()
        let settings = OhMyGhosttySettings.shared
        let saved = settings.tabLayout
        defer { settings.tabLayout = saved }
        source.windowDidBecomeMain(Notification(name: NSWindow.didBecomeMainNotification, object: source.window))
        settings.tabLayout = .vertical
        settings.tabLayout = .horizontal
        try await Task.sleep(for: .milliseconds(100))
        #expect(source.tabLayout == .horizontal)
        #expect(independent.tabLayout == .vertical)
        let encoded = try JSONEncoder().encode(fixture.store.snapshot)
        let decoded = try JSONDecoder().decode(TerminalWorkspaceState.self, from: encoded)
        #expect(decoded.windows?[source.windowSessionID]?.tabLayout == "horizontal")
        #expect(fixture.coordinator.tabLayout(in: source.windowSessionID, fallback: .vertical) == .horizontal)
    }
}

private struct SilentTitleGenerator: AITitleGenerating {
    func title(forFirstPrompt prompt: String) async -> String? { nil }
}
