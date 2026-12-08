import AppKit
import SwiftUI
import Testing
@testable import Ghostty

@MainActor
struct TerminalSurfaceResizeFreezeTests {
    private struct MountProbe: NSViewRepresentable {
        let view: NSView
        func makeNSView(context: Context) -> NSView { view }
        func updateNSView(_ view: NSView, context: Context) {}
    }

    private func makeSurface(
        ghosttyApp: Ghostty.App,
        remoteSSH: Bool
    ) throws -> Ghostty.SurfaceView {
        let appHandle = try #require(ghosttyApp.app)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let surface = Ghostty.SurfaceView(appHandle, baseConfig: configuration)
        if remoteSSH {
            let connection = try GitSSHConnection(destination: "devbox")
            surface.runtimeDescriptor = SessionRuntimeDescriptor(
                connection: connection,
                revision: "test",
                policy: .init()
            )
        }
        return surface
    }

    @Test func sharedHelperFreezesOnlyCommittedResizeSurfacesInWindowAndSplitTree() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)

        let plainSurface = try makeSurface(ghosttyApp: app.ghostty, remoteSSH: false)
        let remoteSurface = try makeSurface(ghosttyApp: app.ghostty, remoteSSH: true)
        defer {
            plainSurface.releaseAllRenderFreezes()
            remoteSurface.releaseAllRenderFreezes()
        }

        var plainFreezeCount = 0
        var remoteFreezeCount = 0
        plainSurface.onRenderFreezeChangeForTesting = { frozen in
            if frozen { plainFreezeCount += 1 }
        }
        remoteSurface.onRenderFreezeChangeForTesting = { frozen in
            if frozen { remoteFreezeCount += 1 }
        }

        let root = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        root.addSubview(plainSurface)
        root.addSubview(remoteSurface)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = root
        defer { window.contentView = nil; window.close() }

        let windowAcquired = TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreeze(in: window)
        #expect(windowAcquired == 1)
        #expect(plainFreezeCount == 0)
        #expect(remoteFreezeCount == 1)

        remoteSurface.releaseAllRenderFreezes()

        let tree = try SplitTree<Ghostty.SurfaceView>(view: plainSurface)
            .inserting(view: remoteSurface, at: plainSurface, direction: .right)
        let treeAcquired = TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreeze(in: tree)
        #expect(treeAcquired == 1)
        #expect(plainFreezeCount == 0)
        #expect(remoteFreezeCount == 2)
    }

    @Test func nativeTerminalShellFreezesCommittedSurfaceBeforeResizeEnd() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let surface = try makeSurface(ghosttyApp: app.ghostty, remoteSSH: true)
        defer { surface.releaseAllRenderFreezes() }

        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1000, height: 600))
        shell.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1000, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = shell
        defer { window.contentView = nil; window.close() }

        var events: [String] = []
        surface.onRenderFreezeChangeForTesting = { frozen in
            events.append(frozen ? "freeze" : "unfreeze")
        }
        let endToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didEnd,
            object: window,
            queue: nil
        ) { _ in
            events.append("resizeEnd")
        }
        defer { NotificationCenter.default.removeObserver(endToken) }

        func update(leadingVisible: Bool) {
            shell.update(
                leading: AnyView(Color.red),
                center: AnyView(MountProbe(view: surface)),
                trailing: AnyView(Color.blue),
                layout: .init(
                    leadingWidth: 200,
                    trailingWidth: 300,
                    leadingVisible: leadingVisible,
                    trailingVisible: false
                )
            )
            shell.layoutSubtreeIfNeeded()
        }

        update(leadingVisible: true)
        #expect(events.isEmpty)

        let start = CACurrentMediaTime()
        update(leadingVisible: false)
        shell.stepTransitionForTesting(now: start + 0.25)
        #expect(events == ["freeze", "resizeEnd"])
    }

    @Test func sidebarResizeInteractionFreezesCommittedSurfaceBeforeResizeEnd() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let surface = try makeSurface(ghosttyApp: app.ghostty, remoteSSH: true)
        defer { surface.releaseAllRenderFreezes() }

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        let interaction = SidebarResizeInteraction.DragView(
            currentWidth: { 220 },
            resize: { _, _ in },
            direction: .leading,
            defersTerminalResize: true
        )
        interaction.frame = NSRect(x: 220, y: 0, width: 4, height: 600)
        container.addSubview(surface)
        container.addSubview(interaction)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        var events: [String] = []
        surface.onRenderFreezeChangeForTesting = { frozen in
            events.append(frozen ? "freeze" : "unfreeze")
        }
        let endToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didEnd,
            object: window,
            queue: nil
        ) { _ in
            events.append("resizeEnd")
        }
        defer { NotificationCenter.default.removeObserver(endToken) }

        let downEvent = try #require(NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: NSPoint(x: 222, y: 300),
            modifierFlags: [],
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 1
        ))
        let upEvent = try #require(NSEvent.mouseEvent(
            with: .leftMouseUp,
            location: NSPoint(x: 260, y: 300),
            modifierFlags: [],
            timestamp: 0.05,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: 2,
            clickCount: 1,
            pressure: 0
        ))

        interaction.mouseDown(with: downEvent)
        interaction.mouseUp(with: upEvent)

        try await waitForAppKit(timeout: .seconds(1)) {
            events == ["freeze", "resizeEnd"]
        }
    }

    @Test func baseTerminalControllerSplitOperationsFreezeSiblingCommittedSurfaces() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let controller = TerminalController(app.ghostty)
        defer { controller.close() }

        let primary = try #require(controller.surfaceTree.root?.leftmostLeaf())
        let connection = try GitSSHConnection(destination: "devbox")
        primary.runtimeDescriptor = SessionRuntimeDescriptor(
            connection: connection,
            revision: "test",
            policy: .init()
        )
        defer { primary.releaseAllRenderFreezes() }

        var events: [String] = []
        primary.onRenderFreezeChangeForTesting = { frozen in
            events.append(frozen ? "freeze" : "unfreeze")
        }
        let endToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didEnd,
            object: controller.window,
            queue: nil
        ) { _ in
            events.append("resizeEnd")
        }
        defer { NotificationCenter.default.removeObserver(endToken) }

        // 1. newSplit freezes existing committed sibling before surfaceTree mutates.
        let split = try #require(controller.newSplit(at: primary, direction: .right))
        #expect(events == ["freeze"])
        primary.releaseAllRenderFreezes()
        events.removeAll()

        // 2. performSplitAction(.resizeEnded) freezes before didEnd fires.
        controller.performSplitAction(.resizeBegan)
        controller.performSplitAction(.resizeEnded)
        #expect(events == ["freeze", "resizeEnd"])
        primary.releaseAllRenderFreezes()
        events.removeAll()

        // 3. equalizeSplits freezes committed surfaces in the split tree.
        NotificationCenter.default.post(name: Ghostty.Notification.didEqualizeSplits, object: primary)
        #expect(events == ["freeze"])
        primary.releaseAllRenderFreezes()
        events.removeAll()

        // 4. closing a sibling freezes surviving committed surfaces.
        controller.closeSurface(split, withConfirmation: false)
        #expect(events == ["freeze"])
    }
}
