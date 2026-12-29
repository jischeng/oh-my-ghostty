import AppKit
import Combine
import IOSurface
import SwiftUI
import Testing
@testable import Ghostty

@MainActor
struct NativeTerminalShellTests {
    @Test func oneNativeBackdropPaintsOnlyVisibleSidebars() throws {
        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        let fill = NSColor(displayP3Red: 26 / 217, green: 26 / 217, blue: 38 / 217, alpha: 217 / 255)
        func update(_ left: Bool, _ right: Bool) {
            shell.update(leading: AnyView(Color.clear), center: AnyView(Color.clear), trailing: AnyView(Color.clear),
                         layout: .init(leadingWidth: 201, trailingWidth: 320,
                                       leadingVisible: left, trailingVisible: right), background: fill)
            shell.layoutSubtreeIfNeeded()
        }
        update(true, true)
        let path = try #require(shell.chromeBackdrop.path)
        #expect(shell.chromeBackdrop.fillColor == fill.cgColor)
        #expect(path.contains(.init(x: 100, y: 300)))
        #expect(path.contains(.init(x: 900, y: 300)))
        #expect(!path.contains(.init(x: 500, y: 300)), "The terminal must not receive a second background fill")
        update(false, true)
        let rightOnly = try #require(shell.chromeBackdrop.path)
        #expect(!rightOnly.contains(.init(x: 100, y: 300)))
        #expect(rightOnly.contains(.init(x: 900, y: 300)))
        update(false, false)
        #expect(shell.chromeBackdrop.isHidden)
        #expect(shell.chromeBackdrop.path?.isEmpty == true)
    }

    private func makeTestSurface(app: Ghostty.App) throws -> Ghostty.SurfaceView {
        let ghosttyApp = try #require(app.app)
        let connection = try GitSSHConnection(destination: "devbox")
        let source = SessionRuntimeDescriptor(connection: connection, revision: "rev-a", policy: .init())
        let target = SessionRuntimeDescriptor(connection: connection, revision: "rev-b", policy: .init())
        let handoff = SessionRuntimeRevisionHandoffContext(
            paneID: UUID(),
            sourceDescriptor: source,
            targetDescriptor: target,
            savedWorkingDirectory: "/tmp",
            savedAgentResume: nil
        )
        return Ghostty.SurfaceView(ghosttyApp, pendingRevisionHandoff: handoff)
    }

