import AppKit
import IOSurface
import Testing
@testable import Ghostty

@Suite(.tags(.interactiveDesktop))
@MainActor
struct VerticalNativeTabOutlineDesktopTests {
    @Test func nativeClicksSwitchWindowsAndRetainOutline() async throws {
        try await exerciseOutline(includeDrag: false)
    }

    @Test func nativeDragCommitsAndCancelsWithoutChangingSelection() async throws {
        try #require(CGPreflightPostEventAccess(), "Real drag tests require permission to post system mouse events")
        try await exerciseOutline(includeDrag: true)
    }

    @Test func coldSelectionWakesOnlyThePresentedPaneWithoutAnOcclusionBounce() async throws {
        try await withTabs(count: 3) { controllers, _, _, group in
            let first = controllers[0]
            let incoming = controllers[1]
            let hidden = try #require(controllers[2].surfaceTree.first)
            let pane = try #require(incoming.surfaceTree.first)
            let layer = try #require(pane.layer)
            try await waitForAppKit { first.isControllerPresentingSurfaces && !pane.isWindowVisible }
            let placeholder = try #require(IOSurface(properties: [
                .width: 1, .height: 1, .bytesPerElement: 4, .bytesPerRow: 4, .allocSize: 4
            ]))
            layer.contents = placeholder
            let updates = pane.occlusionUpdateCount
            let monitor = MissionControlPresentationMonitor.shared
            let previous = monitor.overrideForTesting
            defer { monitor.overrideForTesting = previous }
            monitor.overrideForTesting = true
            incoming.resumeHibernatedPanesForSelection(in: group)
            #expect(pane.occlusionUpdateCount == updates)
            monitor.overrideForTesting = false
            first.selectVerticalTab(incoming)
            #expect(group.selectedWindow === incoming.window)
            #expect(pane.lastSentCoreOcclusionState == true)
            #expect(pane.lastSentCoreHibernationEligible == false)
            #expect((layer.contents as? IOSurface)?.width ?? 0 > 1)
            #expect(hidden.lastSentCoreOcclusionState == false)
            try await waitForAppKit { incoming.isControllerPresentingSurfaces }
            #expect(pane.occlusionUpdateCount == updates + 1)
            incoming.selectVerticalTab(first)
            #expect(pane.lastSentCoreOcclusionState == false)
            #expect(pane.lastSentCoreHibernationEligible == true)
            #expect(hidden.lastSentCoreOcclusionState == false)
        }
    }

    @Test func rapidSwitchesLeaveKeyboardNavigationInTheSelectedWindow() async throws {
        try await withTabs(count: 3) { controllers, host, outline, group in
            let first = controllers[0]
            for index in [1, 2, 0, 2, 1, 0] {
                first.selectVerticalTab(controllers[index])
                #expect(host.window === controllers[index].window)
            }
            let window = try #require(first.window)
            try await waitForAppKit { window.isKeyWindow && window.firstResponder === first.focusedSurface }
            #expect(window.makeFirstResponder(outline))
            try await Task.sleep(for: .milliseconds(50))
            #expect(window.firstResponder === outline)
            let arrow = try #require(NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: "\u{F701}", charactersIgnoringModifiers: "\u{F701}",
                isARepeat: false, keyCode: 125
            ))
            let row = outline.selectedRow + 1
            let next = try #require((outline.item(atRow: row) as? NativeTabNode)?.tab?.controller)
            let destination = try #require(next.window)
            #expect(destination !== window)
            outline.keyDown(with: arrow)
            try await waitForAppKit { group.selectedWindow === destination && destination.firstResponder === outline }
            #expect(outline.window === destination)
            #expect(outline.nextValidKeyView?.window === destination)
            next.selectVerticalTab(first)
            try await waitForAppKit { window.firstResponder === first.focusedSurface }
            #expect(window.isKeyWindow)
            #expect(host.window === window)
        }
    }

    @Test func switchingBackToASplitTabRestoresTheLastPane() async throws {
        try await withTabs(count: 2) { controllers, host, outline, group in
            let split = controllers[0]
            let other = controllers[1]
            let window = try #require(split.window)
            let left = try #require(split.surfaceTree.first)
            var config = Ghostty.SurfaceConfiguration()
            config.command = "/bin/sleep 60"
            let right = try #require(split.newSplit(at: left, direction: .right, baseConfig: config))
            try await Task.sleep(for: .milliseconds(180))
            for pane in [right, left, right] {
                Ghostty.moveFocus(to: pane)
                try await Task.sleep(for: .milliseconds(80))
                try #require(split.focusedSurface === pane)
                split.selectVerticalTab(other)
                try #require(group.selectedWindow === other.window)
                other.selectVerticalTab(split)
                try await Task.sleep(for: .milliseconds(100))
                #expect(group.selectedWindow === window)
                #expect(window.firstResponder === pane)
                #expect(split.focusedSurface === pane)
                #expect(left.window === window && right.window === window)
                #expect(outline.window === window)
                #expect(split.tabLayoutState.sidebarHost.liveView === host)
            }
        }
    }

    @Test func sidebarAndInspectorChangesKeepTerminalRootsAndFollowSelection() async throws {
        try await withTabs(count: 3) { controllers, host, outline, group in
            let first = controllers[0]
            let next = controllers[1]
            let state = first.tabLayoutState
            let originalWidth = state.committedSidebarWidth
            let originalInspector = state.isInspectorVisible
            defer {
                state.setSidebarVisible(true)
                state.setInspectorVisible(originalInspector)
                first.updateSidebarWidth(originalWidth, persist: true)
            }
            state.setInspectorVisible(false)
            try await Task.sleep(for: .milliseconds(250))
            let shells = try controllers.map { try #require($0.window?.contentView?.firstDescendantTerminalShell()) }
            let roots = shells.map(\.rootViewUpdateCount)
            let surfaceIDs = controllers.map { $0.surfaceTree.first?.id }
            let backgroundFrames = shells.dropFirst().map { $0.centerHost.frame }
            for width in [205, 212, 225] {
                first.updateSidebarWidth(CGFloat(width), persist: false)
                try await Task.sleep(for: .milliseconds(40))
            }
            #expect(shells[0].centerHost.frame.minX == state.sidebarWidth + TerminalShellStyle.dividerWidth)
            #expect(shells.dropFirst().map { $0.centerHost.frame } == backgroundFrames)
            first.toggleSidebar(nil)
            first.toggleInspectorPane()
            try await Task.sleep(for: .milliseconds(100))
            #expect(shells[0].centerHost.frame.minX == 0)
            #expect(shells[0].trailingHost?.isHidden == false)
            #expect(shells.map(\.rootViewUpdateCount) == roots)
            first.selectVerticalTab(next)
            #expect(group.selectedWindow === next.window)
            #expect(shells[1].centerHost.frame == shells[0].centerHost.frame)
            #expect(shells[1].trailingHost?.isHidden == false)
            #expect(!shells[1].isAnimatingTransition)
            next.toggleSidebar(nil)
            next.toggleInspectorPane()
            next.updateSidebarWidth(225, persist: true)
            try await Task.sleep(for: .milliseconds(150))
            next.selectVerticalTab(first)
            #expect(shells[0].trailingHost?.isHidden == true)
            #expect(shells.allSatisfy { $0.centerHost.frame.minX == state.sidebarWidth + TerminalShellStyle.dividerWidth })
            #expect(state.sidebarHost.liveView === host)
            #expect(outline.window === first.window)
            #expect(first.window?.firstResponder === first.focusedSurface)
            #expect(controllers.map { $0.surfaceTree.first?.id } == surfaceIDs)
        }
    }

    @Test func committedWidthsDoNotOpenHiddenInspectorsOrOverrideAnIncomingTab() async throws {
        try await withTabs(count: 4) { controllers, host, _, group in
            let first = controllers[0]
            let next = controllers[1]
            let state = first.tabLayoutState
            let initialLeading = state.committedSidebarWidth
            let initialTrailing = state.committedInspectorWidth
            let initialVisibility = state.isInspectorVisible
            defer {
                first.updateSidebarWidth(initialLeading, persist: true)
                first.updateInspectorWidth(initialTrailing, persist: true)
                first.setInspectorVisible(initialVisibility)
            }
            first.setInspectorVisible(false)
            let shells = try controllers.map { try #require($0.window?.contentView?.firstDescendantTerminalShell()) }
            for controller in controllers.reversed() {
                first.selectVerticalTab(controller)
            }
            try await waitForAppKit {
                shells.allSatisfy { $0.centerHost.frame.maxX == $0.bounds.maxX && $0.centerHost.frame.width > 0 }
            }
            first.setInspectorVisible(true)
            try await waitForAppKit { shells[0].centerHost.frame.maxX < shells[0].bounds.maxX }
            first.updateInspectorWidth(300, persist: true)
            first.updateSidebarWidth(205, persist: true)
            first.updateInspectorWidth(360, persist: true)
            first.updateSidebarWidth(230, persist: true)
            first.selectVerticalTab(next)
            let leading = state.committedSidebarWidth + TerminalShellStyle.dividerWidth
            let trailing = TerminalShellStyle.presentedInspectorWidth(
                preferred: state.committedInspectorWidth, totalWidth: shells[1].bounds.width, leadingWidth: leading
            ) + TerminalShellStyle.dividerWidth
            let expected = shells[1].bounds.width - leading - trailing
            #expect(group.selectedWindow === next.window)
            #expect(shells[1].centerHost.frame.width == expected)
            try await waitForAppKit { shells.allSatisfy { $0.centerHost.frame.minX == leading } }
            #expect(shells[1].centerHost.frame.width == expected)
            for hidden in shells.dropFirst(2) {
                #expect(hidden.trailingHost?.isHidden != false)
                #expect(hidden.centerHost.frame.maxX == hidden.bounds.maxX)
            }
            next.toggleInspectorPane()
            try await waitForAppKit { shells[1].centerHost.frame.maxX == shells[1].bounds.maxX }
            next.selectVerticalTab(first)
            try await waitForAppKit { shells.allSatisfy { $0.centerHost.frame.maxX == $0.bounds.maxX } }
            #expect(host.window === first.window)
            #expect(first.window?.firstResponder === first.focusedSurface)
        }
    }

    @Test(arguments: [8, 20, 40])
    func rapidTabSelectionKeepsTheLivePresentation(count: Int) async throws {
        try await withTabs(count: count) { _, host, outline, group in
            let controllers = group.windows.compactMap { $0.windowController as? TerminalController }
            try #require(controllers.count == count)
            let sidebar = try #require((host as? NativeTabSidebarHostingView)?.sidebar)
            let shells = group.windows.compactMap { $0.contentView?.firstDescendantTerminalShell() }
            let liveLayer = try #require(host.layer)
            let surfaceIDs = controllers.map { $0.surfaceTree.first?.id }
            try #require(shells.count == count)
            let order = [0, count / 2, 1, count - 1, 2, count / 2 + 1]
            let lastIndex = try #require(order.last)
            let source = controllers[0]
            let actionSource = try #require(source.focusedSurface?.surfaceModel)
            source.selectVerticalTab(controllers[lastIndex])
            try await Task.sleep(for: .milliseconds(200))
            for useShortcut in [false, true] {
                let before = sidebar.refreshCount
                let initialReveals = sidebar.list.revealCount
                let initialUpdates = shells.reduce(0) { $0 + $1.rootViewUpdateCount }
                var samples: [Double] = []
                for _ in 0..<10 {
                    for index in order {
                        let target = controllers[index]
                        let start = CACurrentMediaTime()
                        if useShortcut {
                            try #require(actionSource.perform(action: "goto_tab:\(index + 1)"))
                        } else {
                            source.selectVerticalTab(target)
                        }
                        samples.append((CACurrentMediaTime() - start) * 1000)
                        #expect(group.selectedWindow === target.window)
                        #expect(outline.window === target.window)
                        #expect(host.layer === liveLayer)
                        #expect(outline.selectedRow == index)
                        #expect(controllers.allSatisfy { $0.selectedTabID == ObjectIdentifier(target) })
                    }
                    try await Task.sleep(for: .milliseconds(20))
                    #expect(outline.visibleRect.intersects(outline.rect(ofRow: lastIndex)))
                }
                let mean = samples.reduce(0, +) / Double(samples.count)
                let percentile = samples.sorted()[samples.count * 95 / 100 - 1]
                let mode = useShortcut ? "goto" : "direct"
                let refreshes = sidebar.refreshCount - before
                let reveals = sidebar.list.revealCount - initialReveals
                let updates = shells.reduce(0) { $0 + $1.rootViewUpdateCount } - initialUpdates
                print("Tab switch (\(mode), \(count) tabs): mean \(mean) ms, p95 \(percentile) ms, " +
                    "refreshes \(refreshes), shell updates \(updates), reveals \(reveals)")
                #expect(refreshes < samples.count)
                #expect(updates < samples.count)
                #expect(reveals <= 10)
                let last = controllers[lastIndex]
                #expect(last.window?.firstResponder === last.focusedSurface)
                #expect(last.tabLayoutState.sidebarHost.liveView === host)
                #expect(controllers.map { $0.surfaceTree.first?.id } == surfaceIDs)
                #expect(outline.selectedRow == lastIndex)
            }
            let lastRow = count - 1
            let lastRect = outline.rect(ofRow: lastRow)
            if lastRect.minY > outline.visibleRect.height {
                outline.scrollRowToVisible(0)
                let reveals = sidebar.list.revealCount
                for index in [lastRow - 1, 0, lastRow] {
                    source.selectVerticalTab(controllers[index])
                    #expect(outline.selectedRow == index)
                }
                #expect(outline.visibleRect.minY == 0)
                try await Task.sleep(for: .milliseconds(65))
                #expect(sidebar.list.revealCount == reveals + 1)
                #expect(outline.visibleRect.maxY >= lastRect.maxY)
                source.selectVerticalTab(source)
                let clip = sidebar.list.scrollView.contentView
                let bottom = clip.bounds.minY
                clip.scroll(to: NSPoint(x: 0, y: bottom / 2))
                sidebar.list.scrollView.reflectScrolledClipView(clip)
                let manualOrigin = outline.visibleRect.origin
                try #require(manualOrigin.y > 0 && manualOrigin.y < bottom)
                try await Task.sleep(for: .milliseconds(65))
                #expect(outline.visibleRect.origin == manualOrigin)
                #expect(sidebar.list.revealCount == reveals + 1)
                outline.scrollRowToVisible(0)
            }
            for target in controllers {
                source.selectVerticalTab(target)
                try await Task.sleep(for: .milliseconds(65))
                #expect(target.window?.firstResponder === target.focusedSurface)
                #expect(sidebar.configuration.controller === target)
                #expect(sidebar.list.configuration.controller === target)
                #expect(outline.window === target.window)
                #expect(outline.visibleRect.intersects(outline.rect(ofRow: outline.selectedRow)))
                let highlight = try #require(outline.layer?.sublayers?.first { $0.name == "omg.tab.selection" })
                #expect(highlight.frame == outline.rect(ofRow: outline.selectedRow).insetBy(dx: 2, dy: 1))
            }
        }
    }

    private func withTabs(
        count: Int,
        run: ([TerminalController], NSView, NSOutlineView, NSWindowTabGroup) async throws -> Void
    ) async throws {
        let delegate = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previousMode = settings.tabSidebarViewMode
        settings.tabSidebarViewMode = .tabs
        defer { settings.tabSidebarViewMode = previousMode }
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 180"
        let first = TerminalController(delegate.ghostty, withBaseConfig: config, tabLayout: .vertical)
        var controllers = [first]
        defer {
            for controller in controllers {
                controller.window?.delegate = nil
                controller.window?.close()
            }
        }
        first.showWindow(nil)
        let window = try #require(first.window)
        for _ in 1..<count {
            controllers.append(try #require(TerminalController.newTab(
                delegate.ghostty, from: window, withBaseConfig: config
            )))
            try await Task.sleep(for: .milliseconds(80))
        }
        first.setTabGroupingMode(.none)
        first.setTabOrderingMode(.manual)
        first.setSidebarVisible(true)
        first.selectVerticalTab(first)
        let activationPolicy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(activationPolicy) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.orderFrontRegardless()
        let pidFile = "/tmp/omg-native-sidebar-desktop-test.pid"
        try String(ProcessInfo.processInfo.processIdentifier).write(
            toFile: pidFile, atomically: true, encoding: .utf8
        )
        defer { try? FileManager.default.removeItem(atPath: pidFile) }
        for _ in 0..<600 {
            if NSApp.isActive && window.isKeyWindow { break }
            if NSApp.isActive { window.makeKeyAndOrderFront(nil) }
            try await Task.sleep(for: .milliseconds(50))
        }
        try #require(NSApp.isActive && window.isKeyWindow, "Requires an unlocked foreground desktop")
        let host = try #require(first.tabLayoutState.sidebarHost.liveView)
        let outline = try #require(findOutline(host))
        let group = try #require(window.tabGroup)
        try await run(controllers, host, outline, group)
    }

    private func findOutline(_ view: NSView) -> NSOutlineView? {
        if let outline = view as? NSOutlineView { return outline }
        return view.subviews.lazy.compactMap(findOutline).first
    }

    private func exerciseOutline(includeDrag: Bool) async throws {
        try await withTabs(count: 4) { controllers, host, outline, group in
            try await exerciseOutline(controllers, host, outline, group, includeDrag: includeDrag)
        }
    }

    private func exerciseOutline(
        _ controllers: [TerminalController],
        _ host: NSView,
        _ outline: NSOutlineView,
        _ group: NSWindowTabGroup,
        includeDrag: Bool
    ) async throws {
        for index in 0..<16 {
            // Repeat each target to cover clicking an already-selected row.
            let target = controllers[(index / 2 + 1) % controllers.count]
            let row = try #require(group.windows.firstIndex { $0 === target.window })
            outline.scrollRowToVisible(row)
            let source = try #require(outline.window)
            let rect = outline.rect(ofRow: row)
            let point = outline.convert(NSPoint(x: 65, y: rect.midY), to: nil)
            func event(_ type: NSEvent.EventType) throws -> NSEvent {
                try #require(NSEvent.mouseEvent(
                    with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: source.windowNumber,
                    context: nil, eventNumber: index, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1
                ))
            }
            let release = try event(.leftMouseUp)
            let postRelease: @MainActor () -> Void = { NSApp.postEvent(release, atStart: false) }
            if index.isMultiple(of: 4) {
                let timer = Timer(timeInterval: 0.075, repeats: false) { _ in
                    MainActor.assumeIsolated { postRelease() }
                }
                RunLoop.main.add(timer, forMode: .common)
            } else {
                postRelease()
            }
            NSApp.sendEvent(try event(.leftMouseDown))
            #expect(group.selectedWindow === target.window, "Selection must not wait for a deferred click action")
            if source !== target.window {
                #expect(target.window?.firstResponder === target.focusedSurface, "Click \(index) must accept the first keystroke on release")
            }
            try await Task.sleep(for: .milliseconds(60))
            #expect(group.selectedWindow === target.window, "Click \(index) selects its target")
            #expect(outline.window === target.window, "Click \(index) transfers the live outline")
            #expect(findOutline(host) === outline, "Click \(index) preserves outline identity")
            #expect(target.window?.firstResponder === target.focusedSurface, "Click \(index) restores terminal focus")
        }

        let currentWindow = try #require(outline.window)
        #expect(currentWindow.makeFirstResponder(outline))
        let down = try #require(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: currentWindow.windowNumber,
            context: nil, characters: "\u{F701}", charactersIgnoringModifiers: "\u{F701}",
            isARepeat: false, keyCode: 125
        ))
        outline.keyDown(with: down)
        try await Task.sleep(for: .milliseconds(80))
        #expect(outline.window?.firstResponder === outline)
        let enter = try #require(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: outline.window?.windowNumber ?? 0,
            context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
            isARepeat: false, keyCode: 36
        ))
        outline.keyDown(with: enter)
        try await Task.sleep(for: .milliseconds(80))
        let selectedController = try #require(group.selectedWindow?.windowController as? TerminalController)
        #expect(selectedController.window?.firstResponder === selectedController.focusedSurface)

        guard includeDrag else { return }

        func drag(from sourceRow: Int, to destination: NSPoint) async throws {
            try #require(CGPreflightPostEventAccess(), "Real drag tests require permission to post system mouse events")
            let dragWindow = try #require(outline.window)
            let sourceRect = outline.rect(ofRow: sourceRow)
            let screenHeight = try #require(NSScreen.screens.first).frame.maxY
            func screenPoint(_ point: NSPoint) -> CGPoint {
                let screen = dragWindow.convertPoint(toScreen: outline.convert(point, to: nil))
                return CGPoint(x: screen.x, y: screenHeight - screen.y)
            }
            let start = screenPoint(NSPoint(x: 65, y: sourceRect.midY))
            let finish = screenPoint(destination)
            func post(_ type: CGEventType, at point: CGPoint) throws {
                let event = try #require(CGEvent(mouseEventSource: nil, mouseType: type,
                                                mouseCursorPosition: point, mouseButton: .left))
                event.post(tap: .cghidEventTap)
            }
            let pasteboard = NSPasteboard(name: .drag)
            let previousChangeCount = pasteboard.changeCount
            try post(.mouseMoved, at: start)
            try await Task.sleep(for: .milliseconds(50))
            try post(.leftMouseDown, at: start)
            try await Task.sleep(for: .milliseconds(100))
            #expect(group.selectedWindow === group.windows[sourceRow])
            try post(.leftMouseDragged, at: CGPoint(x: start.x + 18, y: start.y))
            try await Task.sleep(for: .milliseconds(150))
            try post(.leftMouseDragged, at: finish)
            try await Task.sleep(for: .milliseconds(150))
            try post(.leftMouseUp, at: finish)
            try await waitForAppKit {
                pasteboard.changeCount > previousChangeCount &&
                    (outline as? NativeTabOutline)?.isDraggingTab == false &&
                    group.selectedWindow === selectedController.window &&
                    selectedController.window?.firstResponder === selectedController.focusedSurface
            }
            #expect(pasteboard.changeCount > previousChangeCount, "Exercise a real native drag session")
            #expect((outline as? NativeTabOutline)?.isDraggingTab == false)
            #expect(group.selectedWindow === selectedController.window)
            #expect(selectedController.window?.firstResponder === selectedController.focusedSurface)
        }

        let originalOrder = group.windows
        try await drag(from: originalOrder.count - 1, to: NSPoint(x: 65, y: outline.rect(ofRow: 0).minY + 1))
        #expect(group.windows == [try #require(originalOrder.last)] + originalOrder.dropLast())
        let reordered = group.windows
        try await drag(from: 0, to: NSPoint(x: 65, y: -20))
        #expect(group.windows == reordered, "Dropping on the header must cancel without reordering")
        #expect(findOutline(host) === outline)
    }
}
