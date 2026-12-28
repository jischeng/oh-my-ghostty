import AppKit
import Combine
import GhosttyKit
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct TerminalLinkHoverTests {
    private func makeController(split: Bool, command: String = "/bin/sleep 30") throws -> TerminalController {
        let app = try #require(NSApp.delegate as? AppDelegate)
        var config = Ghostty.SurfaceConfiguration()
        config.command = command
        config.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: config, tabLayout: .vertical)
        if split {
            let surface = try #require(controller.focusedSurface)
            _ = try #require(controller.newSplit(at: surface, direction: .right, baseConfig: config))
        }
        controller.showWindow(nil)
        return controller
    }

    @Test(arguments: [false, true])
    func trackingAreasSurviveHoverAndGeometryUpdates(split: Bool) async throws {
        let controller = try makeController(split: split)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        try await Task.sleep(for: .milliseconds(100))
        surface.updateTrackingAreas()
        let areas = surface.trackingAreas
        #expect(areas.contains { $0.options.contains([.cursorUpdate, .inVisibleRect, .activeInKeyWindow]) })
        #expect(areas.contains { $0.options.contains([.mouseMoved, .mouseEnteredAndExited, .inVisibleRect, .activeAlways]) })
        for shape in [GHOSTTY_MOUSE_SHAPE_POINTER, GHOSTTY_MOUSE_SHAPE_TEXT, GHOSTTY_MOUSE_SHAPE_POINTER] {
            surface.setCursorShape(shape)
            surface.hoverUrl = shape == GHOSTTY_MOUSE_SHAPE_POINTER ? "https://example.com" : nil
            surface.updateTrackingAreas()
            #expect(surface.trackingAreas == areas, "Hover must not replace tracking areas and synthesize mouse exits")
        }
        surface.setFrameSize(CGSize(width: surface.frame.width + 10, height: surface.frame.height + 10))
        surface.updateTrackingAreas()
        #expect(surface.trackingAreas == areas, "inVisibleRect already follows geometry changes")
    }

    @Test func cursorUpdateUsesCurrentCoreShape() throws {
        let controller = try makeController(split: false)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        let previousCursor = NSCursor.current
        defer { previousCursor.set() }
        let event = try #require(NSEvent.enterExitEvent(with: .cursorUpdate, location: .zero,
            modifierFlags: .command, timestamp: 0, windowNumber: surface.window?.windowNumber ?? 0,
            context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        for shape in [GHOSTTY_MOUSE_SHAPE_POINTER, GHOSTTY_MOUSE_SHAPE_TEXT] {
            surface.setCursorShape(shape)
            NSCursor.arrow.set() // Simulate an ancestor/hosting view resetting the cursor.
            surface.cursorUpdate(with: event)
            #expect(NSCursor.current == surface.pointerStyle.cursor)
        }
    }

    @Test func linkHoverShowsHintWithoutChangingCursor() throws {
        let controller = try makeController(split: false)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        surface.setCursorShape(GHOSTTY_MOUSE_SHAPE_TEXT)
        var styles = 0
        var hovers = 0
        let styleToken = surface.$pointerStyle.dropFirst().sink { _ in styles += 1 }
        let hoverToken = surface.$isHoveringLink.dropFirst().sink { _ in hovers += 1 }
        defer { styleToken.cancel(); hoverToken.cancel() }
        for _ in 0..<10 { surface.setCursorShape(GHOSTTY_MOUSE_SHAPE_POINTER) }
        #expect(styles == 0, "Links must not switch the cursor to a pointing hand")
        #expect(surface.pointerStyle == .horizontalText)
        #expect(surface.isHoveringLink)
        #expect(hovers == 1, "Moving across one link must not republish per cell")
        surface.setCursorShape(GHOSTTY_MOUSE_SHAPE_TEXT)
        #expect(!surface.isHoveringLink)
        #expect(hovers == 2)
        #expect(styles == 0)
    }

    @Test func modifierReleaseClearsHintWhileComposerOwnsFirstResponder() async throws {
        let controller = try makeController(split: true)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        let window = try #require(controller.window)
        let composer = NSTextView(frame: NSRect(x: 0, y: 0, width: 100, height: 30))
        window.contentView?.addSubview(composer)
        window.makeFirstResponder(composer)
        surface.updateLinkHoverModifiers(.command)
        surface.setCursorShape(GHOSTTY_MOUSE_SHAPE_POINTER)
        surface.hoverUrl = "https://example.com"
        #expect(surface.isHoveringLink && surface.linkHintCommandPressed)
        let release = try #require(NSEvent.keyEvent(with: .flagsChanged, location: .zero,
            modifierFlags: [], timestamp: 1, windowNumber: window.windowNumber,
            context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 0x37))
        NSApp.sendEvent(release)
        #expect(window.firstResponder === composer)
        #expect(!surface.linkHintCommandPressed)
        #expect(!surface.isHoveringLink)
        #expect(surface.hoverUrl == nil)
        // A delayed core cursor callback cannot bring the chip back after key-up.
        surface.setCursorShape(GHOSTTY_MOUSE_SHAPE_POINTER)
        #expect(!surface.linkHintCommandPressed)
        surface.updateLinkHoverModifiers(.command)
        NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: NSApp)
        #expect(!surface.linkHintCommandPressed && !surface.isHoveringLink)
    }

    @Test func linkHintStaysInsideSurface() {
        let container = CGSize(width: 400, height: 300)
        let chip = CGSize(width: 90, height: 20)
        // AppKit y=290 is near the top; the chip sits below-right of the cursor.
        let normal = SurfaceLinkHint.origin(for: CGPoint(x: 100, y: 290), chip: chip, container: container)
        #expect(normal == CGPoint(x: 114, y: 28))
        // Near the bottom-right corner it flips to the top-left of the cursor.
        let corner = SurfaceLinkHint.origin(for: CGPoint(x: 390, y: 5), chip: chip, container: container)
        #expect(corner.x + chip.width <= 390)
        #expect(corner.y + chip.height <= 295)
        #expect(corner.x >= SurfaceLinkHint.edgeInset && corner.y >= SurfaceLinkHint.edgeInset)
    }

    @Test(arguments: [false, true])
    func linkHoverKeepsSurfaceAsHitTarget(split: Bool) async throws {
        let controller = try makeController(split: split)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        let content = try #require(controller.window?.contentView)
        try await Task.sleep(for: .milliseconds(100))
        for url in [nil, "https://example.com", nil] as [String?] {
            surface.hoverUrl = url
            try await Task.sleep(for: .milliseconds(100))
            content.layoutSubtreeIfNeeded()
            for fraction in [0.25, 0.5, 0.75] {
                let point = NSPoint(x: surface.bounds.midX, y: surface.bounds.height * fraction)
                #expect(content.hitTest(surface.convert(point, to: content)) === surface,
                    "Hover banner must not intercept terminal mouse events")
            }
        }
    }

    @Test func linkCheckResolvesAgainstSourcePaneFilesystem() async throws {
        let controller = try makeController(split: false)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.focusedSurface)
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data().write(to: dir.appending(path: "env"))
        let existing = TerminalPathOpener.resolve("env", from: surface, baseDirectory: dir.path)
        #expect(existing?.path == dir.appending(path: "env").path)
        let kind = try await existing?.filesystem.itemType(at: existing?.path ?? "")
        #expect(kind == .file)
        let missing = try #require(TerminalPathOpener.resolve("missing.swift", from: surface, baseDirectory: dir.path))
        #expect(try await missing.filesystem.itemType(at: missing.path) == nil)
        // Unknown output cwd: relative candidates never resolve, so they stay unlinked.
        #expect(TerminalPathOpener.resolve("env", from: surface, baseDirectory: "") == nil)
        // Replies for candidates the core never requested are ignored safely.
        TerminalLinkChecker.check(url: "env", baseDirectory: dir.path, from: surface)
        try await Task.sleep(for: .milliseconds(100))
    }

    @Test(arguments: [false, true])
    func releasingCommandDuringPreeditClearsLinkHover(split: Bool) async throws {
        // OSC8 requires Command independently of user-configured URL regexes.
        let controller = try makeController(split: split,
            command: "/bin/sh -c 'printf \"\\033]8;;https://example.com\\007hover-target\\033]8;;\\007\\n\"; sleep 30'")
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let window = try #require(controller.window)
        let surface = try #require(split ? Array(controller.surfaceTree).last : controller.focusedSurface)
        for _ in 0..<100 {
            if window.firstResponder === surface { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(window.firstResponder === surface)
        for _ in 0..<100 {
            if surface.cachedScreenContents.get().contains("hover-target") { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(surface.cachedScreenContents.get().contains("hover-target"))
        surface.setMarkedText("zhong", selectedRange: NSRange(location: 5, length: 0),
                              replacementRange: NSRange(location: NSNotFound, length: 0))
        try #require(surface.hasMarkedText())
        // Locate the rendered link without assuming the user's font or padding.
        var location = NSPoint.zero
        for offset in stride(from: 5.0, through: 150.0, by: 5.0) {
            location = surface.convert(NSPoint(x: 80, y: surface.bounds.height - offset), to: nil)
            let move = try #require(NSEvent.mouseEvent(with: .mouseMoved, location: location,
                modifierFlags: .command, timestamp: 0, windowNumber: surface.window?.windowNumber ?? 0,
                context: nil, eventNumber: 0, clickCount: 0, pressure: 0))
            surface.mouseMoved(with: move)
            try await Task.sleep(for: .milliseconds(20))
            if surface.isHoveringLink { break }
        }
        try #require(surface.isHoveringLink)
        let release = try #require(NSEvent.keyEvent(with: .flagsChanged, location: location,
            modifierFlags: [], timestamp: 1, windowNumber: surface.window?.windowNumber ?? 0,
            context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 0x37))
        surface.flagsChanged(with: release)
        for _ in 0..<100 {
            if !surface.isHoveringLink && surface.hoverUrl == nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(!surface.isHoveringLink)
        #expect(surface.hoverUrl == nil)
        #expect(surface.hasMarkedText(), "Updating hover must not cancel IME composition")
        surface.unmarkText()
        #expect(!surface.isHoveringLink)
    }

    @Test func splitZoomRestoresResponderHoverHintAndAllowsCommandLinkClick() async throws {
        let controller = try makeController(
            split: true,
            command: "/bin/sh -c 'printf \"\\033]8;;https://example.com\\007zoom-link\\033]8;;\\007\\n\"; sleep 30'"
        )
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let window = try #require(controller.window)
        let surface = try #require(controller.focusedSurface)
        for _ in 0..<100 {
            if surface.cachedScreenContents.get().contains("zoom-link") { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(surface.cachedScreenContents.get().contains("zoom-link"))

        #expect(surface.surfaceModel?.perform(action: "toggle_split_zoom") == true)
        try await Task.sleep(for: .milliseconds(120))
        window.contentView?.layoutSubtreeIfNeeded()
        #expect(controller.surfaceTree.zoomed != nil)
        #expect(window.firstResponder === surface)

        // Simulate pointer motion inside the newly mounted zoomed surface without mouseEntered firing.
        let exitEvent = try #require(NSEvent.enterExitEvent(
            with: .mouseExited,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 0,
            trackingNumber: 0,
            userData: nil
        ))
        surface.mouseExited(with: exitEvent)
        #expect(!surface.mouseOverSurface && surface.mouseLocationInSurface == nil)
        var linkLocation = NSPoint.zero
        for offset in stride(from: 5.0, through: 150.0, by: 5.0) {
            linkLocation = surface.convert(NSPoint(x: 40, y: surface.bounds.height - offset), to: nil)
            let move = try #require(NSEvent.mouseEvent(
                with: .mouseMoved,
                location: linkLocation,
                modifierFlags: .command,
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 0,
                pressure: 0
            ))
            surface.mouseMoved(with: move)
            try await Task.sleep(for: .milliseconds(20))
            if surface.isHoveringLink { break }
        }
        #expect(surface.mouseOverSurface)
        #expect(surface.mouseLocationInSurface != nil)
        #expect(surface.linkHintCommandPressed)
        #expect(surface.isHoveringLink)

        // Even if another control temporarily owns firstResponder (or firstResponder was displaced),
        // a pure Command-click on a hovered link must pass through instead of being swallowed.
        let composer = NSTextView(frame: NSRect(x: 0, y: 0, width: 40, height: 20))
        window.contentView?.addSubview(composer)
        defer { composer.removeFromSuperview() }
        window.makeFirstResponder(composer)
        try #require(window.firstResponder === composer)

        let cmdClick = try #require(NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: linkLocation,
            modifierFlags: .command,
            timestamp: 1,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 1
        ))
        let forwarded = surface.localEventLeftMouseDown(cmdClick, isAppActive: true, isKeyWindow: true)
        #expect(forwarded === cmdClick)
        #expect(!surface.suppressLeftMouseUntilRelease)
        #expect(window.firstResponder === surface)

        // Contrast: a plain click without Command from another control still transfers focus only.
        window.makeFirstResponder(composer)
        let plainClick = try #require(NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: linkLocation,
            modifierFlags: [],
            timestamp: 2,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 2,
            clickCount: 1,
            pressure: 1
        ))
        #expect(surface.localEventLeftMouseDown(plainClick, isAppActive: true, isKeyWindow: true) === plainClick)
        #expect(surface.suppressLeftMouseUntilRelease)
        #expect(window.firstResponder === surface)
    }

    @Test func mouseMovedWithoutCommandSkipsRedundantLocationPublishingOutsideGrabHandle() throws {
        let controller = try makeController(split: false)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let window = try #require(controller.window)
        let surface = try #require(controller.focusedSurface)
        window.contentView?.layoutSubtreeIfNeeded()
        #expect(surface.bounds.height > 120)

        let exitEvent = try #require(NSEvent.enterExitEvent(
            with: .mouseExited,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 0,
            trackingNumber: 0,
            userData: nil
        ))
        surface.mouseExited(with: exitEvent)
        #expect(surface.mouseLocationInSurface == nil)

        var publishedUpdates = 0
        let cancellable = surface.$mouseLocationInSurface.dropFirst().sink { _ in
            publishedUpdates += 1
        }
        defer { cancellable.cancel() }

        for delta in 0..<6 {
            let localPoint = NSPoint(x: 40 + CGFloat(delta), y: 40 + CGFloat(delta))
            let move = try #require(NSEvent.mouseEvent(
                with: .mouseMoved,
                location: surface.convert(localPoint, to: nil),
                modifierFlags: [],
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 0,
                clickCount: 0,
                pressure: 0
            ))
            surface.mouseMoved(with: move)
        }
        #expect(surface.mouseOverSurface)
        #expect(surface.mouseLocationInSurface == nil)
        #expect(publishedUpdates == 0, "Plain mouse moves outside the grab-handle band must not republish @Published location")

        // Entering the top grab-handle hover band publishes location so split drag handle reveals.
        let topBandPoint = NSPoint(x: surface.bounds.midX, y: surface.bounds.height - 6)
        let enterTopBand = try #require(NSEvent.mouseEvent(
            with: .mouseMoved,
            location: surface.convert(topBandPoint, to: nil),
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 0,
            clickCount: 0,
            pressure: 0
        ))
        surface.mouseMoved(with: enterTopBand)
        #expect(surface.mouseLocationInSurface != nil)

        // Leaving the top band clears mouseLocationInSurface back to nil, and pressing Cmd restores live location.
        let bodyPoint = NSPoint(x: 55, y: 50)
        let leaveTopBand = try #require(NSEvent.mouseEvent(
            with: .mouseMoved,
            location: surface.convert(bodyPoint, to: nil),
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 0,
            clickCount: 0,
            pressure: 0
        ))
        surface.mouseMoved(with: leaveTopBand)
        #expect(surface.mouseLocationInSurface == nil)

        surface.updateLinkHoverModifiers(.command)
        #expect(surface.mouseLocationInSurface == bodyPoint)
    }

    @Test func immediateCommandClickOnUnverifiedPathOpensWithoutPriorHover() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let notes = root.appendingPathComponent("notes")
        try FileManager.default.createDirectory(at: notes, withIntermediateDirectories: true)
        let targetFile = notes.appendingPathComponent("fast-click.md")
        try "# Fast Click\n".write(to: targetFile, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: root) }

        let settings = OhMyGhosttySettings.shared
        let oldDestination = settings.editorFileOpenDestination
        settings.editorFileOpenDestination = .currentPane
        defer { settings.editorFileOpenDestination = oldDestination }

        let app = try #require(NSApp.delegate as? AppDelegate)
        var config = Ghostty.SurfaceConfiguration()
        config.workingDirectory = root.path
        config.command = "/bin/sh -c 'printf \"notes/fast-click.md#fast-click\\n\"; sleep 30'"
        let controller = TerminalController(app.ghostty, withBaseConfig: config, tabLayout: .vertical)
        let window = try #require(controller.window)
        defer {
            EditorWorkspaceStore.shared.remove(tabID: controller.tabSessionID)
            window.delegate = nil
            window.close()
        }
        controller.showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        let surface = try #require(controller.focusedSurface)
        surface.pwd = root.path

        for _ in 0..<100 {
            if surface.cachedScreenContents.get().contains("notes/fast-click.md#fast-click") { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(surface.cachedScreenContents.get().contains("notes/fast-click.md#fast-click"))
        window.contentView?.layoutSubtreeIfNeeded()

        let targetLocalPoint = try linkPoint(in: surface)
        let windowLocation = surface.convert(targetLocalPoint, to: nil)

        // Ensure first Cmd+Click is NOT swallowed even when another control owns firstResponder
        // and no prior Cmd+hover verification has run.
        let composer = NSTextView(frame: NSRect(x: 0, y: 0, width: 40, height: 20))
        window.contentView?.addSubview(composer)
        defer { composer.removeFromSuperview() }
        window.makeFirstResponder(composer)
        #expect(!surface.isHoveringLink)

        let downEvent = try #require(NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: windowLocation,
            modifierFlags: .command,
            timestamp: 1,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 10,
            clickCount: 1,
            pressure: 1
        ))
        let upEvent = try #require(NSEvent.mouseEvent(
            with: .leftMouseUp,
            location: windowLocation,
            modifierFlags: .command,
            timestamp: 1.02,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 10,
            clickCount: 1,
            pressure: 0
        ))

        let routedDown = surface.localEventLeftMouseDown(downEvent, isAppActive: true, isKeyWindow: true)
        #expect(routedDown === downEvent)
        surface.mouseDown(with: downEvent)
        surface.mouseUp(with: upEvent)

        let workspace = EditorWorkspaceStore.shared.workspace(
            for: controller.tabSessionID,
            surfaceID: surface.id
        )
        for _ in 0..<100 {
            if workspace.selectedDocument != nil, !workspace.isLoading { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let openedPath = try #require(workspace.selectedDocument?.path)
        #expect(
            URL(fileURLWithPath: openedPath).resolvingSymlinksInPath()
                == targetFile.resolvingSymlinksInPath()
        )
        #expect(workspace.selectedDocument?.text == "# Fast Click\n")
    }

    @Test(.tags(.interactiveDesktop))
    func commandHoverRemainsStable() async throws {
        for split in [false, true] {
            try await checkCommandHover(split: split)
        }
    }

    private func linkPoint(in surface: Ghostty.SurfaceView) throws -> NSPoint {
        let rawSurface = try #require(surface.surface)
        var clickLocalPoint: NSPoint?
        for offset in stride(from: 6.0, through: 160.0, by: 4.0) {
            let candidate = NSPoint(x: 40, y: surface.bounds.height - offset)
            if ghostty_surface_omg_has_link_candidate(
                rawSurface,
                candidate.x,
                surface.frame.height - candidate.y
            ) {
                clickLocalPoint = candidate
                break
            }
        }
        return try #require(clickLocalPoint)
    }

    private func checkCommandHover(split: Bool) async throws {
        try #require(CGPreflightPostEventAccess(),
                     "Desktop hover test requires permission to post mouse and keyboard events.")
        let controller = try makeController(split: split,
            command: "/bin/sh -c 'printf \"https://example.com\\n\"; sleep 30'")
        let window = try #require(controller.window)
        defer { window.delegate = nil; window.close() }
        for _ in 0..<20 {
            NSApp.activate()
            window.makeKeyAndOrderFront(nil)
            try await Task.sleep(for: .milliseconds(100))
            if NSApp.isActive && window.isKeyWindow { break }
        }
        try #require(NSApp.isActive && window.isKeyWindow && window.isOnActiveSpace,
            "Desktop hover test needs an unlocked desktop and the test window in foreground")
        let surface = try #require(controller.focusedSurface)
        try await waitForAppKit { surface.cachedScreenContents.get().contains("https://example.com") }
        window.contentView?.layoutSubtreeIfNeeded()
        let point = window.convertPoint(toScreen: surface.convert(try linkPoint(in: surface), to: nil))
        let screenHeight = try #require(NSScreen.screens.first).frame.height
        let original = NSEvent.mouseLocation
        defer {
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                mouseCursorPosition: CGPoint(x: original.x, y: screenHeight - original.y),
                mouseButton: .left)?.post(tap: .cghidEventTap)
        }
        let start = window.convertPoint(toScreen: surface.convert(NSPoint(x: surface.bounds.midX, y: surface.bounds.midY), to: nil))
        let enter = try #require(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
            mouseCursorPosition: CGPoint(x: start.x, y: screenHeight - start.y), mouseButton: .left))
        enter.flags = []
        enter.post(tap: .cghidEventTap)
        try await waitForAppKit { surface.mouseOverSurface }
        for _ in 0..<20 {
            let event = try #require(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                mouseCursorPosition: CGPoint(x: point.x, y: screenHeight - point.y), mouseButton: .left))
            event.flags = .maskCommand
            event.post(tap: .cghidEventTap)
            try await Task.sleep(for: .milliseconds(50))
            #expect(surface.isHoveringLink)
            #expect(surface.pointerStyle != .link)
            #expect(surface.mouseOverSurface)
        }
        let release = try #require(CGEvent(keyboardEventSource: nil, virtualKey: 0x37, keyDown: false))
        release.type = .flagsChanged
        release.flags = []
        release.post(tap: .cghidEventTap)
        try await waitForAppKit { !surface.linkHintCommandPressed && !surface.isHoveringLink }
        #expect(surface.hoverUrl == nil, "Command release must hide the hint without moving the pointer.")
    }
}