    private func makeTestIOSurface() throws -> IOSurface {
        try #require(IOSurface(properties: [
            .width: 4,
            .height: 4,
            .bytesPerElement: 4,
            .pixelFormat: kCVPixelFormatType_32BGRA,
        ]))
    }

    @Test func centerBackdropCoversColdStartupUntilFirstSurfaceFrameThenStopsDoublePainting() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let surface = try makeTestSurface(app: app.ghostty)
        let iosurface = try makeTestIOSurface()
        let fill = NSColor(displayP3Red: 26 / 217, green: 26 / 217, blue: 38 / 217, alpha: 217 / 255)
        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        var editorCovering = false

        func update(_ left: Bool, _ right: Bool) {
            shell.update(
                leading: AnyView(Color.clear),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.clear),
                layout: .init(leadingWidth: 201, trailingWidth: 320,
                              leadingVisible: left, trailingVisible: right),
                background: fill,
                fillsCenterUntilSurfaceReady: true,
                trackedSurfaces: [surface],
                isEditorCoveringSurface: { $0 == surface.id && editorCovering }
            )
            shell.layoutSubtreeIfNeeded()
        }

        // Cold startup before SwiftUI mounts the SurfaceView: center must be filled
        // alongside the sidebars so a non-opaque window never flashes transparent.
        update(true, true)
        let unmountedPath = try #require(shell.chromeBackdrop.path)
        #expect(unmountedPath.contains(.init(x: 100, y: 300)))
        #expect(unmountedPath.contains(.init(x: 500, y: 300)))
        #expect(unmountedPath.contains(.init(x: 900, y: 300)))
        #expect(!shell.chromeBackdrop.isHidden)

        // Even with both sidebars hidden, the unmounted center still gets the fallback fill.
        update(false, false)
        #expect(!shell.chromeBackdrop.isHidden)
        #expect(try #require(shell.chromeBackdrop.path).contains(.init(x: 500, y: 300)))

        // Mount the surface inside centerHost with a backing layer but no IOSurface yet.
        update(true, true)
        let backingLayer = CALayer()
        surface.layer = backingLayer
        surface.wantsLayer = true
        surface.autoresizingMask = [.width, .height]
        surface.frame = shell.centerHost.bounds
        shell.centerHost.addSubview(surface)
        shell.layoutSubtreeIfNeeded()
        #expect(try #require(shell.chromeBackdrop.path).contains(.init(x: 500, y: 300)))

        // First IOSurface arrives on main thread: KVO must synchronously punch out
        // the center without waiting for another layout pass.
        backingLayer.contents = iosurface
        let presentedPath = try #require(shell.chromeBackdrop.path)
        #expect(presentedPath.contains(.init(x: 100, y: 300)))
        #expect(presentedPath.contains(.init(x: 900, y: 300)))
        #expect(!presentedPath.contains(.init(x: 500, y: 300)),
                "Once IOSurface is presented, center must not be double-painted")

        let nextFrame = try makeTestIOSurface()
        backingLayer.contents = nextFrame
        #expect(shell.chromeBackdrop.path === presentedPath)

        // With sidebars hidden and IOSurface presented, chromeBackdrop hides completely.
        update(false, false)
        #expect(shell.chromeBackdrop.isHidden)
        #expect(shell.chromeBackdrop.path?.isEmpty == true)

        // Editor covering an unready surface already paints its own chrome; never double-paint.
        backingLayer.contents = nil
        #expect(try #require(shell.chromeBackdrop.path).contains(.init(x: 500, y: 300)))
        editorCovering = true
        shell.refreshCenterBackdrop()
        #expect(shell.chromeBackdrop.isHidden)
        editorCovering = false

        // Surface that already has an IOSurface before mount drops the center fallback
        // as soon as post-mount sync notifies the enclosing shell.
        surface.removeFromSuperview()
        backingLayer.contents = iosurface
        shell.layoutSubtreeIfNeeded()
        #expect(try #require(shell.chromeBackdrop.path).contains(.init(x: 500, y: 300)))
        shell.centerHost.addSubview(surface)
        surface.notifyEnclosingTerminalShellBackdrop()
        #expect(shell.chromeBackdrop.isHidden)
    }

    @Test func centerBackdropTracksSplitPanesIndependentlyUntilEachPresentsAnIOSurface() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let leftPane = try makeTestSurface(app: app.ghostty)
        let rightPane = try makeTestSurface(app: app.ghostty)
        let iosurface = try makeTestIOSurface()
        let leftLayer = CALayer()
        let rightLayer = CALayer()
        leftPane.layer = leftLayer
        leftPane.wantsLayer = true
        rightPane.layer = rightLayer
        rightPane.wantsLayer = true

        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        shell.update(
            leading: AnyView(Color.clear),
            center: AnyView(Color.clear),
            trailing: AnyView(Color.clear),
            layout: .init(leadingWidth: 200, trailingWidth: 200,
                          leadingVisible: false, trailingVisible: false),
            background: .black.withAlphaComponent(0.85),
            fillsCenterUntilSurfaceReady: true,
            trackedSurfaces: [leftPane, rightPane]
        )
        shell.layoutSubtreeIfNeeded()

        leftPane.frame = NSRect(x: 0, y: 0, width: 500, height: 600)
        rightPane.frame = NSRect(x: 500, y: 0, width: 500, height: 600)
        shell.centerHost.addSubview(leftPane)
        shell.centerHost.addSubview(rightPane)
        shell.layoutSubtreeIfNeeded()

        // Both panes unready -> both halves covered.
        let bothUnready = try #require(shell.chromeBackdrop.path)
        #expect(bothUnready.contains(.init(x: 250, y: 300)))
        #expect(bothUnready.contains(.init(x: 750, y: 300)))

        // Left pane presents first -> left punched out, right still covered.
        leftLayer.contents = iosurface
        let rightOnly = try #require(shell.chromeBackdrop.path)
        #expect(!rightOnly.contains(.init(x: 250, y: 300)))
        #expect(rightOnly.contains(.init(x: 750, y: 300)))

        // Right pane presents -> both punched out, backdrop hidden.
        rightLayer.contents = iosurface
        #expect(shell.chromeBackdrop.isHidden)
        #expect(shell.chromeBackdrop.path?.isEmpty == true)
    }

    private struct InputProbe: NSViewRepresentable {
        let input: NSTextView
        func makeNSView(context: Context) -> NSTextView { input }
        func updateNSView(_ view: NSTextView, context: Context) {}
    }

    @Test func hidingInspectorRestoresTheOwningContentResponder() async throws {
        let shell = TerminalShellNativeView()
        let contentInput = NSTextView(), inspectorInput = NSTextView()
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 500),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = shell
        defer { window.contentView = nil; window.close() }
        func update(_ visible: Bool) {
            shell.update(leading: AnyView(Color.clear),
                         center: AnyView(InputProbe(input: contentInput)),
                         trailing: AnyView(InputProbe(input: inspectorInput)),
                         layout: .init(leadingWidth: 200, trailingWidth: 320,
                                       leadingVisible: false, trailingVisible: visible))
            shell.layoutSubtreeIfNeeded()
        }
        update(true)
        try await Task.sleep(for: .milliseconds(60))
        #expect(window.makeFirstResponder(contentInput))
        NotificationCenter.default.post(name: NSWindow.didUpdateNotification, object: window)
        #expect(window.makeFirstResponder(inspectorInput))
        update(false)
        #expect(window.firstResponder === contentInput)
        #expect(shell.trailingHost?.isHidden == true)
    }

    @Test func accessoryTogglesRetainContentInspectorAndLeadingSidebar() throws {
        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1000, height: 600))
        func update(_ left: Bool, _ right: Bool) {
            shell.update(leading: AnyView(Color.red), center: AnyView(Color.clear), trailing: AnyView(Color.blue),
                         layout: .init(leadingWidth: 201, trailingWidth: 320, leadingVisible: left, trailingVisible: right))
            shell.layoutSubtreeIfNeeded()
        }
        update(false, false)
        #expect(shell.leadingHost == nil)
        #expect(shell.trailingHost == nil)
        #expect(shell.centerHost.frame == shell.bounds)
        update(true, true)
        let left = try #require(shell.leadingHost)
        let right = try #require(shell.trailingHost)
        let center = shell.centerHost
        #expect(center.frame.width == 478)
        update(false, false)
        #expect(center.frame == shell.bounds)
        #expect(left.isHidden && right.isHidden)
        update(true, true)
        #expect(shell.centerHost === center)
        #expect(shell.leadingHost === left)
        #expect(shell.trailingHost === right)
        shell.setFrameSize(NSSize(width: 700, height: 400))
        shell.layoutSubtreeIfNeeded()
        #expect(center.frame.width >= TerminalShellStyle.minimumTerminalWidth)
        #expect(right.frame.maxX == shell.bounds.maxX)
        #expect(center.frame.maxX == right.frame.minX)
        // An unusually small restored window must never assign negative sizes.
        shell.setFrameSize(NSSize(width: 100, height: 100))
        shell.layoutSubtreeIfNeeded()
        #expect(center.frame.width >= 0)
        #expect(right.frame.width >= 0)
    }

    @Test func centerBackdropFillsExposedStripOnSidebarCollapseWithoutDoubleBlending() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let surface = try makeTestSurface(app: app.ghostty)
        let iosurface = try makeTestIOSurface()
        let backingLayer = CALayer()
        backingLayer.contents = iosurface
        surface.layer = backingLayer
        surface.wantsLayer = true

        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        let fill = NSColor(displayP3Red: 26 / 217, green: 26 / 217, blue: 38 / 217, alpha: 217 / 255)
        func update(_ left: Bool) {
            shell.update(
                leading: AnyView(Color.clear),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.clear),
                layout: .init(leadingWidth: 201, trailingWidth: 320,
                              leadingVisible: left, trailingVisible: false),
                background: fill,
                fillsCenterUntilSurfaceReady: true,
                trackedSurfaces: [surface]
            )
            shell.layoutSubtreeIfNeeded()
        }

        update(true)
        // Surface initially fills the old centerHost bounds (799pt wide, starting at x=201 in shell).
        surface.frame = NSRect(x: 0, y: 0, width: 799, height: 600)
        shell.centerHost.addSubview(surface)
        surface.notifyEnclosingTerminalShellBackdrop()
        let initialPath = try #require(shell.chromeBackdrop.path)
        #expect(initialPath.contains(.init(x: 100, y: 300)))
        #expect(!initialPath.contains(.init(x: 500, y: 300)))

        // Collapse left sidebar while surface still holds its previous frame (201..1000 in shell):
        // the newly exposed 0..201 strip must be filled, while the ready surface must not double-blend.
        surface.frame = NSRect(x: 201, y: 0, width: 799, height: 600)
        update(false)
        let collapsedPath = try #require(shell.chromeBackdrop.path)
        #expect(collapsedPath.contains(.init(x: 100, y: 300)),
                "Exposed strip after sidebar collapse must be covered by chromeBackdrop")
        #expect(!collapsedPath.contains(.init(x: 600, y: 300)),
                "Ready surface area must not be double-painted")

        // Once the surface catches up to fill centerHost, chromeBackdrop hides completely.
        surface.frame = NSRect(x: 0, y: 0, width: 1_000, height: 600)
        shell.refreshCenterBackdrop()
        #expect(shell.chromeBackdrop.isHidden)

        // When a docked Quick Input composer covers the bottom 165pt and the ready surface
        // fills dock.contentHost (the top 435pt), chromeBackdrop must not double-blend behind
        // the docked composer.
        let dock = AgentQuickInputDockContainer.Container(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        dock.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        dock.layoutSubtreeIfNeeded()
        surface.removeFromSuperview()
        surface.frame = dock.contentHost.bounds
        dock.contentHost.addSubview(surface)
        shell.centerHost.addSubview(dock)
        shell.refreshCenterBackdrop()
        #expect(shell.chromeBackdrop.isHidden)
    }

    @Test func nativeLeadingSidebarRetainsSharedHostAcrossCollapseAndUnregistersWhenDisabled() throws {
        let delegate = try #require(NSApp.delegate as? AppDelegate)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(delegate.ghostty, withBaseConfig: config, tabLayout: .vertical)
        let terminalWindow = try #require(controller.window)
        defer { terminalWindow.delegate = nil; terminalWindow.close() }

        controller.tabLayoutState = VerticalTabWindowLayoutState(isSidebarVisible: true)
        controller.tabLayoutState.updateTabs([controller], selectedID: ObjectIdentifier(controller))
        let host = controller.tabLayoutState.sidebarHost

        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        terminalWindow.contentView = shell

        let spec = NativeLeadingSidebarSpec(
            configuration: NativeTabSidebarConfiguration(
                controller: controller,
                layoutState: controller.tabLayoutState,
                statusStore: delegate.tabActivities,
                backgroundColor: .black
            ),
            divider: AnyView(Color.clear)
        )

        func update(visible: Bool, nativeSpec: NativeLeadingSidebarSpec?) {
            shell.update(
                leading: AnyView(EmptyView()),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.clear),
                layout: .init(leadingWidth: 241, trailingWidth: 320,
                              leadingVisible: visible, trailingVisible: false),
                leadingSidebar: nativeSpec
            )
            shell.layoutSubtreeIfNeeded()
        }

        update(visible: true, nativeSpec: spec)
        let container = try #require(shell.leadingSidebarContainer)
        #expect(!container.isHidden)
        #expect(host.mountCount == 1)
        #expect(host.liveView?.superview === container)

        // Collapse hides the container without destroying NativeTabSidebarHostingView.
        update(visible: false, nativeSpec: spec)
        #expect(shell.leadingSidebarContainer === container)
        #expect(container.isHidden)
        #expect(host.liveView != nil)
        #expect(host.mountCount == 1)

        // Re-expanding reuses the same live sidebar host with zero rebuilds.
        update(visible: true, nativeSpec: spec)
        #expect(shell.leadingSidebarContainer === container)
        #expect(!container.isHidden)
        #expect(host.mountCount == 1)
        #expect(host.liveView?.superview === container)

        // Switching out of vertical tabs (nativeSpec == nil) unregisters and tears down cleanly.
        update(visible: false, nativeSpec: nil)
        #expect(shell.leadingSidebarContainer == nil)
    }

    @Test func sidebarToggleAnimationUsesEaseOutAndResizeTransaction() throws {
        final class VisibleWindow: NSWindow {
            override var isVisible: Bool { true }
        }
        let shell = TerminalShellNativeView(frame: .init(x: 0, y: 0, width: 1_000, height: 600))
        shell.animationsEnabledOverride = true
        let window = VisibleWindow(
            contentRect: .init(x: 0, y: 0, width: 1_000, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = shell
        defer { window.contentView = nil; window.close() }

        var beginCount = 0
        var endCount = 0
        let beginToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didBegin,
            object: window,
            queue: nil
        ) { _ in beginCount += 1 }
        let endToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didEnd,
            object: window,
            queue: nil
        ) { _ in endCount += 1 }
        defer {
            NotificationCenter.default.removeObserver(beginToken)
            NotificationCenter.default.removeObserver(endToken)
        }

        let layoutState = VerticalTabWindowLayoutState(isSidebarVisible: true, isInspectorVisible: false)
        func updateFromState() {
            shell.update(
                leading: AnyView(Color.red),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.blue),
                layout: .init(
                    leadingWidth: 201,
                    trailingWidth: 320,
                    leadingVisible: layoutState.isSidebarVisible,
                    trailingVisible: layoutState.isInspectorVisible,
                    layoutStateID: ObjectIdentifier(layoutState),
                    leadingToggleGeneration: layoutState.sidebarToggleGeneration,
                    trailingToggleGeneration: layoutState.inspectorToggleGeneration
                )
            )
            shell.layoutSubtreeIfNeeded()
        }

        // Initial mount snaps without animating or starting a resize transaction.
        updateFromState()
        #expect(!shell.isAnimatingTransition)
        #expect(beginCount == 0)
        #expect(endCount == 0)
        #expect(shell.centerHost.frame.minX == 201)

        // Explicit user toggle starts an ease-out animation wrapped in a resize transaction.
        let startTime = CACurrentMediaTime()
        layoutState.toggleSidebar()
        updateFromState()
        #expect(shell.isAnimatingTransition)
        #expect(beginCount == 1)
        #expect(endCount == 0)
        #expect(shell.leadingHost?.isHidden == false)
        #expect(shell.centerHost.frame.minX > 180 && shell.centerHost.frame.minX < 201)

        shell.stepTransitionForTesting(now: startTime + TerminalChromeMotion.layoutDuration / 2)
        #expect(shell.isAnimatingTransition)
        #expect(shell.centerHost.frame.minX > 0 && shell.centerHost.frame.minX < 60)
        #expect(shell.centerHost.frame.width == 1_000)

        shell.stepTransitionForTesting(now: startTime + 0.25)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame == NSRect(x: 0, y: 0, width: 1_000, height: 600))
        #expect(shell.leadingHost?.isHidden == true)
        #expect(beginCount == 1)
        #expect(endCount == 1)
    }

    @Test func inspectorSlideClipsAStableTerminalAndCanReverseInPlace() throws {
        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        shell.animationsEnabledOverride = true
        let state = VerticalTabWindowLayoutState(isSidebarVisible: false, isInspectorVisible: false)
        let chrome = TerminalShellChrome(leading: nil, inspectorAvailable: true)
        shell.update(
            leading: AnyView(EmptyView()), center: AnyView(Color.clear), trailing: AnyView(Color.blue),
            layout: chrome.geometry(for: state, selected: true)
        )
        shell.layoutSubtreeIfNeeded()
        let viewport = try #require(shell.centerHost.superview)
        let updates = shell.rootViewUpdateCount
        let original = shell.centerHost.frame
        func toggle() {
            state.toggleInspector()
            shell.updateGeometry(chrome.geometry(for: state, selected: true), leadingSidebar: nil)
            shell.layoutSubtreeIfNeeded()
        }
        toggle()
        let inspector = try #require(shell.trailingHost)
        let start = CACurrentMediaTime()
        for elapsed in [0.02, 0.04, 0.08] {
            shell.stepTransitionForTesting(now: start + elapsed)
            #expect(shell.centerHost.frame == original)
            #expect(viewport.frame.maxX == inspector.frame.minX)
            #expect(viewport.frame.width < original.width)
        }
        let partial = viewport.frame
        toggle()
        #expect(viewport.frame == partial)
        shell.stepTransitionForTesting(now: start + 0.25)
        #expect(inspector.isHidden)
        #expect(viewport.frame == shell.bounds)
        #expect(shell.centerHost.frame == original)
        toggle()
        shell.stepTransitionForTesting(now: CACurrentMediaTime() + 0.25)
        #expect(!inspector.isHidden)
        #expect(shell.centerHost.frame.maxX == inspector.frame.minX)
        #expect(shell.rootViewUpdateCount == updates)
    }

    @Test func removedProviderEvictsCachedNativeContentWhileHidden() {
        let deck = InspectorPaneDeck.Container()
        let tab = UUID()
        deck.show(AnyView(Color.red), paneID: "one", tabID: tab, availableIDs: ["one", "two"])
        deck.show(AnyView(Color.blue), paneID: "two", tabID: tab, availableIDs: ["one", "two"])
        deck.reconcile(tabID: tab, availableIDs: ["one"])
        #expect(Set(deck.hosts.keys) == ["one"])
        deck.reconcile(tabID: UUID(), availableIDs: ["one"])
        #expect(deck.hosts.isEmpty)
    }

    @Test func liveInspectorWidthDragUpdatesAppKitGeometryWithoutRecreatingSwiftUIRootViews() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "sleep 30"
        let terminal = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        let terminalWindow = try #require(terminal.window)
        defer { terminalWindow.delegate = nil; terminalWindow.close() }

        let suite = "LiveInspectorResize.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let state = VerticalTabWindowLayoutState(
            isSidebarVisible: true,
            sidebarWidth: 200,
            isInspectorVisible: true,
            inspectorPresentation: InspectorPresentationStore(defaults: defaults)
        )
        let registry = InspectorRegistry()
        let paneID = BuiltInFilesInspectorProvider.paneID
        try registry.registerCorePane(
            .init(
                id: paneID,
                title: "Files",
                systemImage: "folder",
                source: .coreFeature("test"),
                preferredWidth: 320,
                minimumWidth: 176
            ),
            content: { _ in .fields([.init(id: "k", label: "Key", value: "Value")]) }
        )

        let shellController = TerminalShellController()
        shellController.container.frame = .init(x: 0, y: 0, width: 1_000, height: 600)
        shellController.bindLiveInspectorWidth(layoutState: state)
        let inspectorHost = InspectorHostController(controller: terminal, layoutState: state, registry: registry)

        let window = NSWindow(
            contentRect: .init(x: 0, y: 0, width: 1_000, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = shellController.view
        window.orderFront(nil)
        defer {
            inspectorHost.stop()
            window.contentView = nil
            window.close()
        }

        shellController.update(
            leading: AnyView(Color.red),
            center: AnyView(Color.clear),
            trailing: AnyView(RightInspectorHost(
                controller: terminal,
                layoutState: state,
                registry: registry,
                isPresented: true,
                backgroundColor: .clear
            )),
            layout: .init(
                leadingWidth: 201,
                trailingWidth: state.effectiveInspectorWidth,
                leadingVisible: true,
                trailingVisible: true
            )
        )
        inspectorHost.view.frame = .init(x: 0, y: 0, width: 320, height: 600)
        shellController.container.trailingHost?.addSubview(inspectorHost.view)
        inspectorHost.configure(isPresented: true, backgroundColor: .clear, environment: EnvironmentValues())
        shellController.container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))

        let baselineShellRootUpdates = shellController.container.rootViewUpdateCount
        let baselineDeckRootUpdates = inspectorHost.deck.rootViewUpdateCount
        #expect(baselineDeckRootUpdates == 1)

        var layoutWillChangeCount = 0
        let cancellable = state.objectWillChange.sink { _ in layoutWillChangeCount += 1 }
        defer { _ = cancellable }

        // Simulate 25 pixels of live drag (`persist: false`): AppKit geometry updates at every
        // pixel while zero `@Published` invalidations or `rootView` assignments occur.
        for width in 321...345 {
            state.updateInspectorWidth(CGFloat(width), availableWidth: 1_000, persist: false)
            shellController.container.layoutSubtreeIfNeeded()
            let expectedRight = CGFloat(width) + TerminalShellStyle.dividerWidth
            #expect(shellController.container.trailingHost?.frame.width == expectedRight)
            #expect(shellController.container.centerHost.frame.width == 1_000 - 201 - expectedRight)
        }
        #expect(layoutWillChangeCount == 0)
        #expect(shellController.container.rootViewUpdateCount == baselineShellRootUpdates)

        // Commit final width on mouseUp (`persist: true`): persists settled width cleanly without
        // rebuilding `InspectorPaneContentView` inside `InspectorHostController.deck`.
        state.updateInspectorWidth(345, availableWidth: 1_000, persist: true)
        try await Task.sleep(for: .milliseconds(40))
        #expect(state.inspectorWidth == 345)
        #expect(state.committedInspectorWidth == 345)
        #expect(state.liveInspectorWidth == nil)
        #expect(inspectorHost.deck.rootViewUpdateCount == baselineDeckRootUpdates)
    }

    @Test func firstTimeLeadingSidebarContainerIsSizedBeforeConfigureAndDoesNotDoubleRefresh() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "sleep 30"
        let terminal = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        let terminalWindow = try #require(terminal.window)
        defer { terminalWindow.delegate = nil; terminalWindow.close() }

        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        terminalWindow.setContentSize(NSSize(width: 1_000, height: 600))
        terminalWindow.contentView = shell
        defer { terminalWindow.contentView = nil }

        let freshLayout = VerticalTabWindowLayoutState(isSidebarVisible: true, sidebarWidth: 200)
        terminal.tabLayoutState = freshLayout
        freshLayout.updateTabs([terminal], selectedID: ObjectIdentifier(terminal))

        let spec = NativeLeadingSidebarSpec(
            configuration: NativeTabSidebarConfiguration(
                controller: terminal,
                layoutState: freshLayout,
                statusStore: app.tabActivities,
                backgroundColor: .black,
                backgroundOpacity: 0
            ),
            divider: AnyView(Color.gray)
        )

        shell.update(
            leading: AnyView(EmptyView()),
            center: AnyView(Color.clear),
            trailing: AnyView(EmptyView()),
            layout: .init(leadingWidth: 201, trailingWidth: 0, leadingVisible: true, trailingVisible: false),
            background: .black,
            leadingSidebar: spec
        )

        // Immediately after update (before any subsequent layout pass), the container,
        // divider, and mounted hostingView must already have their resolved non-zero rects
        // and only a single initial refresh.
        let container = try #require(shell.leadingSidebarContainer)
        let divider = try #require(shell.leadingDividerHost)
        #expect(container.frame == NSRect(x: 0, y: 0, width: 200, height: 600))
        #expect(divider.frame == NSRect(x: 200, y: 0, width: 1, height: 600))

        let hostingView = try #require(
            terminal.tabLayoutState.sidebarHost.liveView as? NativeTabSidebarHostingView
        )
        #expect(hostingView.superview === container)
        #expect(hostingView.frame == container.bounds)
        #expect(terminal.tabLayoutState.sidebarHost.mountCount == 1)
        #expect(hostingView.sidebar.refreshCount == 1)

        shell.frame.size.width = 500
        shell.prepareLeadingSidebarForPresentation(
            leadingWidth: 401, leadingVisible: true, background: .black, spec: spec
        )
        #expect(shell.centerHost.frame.minX == 251)
        #expect(container.frame.minX == 0 && container.frame.width == 250)
        #expect(divider.frame.minX == 250)
        shell.frame.size.width = 1_000
        shell.layoutSubtreeIfNeeded()
        #expect(shell.centerHost.frame.minX == 401)
        #expect(divider.frame.minX == 400)
    }

    @Test func backgroundTabDoesNotAnimateSidebarTransitionWhenSelected() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "sleep 30"
        let first = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        let second = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        let firstWindow = try #require(first.window)
        let secondWindow = try #require(second.window)
        defer {
            firstWindow.delegate = nil; firstWindow.close()
            secondWindow.delegate = nil; secondWindow.close()
        }

        firstWindow.setContentSize(NSSize(width: 1_000, height: 600))
        secondWindow.setContentSize(NSSize(width: 1_000, height: 600))
        firstWindow.addTabbedWindowSafely(secondWindow, ordered: .above)
        firstWindow.tabGroup?.selectedWindow = firstWindow

        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        secondWindow.contentView = shell
        defer { secondWindow.contentView = nil }

        let sharedState = VerticalTabWindowLayoutState(isSidebarVisible: false, isInspectorVisible: false)
        // Initial layout while `secondWindow` is unselected with sidebar hidden.
        shell.update(
            leading: AnyView(Color.red),
            center: AnyView(Color.clear),
            trailing: AnyView(Color.blue),
            layout: .init(
                leadingWidth: 201,
                trailingWidth: 320,
                leadingVisible: sharedState.isSidebarVisible,
                trailingVisible: sharedState.isInspectorVisible,
                layoutStateID: ObjectIdentifier(sharedState),
                leadingToggleGeneration: sharedState.sidebarToggleGeneration,
                trailingToggleGeneration: sharedState.inspectorToggleGeneration
            )
        )
        #expect(!shell.isAnimatingTransition)

        // Explicit toggle while `secondWindow` is still in the background, followed by
        // switching to `secondWindow`, must snap synchronously instead of playing a catch-up slide.
        sharedState.toggleSidebar()
        sharedState.toggleInspector()
        firstWindow.tabGroup?.selectedWindow = secondWindow
        shell.update(
            leading: AnyView(Color.red),
            center: AnyView(Color.clear),
            trailing: AnyView(Color.blue),
            layout: .init(
                leadingWidth: 201,
                trailingWidth: 320,
                leadingVisible: sharedState.isSidebarVisible,
                trailingVisible: sharedState.isInspectorVisible,
                layoutStateID: ObjectIdentifier(sharedState),
                leadingToggleGeneration: sharedState.sidebarToggleGeneration,
                trailingToggleGeneration: sharedState.inspectorToggleGeneration
            )
        )
        shell.layoutSubtreeIfNeeded()
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame.minX == 201)
    }

    @Test func nonToggleVisibilitySyncOnActiveSingletonWindowSnapsWithoutAnimation() {
        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        shell.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1_000, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = shell
        defer { window.contentView = nil; window.close() }

        let freshState = VerticalTabWindowLayoutState(isSidebarVisible: true, isInspectorVisible: false)
        func apply(_ state: VerticalTabWindowLayoutState) {
            shell.update(
                leading: AnyView(Color.red),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.blue),
                layout: .init(
                    leadingWidth: 201,
                    trailingWidth: 320,
                    leadingVisible: state.isSidebarVisible,
                    trailingVisible: state.isInspectorVisible,
                    layoutStateID: ObjectIdentifier(state),
                    leadingToggleGeneration: state.sidebarToggleGeneration,
                    trailingToggleGeneration: state.inspectorToggleGeneration
                )
            )
            shell.layoutSubtreeIfNeeded()
        }

        // Singleton window initializes with default sidebar visible.
        apply(freshState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame.minX == 201)

        // Programmatic non-animated sync on the same state must snap without animating.
        freshState.setSidebarVisible(false)
        #expect(freshState.sidebarToggleGeneration == 0)
        apply(freshState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame == NSRect(x: 0, y: 0, width: 1_000, height: 600))
        #expect(shell.leadingHost?.isHidden == true)

        // Non-animated inspector sync must also snap without animating.
        freshState.setInspectorVisible(true)
        #expect(freshState.inspectorToggleGeneration == 0)
        apply(freshState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.trailingHost?.isHidden == false)
    }

    @Test func rebindingToDifferentLayoutStateDoesNotAnimateRegardlessOfToggleGeneration() {
        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_000, height: 600))
        shell.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1_000, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = shell
        defer { window.contentView = nil; window.close() }

        func apply(_ state: VerticalTabWindowLayoutState) {
            shell.update(
                leading: AnyView(Color.red),
                center: AnyView(Color.clear),
                trailing: AnyView(Color.blue),
                layout: .init(
                    leadingWidth: 201,
                    trailingWidth: 320,
                    leadingVisible: state.isSidebarVisible,
                    trailingVisible: state.isInspectorVisible,
                    layoutStateID: ObjectIdentifier(state),
                    leadingToggleGeneration: state.sidebarToggleGeneration,
                    trailingToggleGeneration: state.inspectorToggleGeneration
                )
            )
            shell.layoutSubtreeIfNeeded()
        }

        // Initial layout state with 2 prior toggles (visible == true, gen == 2).
        let initialState = VerticalTabWindowLayoutState(isSidebarVisible: true, isInspectorVisible: false)
        initialState.toggleSidebar()
        initialState.toggleSidebar()
        #expect(initialState.sidebarToggleGeneration == 2)
        apply(initialState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame.minX == 201)

        // Rebind to workspace state with an older generation (gen == 1, visible == false): must snap.
        let olderGenState = VerticalTabWindowLayoutState(isSidebarVisible: true, isInspectorVisible: false)
        olderGenState.toggleSidebar()
        #expect(olderGenState.sidebarToggleGeneration == 1)
        #expect(!olderGenState.isSidebarVisible)
        apply(olderGenState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame == NSRect(x: 0, y: 0, width: 1_000, height: 600))
        #expect(shell.leadingHost?.isHidden == true)

        // Rebind to another workspace state with a higher generation (gen == 3, visible == true): must snap.
        let newerGenState = VerticalTabWindowLayoutState(isSidebarVisible: false, isInspectorVisible: false)
        newerGenState.toggleSidebar()
        newerGenState.toggleSidebar()
        newerGenState.toggleSidebar()
        #expect(newerGenState.sidebarToggleGeneration == 3)
        #expect(newerGenState.isSidebarVisible)
        apply(newerGenState)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame.minX == 201)

        // Subsequent explicit user toggle on the currently bound state animates as expected.
        let startTime = CACurrentMediaTime()
        newerGenState.toggleSidebar()
        #expect(newerGenState.sidebarToggleGeneration == 4)
        apply(newerGenState)
        #expect(shell.isAnimatingTransition)
        shell.stepTransitionForTesting(now: startTime + 0.25)
        #expect(!shell.isAnimatingTransition)
        #expect(shell.centerHost.frame == NSRect(x: 0, y: 0, width: 1_000, height: 600))
    }

    @Test func reversingAShortDistanceFinishesEarlyWithoutCommittingThePreviousTarget() {
        let view = NSView()
        let animator = ShellLayoutTransitionAnimator()
        var completed: [String] = []
        animator.start(in: view, duration: 0.16, onTick: { _ in }, onComplete: { completed.append("open") })
        animator.start(in: view, duration: 0.16, travelFraction: 0.25,
                       onTick: { _ in }, onComplete: { completed.append("close") })
        let now = CACurrentMediaTime()
        animator.step(now: now + 0.04)
        #expect(animator.isRunning)
        animator.step(now: now + 0.10)
        #expect(!animator.isRunning)
        animator.step(now: now + 0.20)
        #expect(completed == ["close"])
    }

    @Test func firstVisualStepDoesNotForceLayoutOrJumpOnReversal() {
        final class VisibleWindow: NSWindow {
            override var isVisible: Bool { true }
        }
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        let window = VisibleWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        defer { window.contentView = nil; window.close() }
        let animator = ShellLayoutTransitionAnimator(easing: TerminalChromeMotion.panelEaseOut)
        defer { animator.stop() }
        var ticks: [CGFloat] = []
        let initial = animator.start(in: view, onTick: { ticks.append($0) }, onComplete: {})
        #expect(initial > 0 && initial <= 0.1)
        #expect(ticks.isEmpty)
        animator.stepForDisplay(at: CACurrentMediaTime() + 0.08, interval: 1.0 / 60)
        #expect(ticks.count == 1)
        #expect(ticks.first.map { $0 > initial && $0 < 0.17 } == true)
        let reversed = animator.start(in: view, travelFraction: 0.25, onTick: { ticks.append($0) }, onComplete: {})
        #expect(reversed == 0)
        #expect(ticks.count == 1)
    }

    @Test func delayedFirstDisplayFrameStillShowsMotionAndStaleTicksAreIgnored() throws {
        let animator = ShellLayoutTransitionAnimator()
        var ticks: [CGFloat] = []
        var completions = 0
        let view = NSView()
        animator.start(in: view, duration: 0.16, onTick: { ticks.append($0) }, onComplete: { completions += 1 })
        defer { animator.stop() }
        let first = CACurrentMediaTime() + 0.1
        let frame = 1.0 / 60
        for timestamp in [first, first, first - frame, first + frame] {
            animator.stepForDisplay(at: timestamp, interval: frame)
        }
        try #require(ticks.count == 2)
        #expect(ticks[0] > 0 && ticks[0] < 0.3)
        #expect(ticks[0] < ticks[1])
        animator.stepForDisplay(at: first + 0.2, interval: frame)
        #expect(completions == 1)
        #expect(!animator.isRunning)
    }

    @Test func panelMotionHandlesAStalledSecondFrameWithoutJumpingOrDraggingOn() throws {
        let animator = ShellLayoutTransitionAnimator(easing: TerminalChromeMotion.panelEaseOut)
        var ticks: [CGFloat] = []
        var completions = 0
        let view = NSView()
        animator.start(in: view, onTick: { ticks.append($0) }, onComplete: { completions += 1 })
        defer { animator.stop() }
        let start = CACurrentMediaTime()
        let frame = 1.0 / 60
        for offset in [frame, 0.10, 0.10, 0.18, 0.26, 0.34, 0.42] {
            animator.stepForDisplay(at: start + offset, interval: frame)
        }
        try #require(ticks.count >= 3)
        #expect(ticks[0] > 0 && ticks[0] < 0.2)
        #expect(ticks[1] - ticks[0] < 0.21)
        #expect(zip(ticks, ticks.dropFirst()).allSatisfy { $0 < $1 })
        #expect(completions == 1)
        #expect(!animator.isRunning)
        #expect(TerminalChromeMotion.panelEaseOut(0) == 0)
        #expect(TerminalChromeMotion.panelEaseOut(1) == 1)
    }

    @Test func repeatedOrOlderDisplayTimestampsCannotRewindChrome() throws {
        let view = NSView()
        let animator = ShellLayoutTransitionAnimator()
        var ticks: [CGFloat] = []
        animator.start(in: view, duration: 0.16, onTick: { ticks.append($0) }, onComplete: {})
        defer { animator.stop() }
        let now = CACurrentMediaTime()
        animator.step(now: now + 0.04)
        animator.step(now: now + 0.04)
        animator.step(now: now + 0.02)
        animator.step(now: now + 0.08)
        try #require(ticks.count == 2)
        #expect(ticks[0] < ticks[1])
        #expect(TerminalChromeMotion.cubicEaseOut(0.5) == 0.875)
    }

    @Test func shellLayoutTransitionAnimatorCompletesWithoutDuplicateFinalTick() {
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
        let animator = ShellLayoutTransitionAnimator()
        var ticks: [CGFloat] = []
        var completeCount = 0

        let start = CACurrentMediaTime()
        animator.start(
            in: view,
            duration: 0.11,
            onTick: { eased in ticks.append(eased) },
            onComplete: { completeCount += 1 }
        )

        animator.step(now: start + 0.055)
        #expect(animator.isRunning)
        #expect(ticks.count == 1)
        #expect(completeCount == 0)

        animator.step(now: start + 0.2)
        #expect(!animator.isRunning)
        #expect(ticks.count == 1)
        #expect(completeCount == 1)
    }
}
