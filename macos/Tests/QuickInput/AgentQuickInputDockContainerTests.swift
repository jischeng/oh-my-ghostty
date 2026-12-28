import AppKit
import SwiftUI
import Testing
@testable import Ghostty

@MainActor
struct AgentQuickInputDockContainerTests {
    private struct MountProbe: NSViewRepresentable {
        let create: () -> NSView
        func makeNSView(context: Context) -> NSView { create() }
        func updateNSView(_ view: NSView, context: Context) {}
    }

    private final class ResizeTrackingView: NSView {
        var frameChangeCount = 0
        override func setFrameSize(_ newSize: NSSize) {
            let changed = frame.size != newSize
            super.setFrameSize(newSize)
            if changed { frameChangeCount += 1 }
        }
    }

    @Test(arguments: [false, true])
    func accessoriesAlwaysFloatOverFullTerminalWithZeroResize(isPinned: Bool) async throws {
        let terminal = ResizeTrackingView()
        let editor = NSTextView()
        editor.string = "draft / 草稿"
        editor.setSelectedRange(NSRange(location: 3, length: 2))
        var terminalMounts = 0
        var composerMounts = 0
        let container = AgentQuickInputDockContainer.Container()
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        container.update(
            content: AnyView(MountProbe { terminalMounts += 1; return terminal }),
            composer: AnyView(MountProbe { composerMounts += 1; return editor }),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0,
            isPinned: isPinned
        )
        container.layoutSubtreeIfNeeded()
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.layer?.shadowOpacity == 0)
        #expect(container.composerShadowLayer.shadowOpacity == 0)
        #expect(container.composerShadowLayer.isHidden)
        #expect(composerMounts == 0)
        terminal.frameChangeCount = 0

        let insetX = AgentQuickInputMetrics.floatingHorizontalInset
        let bottomInset = AgentQuickInputMetrics.floatingBottomInset
        let spacing = AgentQuickInputMetrics.floatingStackSpacing
        let cardWidth = 800 - insetX * 2

        for (composerHeight, queueHeight) in [(148.0, 0.0), (148, 52), (0, 52), (320, 52), (0, 0)] {
            container.update(
                content: AnyView(MountProbe { terminalMounts += 1; return terminal }),
                composer: AnyView(MountProbe { composerMounts += 1; return editor }),
                queue: AnyView(Color.clear),
                composerHeight: composerHeight,
                queueHeight: queueHeight,
                isPinned: isPinned
            )
            #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600),
                    "Floating Quick Input and queue must never shrink contentHost regardless of isPinned")
            container.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
            container.layoutSubtreeIfNeeded()
            #expect(terminalMounts == 1)
            #expect(composerMounts == 1)
            #expect(terminal.frameChangeCount == 0)
            #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))

            let expectedComposerY = composerHeight > 0 ? bottomInset : 0
            let expectedQueueY: CGFloat = if queueHeight > 0 {
                composerHeight > 0 ? (expectedComposerY + composerHeight + spacing) : bottomInset
            } else {
                0
            }
            #expect(container.composerHost.frame == NSRect(
                x: insetX,
                y: expectedComposerY,
                width: cardWidth,
                height: composerHeight
            ))
            #expect(container.queueHost.frame == NSRect(
                x: insetX,
                y: expectedQueueY,
                width: cardWidth,
                height: queueHeight
            ))
            #expect(container.composerHost.isHidden == (composerHeight == 0))
            #expect(container.queueHost.isHidden == (queueHeight == 0))
            #expect(container.composerHost.layer?.masksToBounds == false)
            #expect(container.queueHost.layer?.masksToBounds == false)
            #expect(container.composerHost.layer?.shadowOpacity == 0)
            if composerHeight > 0 {
                #expect(abs(container.composerShadowLayer.shadowOpacity - 0.30) < 0.001)
                #expect(container.composerShadowLayer.shadowRadius == 18)
                #expect(container.composerShadowLayer.shadowOffset == CGSize(width: 0, height: -5))
                #expect(container.composerShadowLayer.shadowPath != nil)
                #expect(container.composerShadowLayer.mask != nil)
                #expect(!container.composerShadowLayer.isHidden)
            } else {
                #expect(container.composerShadowLayer.shadowOpacity == 0)
                #expect(container.composerShadowLayer.isHidden)
            }
            #expect(container.subviews == [container.contentHost, container.composerHost, container.queueHost])

            // Side margins, bottom margin, and area above cards must stay unoccluded.
            #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 8, y: 40)))
            #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 792, y: 40)))
            #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 6)))
            #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 500)))
            #expect(container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 40)) == (composerHeight > 0 || queueHeight > 0))
            #expect(container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 100)) == (composerHeight > 0))
            if queueHeight > 0 {
                #expect(container.occludesContentPoint(inWindow: NSPoint(x: 100, y: expectedQueueY + 20)))
                #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 8, y: expectedQueueY + 20)))
            }
            if composerHeight > 0, queueHeight > 0 {
                #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: expectedComposerY + composerHeight + 4)))
            }
            #expect(editor.string == "draft / 草稿")
            #expect(editor.selectedRange() == NSRange(location: 3, length: 2))
        }
        #expect(terminal.frameChangeCount == 0)
    }

    @Test(arguments: [false, true])
    func smallWindowClampsFloatingCardsWithoutShrinkingContentHost(isPinned: Bool) {
        let container = AgentQuickInputDockContainer.Container(frame: .init(x: 0, y: 0, width: 800, height: 100))
        container.update(content: AnyView(Color.clear), composer: AnyView(Color.clear), queue: AnyView(Color.clear),
                         composerHeight: 148, queueHeight: 52, isPinned: isPinned)
        container.layoutSubtreeIfNeeded()
        // availableOverlay = 100 - 12 - min(16, 10) = 78 -> composer=78, queue=0.
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 100))
        #expect(container.composerHost.frame == NSRect(x: 16, y: 12, width: 768, height: 78))
        #expect(!container.composerHost.isHidden)
        #expect(container.queueHost.isHidden)

        container.setFrameSize(.init(width: 800, height: 240))
        container.layoutSubtreeIfNeeded()
        // availableOverlay = 240 - 12 - 16 = 212 -> composer=148, queue=52.
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 240))
        #expect(container.composerHost.frame == NSRect(x: 16, y: 12, width: 768, height: 148))
        #expect(container.queueHost.frame == NSRect(x: 16, y: 168, width: 768, height: 52))
        #expect(!container.queueHost.isHidden)

        container.setFrameSize(.init(width: 800, height: 600))
        container.layoutSubtreeIfNeeded()
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.frame == NSRect(x: 16, y: 12, width: 768, height: 148))
        #expect(container.queueHost.frame == NSRect(x: 16, y: 168, width: 768, height: 52))

        container.setFrameSize(.init(width: 140, height: 600))
        container.layoutSubtreeIfNeeded()
        // insetX = min(16, (140 - 120) * 0.5) = 10 -> cardWidth = 120.
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 140, height: 600))
        #expect(container.composerHost.frame == NSRect(x: 10, y: 12, width: 120, height: 148))
        #expect(container.queueHost.frame == NSRect(x: 10, y: 168, width: 120, height: 52))
    }

    @Test func togglingPinnedKeepsIdenticalFloatingGeometry() async throws {
        let terminal = ResizeTrackingView()
        let editor = NSTextView()
        editor.string = "draft / 草稿"
        editor.setSelectedRange(NSRange(location: 3, length: 2))
        var terminalMounts = 0
        var composerMounts = 0
        let container = AgentQuickInputDockContainer.Container()
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        container.update(
            content: AnyView(MountProbe { terminalMounts += 1; return terminal }),
            composer: AnyView(MountProbe { composerMounts += 1; return editor }),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0,
            isPinned: false
        )
        container.layoutSubtreeIfNeeded()
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        terminal.frameChangeCount = 0

        for isPinned in [false, true] {
            for (composerHeight, queueHeight) in [(148.0, 52.0), (0, 52), (0, 0), (148, 0), (300, 52)] {
                container.update(
                    content: AnyView(MountProbe { terminalMounts += 1; return terminal }),
                    composer: AnyView(MountProbe { composerMounts += 1; return editor }),
                    queue: AnyView(Color.clear),
                    composerHeight: composerHeight,
                    queueHeight: queueHeight,
                    isPinned: isPinned
                )
                #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
                container.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(30))
                container.layoutSubtreeIfNeeded()
                #expect(terminalMounts == 1)
                #expect(composerMounts == 1)
                #expect(terminal.frameChangeCount == 0)
                #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
                #expect(abs(container.composerHost.frame.height - composerHeight) < 0.001)
                #expect(abs(container.queueHost.frame.height - queueHeight) < 0.001)
                #expect(container.composerHost.isHidden == (composerHeight == 0))
                #expect(container.queueHost.isHidden == (queueHeight == 0))
                #expect(container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 30)) == (composerHeight > 0 || queueHeight > 0))
                #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 6, y: 30)))
                #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 6)))
                #expect(editor.string == "draft / 草稿")
                #expect(editor.selectedRange() == NSRange(location: 3, length: 2))
            }
        }
    }

    @Test func collapsedQueuePillFramesAtBottomTrailingWithoutOccludingLeadingPrompt() {
        let terminal = ResizeTrackingView()
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        container.update(
            content: AnyView(MountProbe { terminal }),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0
        )
        container.layoutSubtreeIfNeeded()
        terminal.frameChangeCount = 0

        container.update(
            content: AnyView(MountProbe { terminal }),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: AgentQuickInputMetrics.collapsedQueueHeight,
            queueWidth: 172
        )
        container.layoutSubtreeIfNeeded()

        #expect(terminal.frameChangeCount == 0)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.isHidden)
        #expect(!container.queueHost.isHidden)
        #expect(container.queueHost.frame == NSRect(x: 612, y: 12, width: 172, height: 28))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 60, y: 20)))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 500, y: 20)))
        #expect(container.occludesContentPoint(inWindow: NSPoint(x: 680, y: 20)))
    }

    @Test func registeredPerPaneAccessoryViewOccludesOnlyItsOwnBounds() async throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        container.update(
            content: AnyView(
                ZStack(alignment: .bottomTrailing) {
                    Color.clear
                    Color.clear
                        .frame(width: 140, height: 28)
                        .background(FloatingAccessoryAnchor())
                        .padding(.trailing, 16)
                        .padding(.bottom, 14)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            ),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        #expect(container.occludesContentPoint(inWindow: NSPoint(x: 700, y: 24)))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 24)))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 792, y: 24)))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 700, y: 6)))

        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 700, y: 24)))
    }

    @Test func composerAccessoryOriginPositionsStackAboveFooterWithPerCapsuleHitTestAndOutsideCollapse() async throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        let capsuleStack = VStack(alignment: .leading, spacing: 7) {
            Color.clear
                .frame(width: 180, height: 34)
                .background(FloatingAccessoryAnchor(isActive: true))
            Color.clear
                .frame(width: 280, height: 34)
                .background(FloatingAccessoryAnchor(isActive: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)

        var outsideDismissCount = 0
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(capsuleStack),
            composerHeight: 148,
            queueHeight: 75,
            queueWidth: 280,
            composerAccessoryOrigin: CGPoint(x: 110, y: 38),
            onOutsideAccessoryMouseDown: { outsideDismissCount += 1 }
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        // insetX = 16, composerY = 12 -> queueX = 16 + 110 = 126, queueY = 12 + 38 = 50
        #expect(container.queueHost.frame == NSRect(x: 126, y: 50, width: 280, height: 75))
        #expect(container.queueHost.hasAnchorViews)

        // Points inside bottom capsule (y = 50..84) and shorter top capsule (y = 91..125, x = 126..306) hit.
        #expect(container.queueHost.hitTest(NSPoint(x: 200, y: 67)) != nil)
        #expect(container.queueHost.hitTest(NSPoint(x: 200, y: 108)) != nil)

        // The 7pt vertical gap between active capsules inside the shared column span (y = 87, x = 200)
        // is bridged so scrolling across gaps never falls through; empty space beside the shorter
        // top capsule (x = 360, y = 108) still passes through.
        #expect(container.queueHost.hitTest(NSPoint(x: 200, y: 87)) != nil)
        #expect(container.queueHost.hitTest(NSPoint(x: 360, y: 108)) == nil)

        func mouseDown(at point: NSPoint) throws -> NSEvent {
            try #require(NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: point,
                modifierFlags: [],
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 1,
                clickCount: 1,
                pressure: 1
            ))
        }

        // Clicks inside active capsules or on the footer switch strip keep the stack open.
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 200, y: 67)))
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 130, y: 24)))
        #expect(outsideDismissCount == 0)

        // Clicks in the composer text area beside a capsule or out on the terminal collapse the stack.
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 360, y: 108)))
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 500, y: 300)))
        #expect(outsideDismissCount == 2)

        // Above-composer placement occludes active capsules and bridged gaps inside the column span.
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(capsuleStack),
            composerHeight: 148,
            queueHeight: 75,
            queueWidth: 280,
            composerAccessoryOrigin: CGPoint(x: 110, y: 156)
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        #expect(container.occludesContentPoint(inWindow: NSPoint(x: 200, y: 185)))
        #expect(container.occludesContentPoint(inWindow: NSPoint(x: 200, y: 225)))
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 360, y: 225)))
        #expect(container.occludesContentPoint(inWindow: NSPoint(x: 200, y: 205)))

        // Deactivating anchors stops occlusion and passes clicks through immediately.
        let inactiveStack = VStack(alignment: .leading, spacing: 7) {
            Color.clear
                .frame(width: 180, height: 34)
                .background(FloatingAccessoryAnchor(isActive: false))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(inactiveStack),
            composerHeight: 148,
            queueHeight: 34,
            queueWidth: 180,
            composerAccessoryOrigin: CGPoint(x: 110, y: 156)
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        #expect(container.queueHost.hitTest(NSPoint(x: 200, y: 185)) == nil)
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 200, y: 185)))
    }

    @Test func capsuleStackAndComposerSwallowScrollWheelEvents() async throws {
        final class ScrollSpyParentView: NSView {
            var scrollWheelCount = 0
            override func scrollWheel(with event: NSEvent) {
                scrollWheelCount += 1
            }
        }

        let spy = ScrollSpyParentView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        let container = AgentQuickInputDockContainer.Container(frame: spy.bounds)
        spy.addSubview(container)
        let window = NSWindow(
            contentRect: spy.bounds,
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = spy
        defer { window.contentView = nil; window.close() }

        let capsuleStack = VStack(alignment: .leading, spacing: 7) {
            Color.clear
                .frame(width: 220, height: 34)
                .background(FloatingAccessoryAnchor(isActive: true))
            Color.clear
                .frame(width: 220, height: 34)
                .background(FloatingAccessoryAnchor(isActive: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)

        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(capsuleStack),
            composerHeight: 148,
            queueHeight: 75,
            queueWidth: 220,
            composerAccessoryOrigin: CGPoint(x: 40, y: 38)
        )
        container.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(30))
        container.layoutSubtreeIfNeeded()

        // Directly deliver a CGEvent-backed scrollWheel targeted inside queueHost gap and composerHost.
        let winPointGap = NSPoint(x: 100, y: 87)
        let cgGap = try #require(CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel,
            wheelCount: 1,
            wheel1: 30,
            wheel2: 0,
            wheel3: 0
        ))
        let screenPoint = window.convertPoint(toScreen: winPointGap)
        let primaryScreenHeight = NSScreen.screens.first?.frame.height ?? window.frame.height
        cgGap.location = CGPoint(x: screenPoint.x, y: primaryScreenHeight - screenPoint.y)
        let wheelAtGap = try #require(NSEvent(cgEvent: cgGap))

        #expect(container.queueHost.hitTest(winPointGap) != nil)
        container.queueHost.scrollWheel(with: wheelAtGap)
        container.composerHost.scrollWheel(with: wheelAtGap)
        #expect(spy.scrollWheelCount == 0)
    }

    @Test func dockedModeShrinksContentHostInFlowWithoutShadowOrOcclusion() {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()

        #expect(container.isDocked)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 165, width: 800, height: 435))
        #expect(container.composerHost.frame == NSRect(x: 0, y: 0, width: 800, height: 165))
        #expect(!container.composerHost.isHidden)
        #expect(container.composerShadowLayer.isHidden)
        #expect(container.composerShadowLayer.shadowOpacity == 0)
        #expect(!container.occludesContentPoint(inWindow: NSPoint(x: 100, y: 40)))

        // Closing restores full height cleanly.
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()

        #expect(!container.isDocked)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.isHidden)
    }

    @Test func dockedQuickInputToggleAnimatesEaseOutWithResizeTransaction() {
        final class VisibleWindow: NSWindow {
            override var isVisible: Bool { true }
        }
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        container.animationsEnabledOverride = true
        let window = VisibleWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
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

        let terminal = ResizeTrackingView()
        func update(height: CGFloat) {
            container.update(
                content: AnyView(MountProbe { terminal }),
                composer: AnyView(Color.clear),
                queue: AnyView(Color.clear),
                composerHeight: height,
                queueHeight: 0,
                layoutMode: .dockedOrFloatingFallback
            )
            container.layoutSubtreeIfNeeded()
        }

        // Initial mount snaps without animating.
        update(height: 0)
        #expect(!container.isAnimatingTransition)
        #expect(beginCount == 0)
        #expect(endCount == 0)
        terminal.frameChangeCount = 0

        // Expanding docked Quick Input slides composer visually over full-height contentHost
        // without per-tick contentHost resizing, then shrinks contentHost once at completion.
        let openStart = CACurrentMediaTime()
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(beginCount == 1)
        #expect(endCount == 0)
        #expect(container.composerHost.frame.maxY > 0 && container.composerHost.frame.maxY <= 17)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(terminal.frameChangeCount == 0)

        container.stepTransitionForTesting(now: openStart + 0.055)
        #expect(container.isAnimatingTransition)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(terminal.frameChangeCount == 0)
        #expect(container.composerHost.frame.maxY > 100 && container.composerHost.frame.maxY < 165)
        #expect(!container.composerHost.isHidden)

        container.stepTransitionForTesting(now: openStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 165, width: 800, height: 435))
        #expect(container.composerHost.frame == NSRect(x: 0, y: 0, width: 800, height: 165))
        #expect(terminal.frameChangeCount == 1)
        #expect(beginCount == 1)
        #expect(endCount == 1)

        // Collapsing docked Quick Input expands contentHost once behind the sliding composer
        // so zero visual gap appears, performs zero per-tick resizes, and commits once.
        let closeStart = CACurrentMediaTime()
        update(height: 0)
        #expect(container.isAnimatingTransition)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(terminal.frameChangeCount == 2)
        #expect(beginCount == 2)
        #expect(endCount == 1)

        container.stepTransitionForTesting(now: closeStart + 0.055)
        #expect(container.isAnimatingTransition)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.frame.maxY > 0 && container.composerHost.frame.maxY < 65)
        #expect(terminal.frameChangeCount == 2)

        container.stepTransitionForTesting(now: closeStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.isHidden)
        #expect(terminal.frameChangeCount == 2)
        #expect(beginCount == 2)
        #expect(endCount == 2)
    }

    @Test func dockedQuickInputExpandFrameZeroDoesNotFlashFloatingAndIgnoresUnchangedRerenders() {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        container.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        var beginCount = 0
        var endCount = 0
        var contentHeightAtEnd: CGFloat?
        let beginToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didBegin,
            object: window,
            queue: nil
        ) { _ in beginCount += 1 }
        let endToken = NotificationCenter.default.addObserver(
            forName: TerminalSurfaceResizeInteraction.didEnd,
            object: window,
            queue: nil
        ) { _ in
            endCount += 1
            contentHeightAtEnd = container.contentHost.frame.height
        }
        defer {
            NotificationCenter.default.removeObserver(beginToken)
            NotificationCenter.default.removeObserver(endToken)
        }

        func update(height: CGFloat) {
            container.update(
                content: AnyView(Color.clear),
                composer: AnyView(Color.clear),
                queue: AnyView(Color.clear),
                composerHeight: height,
                queueHeight: 0,
                layoutMode: .dockedOrFloatingFallback
            )
            container.layoutSubtreeIfNeeded()
        }

        update(height: 0)

        // Frame 0 of docked expand must stay docked below the bottom edge with no floating card or shadow.
        #expect(container.clipsToBounds)
        #expect(container.layer?.masksToBounds == true)
        #expect(container.composerHost.layer?.masksToBounds == false)
        let openStart = CACurrentMediaTime()
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(container.isDocked)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(container.composerHost.frame == NSRect(x: 0, y: -165, width: 800, height: 165))
        #expect(container.composerShadowLayer.isHidden)
        #expect(beginCount == 1)
        #expect(endCount == 0)

        // Unrelated SwiftUI re-renders with the same composerHeight (e.g. frame probes / draft import)
        // must NOT cancel the animation or prematurely end the resize transaction.
        container.stepTransitionForTesting(now: openStart + 0.04)
        let midComposerY = container.composerHost.frame.minY
        #expect(midComposerY > -165 && midComposerY < 0)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(container.isDocked)
        #expect(container.composerHost.frame.minY == midComposerY)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 600))
        #expect(endCount == 0)

        // Mid-flight reversal (closing before expand completes) preserves full composer height.
        let reverseStart = CACurrentMediaTime()
        update(height: 0)
        #expect(container.isAnimatingTransition)
        #expect(container.isDocked)
        #expect(container.composerHost.frame.height == 165)
        container.stepTransitionForTesting(now: reverseStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.isHidden)
        #expect(endCount == 1)

        // Actual live height drag during expand cancels and applies final frames BEFORE ending resize transaction.
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(beginCount == 2)
        update(height: 220)
        #expect(!container.isAnimatingTransition)
        #expect(endCount == 2)
        #expect(contentHeightAtEnd == 380)
        #expect(container.composerHost.frame == NSRect(x: 0, y: 0, width: 800, height: 220))
    }

    @Test func dockedQuickInputCollapseKeepsTextEditorVisibleUntilTransitionCompletes() throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        container.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        func makeComposer(isPresented: Bool) -> AnyView {
            AnyView(
                AgentQuickInputTextEditor(
                    text: .constant("draft"),
                    placeholder: "Type here…",
                    isPresented: isPresented,
                    focusRequestID: 0,
                    font: .systemFont(ofSize: 13),
                    onPasteImage: nil,
                    onSend: {},
                    onQueue: {},
                    onCancel: {}
                )
            )
        }

        func findScrollView(in view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView { return scroll }
            for sub in view.subviews {
                if let found = findScrollView(in: sub) { return found }
            }
            return nil
        }

        // Start open without animating (initial mount).
        container.update(
            content: AnyView(Color.clear),
            composer: makeComposer(isPresented: true),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()
        let scrollView = try #require(findScrollView(in: container.composerHost))
        #expect(!scrollView.isHidden)

        // Simulate composerHost updating from @ObservedObject BEFORE the parent dock container
        // calls update(composerHeight: 0): the text editor must NOT hide on frame 0 while the
        // enclosing dock container is about to animate the collapse.
        container.composerHost.rootView = makeComposer(isPresented: false)
        container.layoutSubtreeIfNeeded()
        #expect(!container.isAnimatingTransition)
        #expect(!scrollView.isHidden)

        // Start collapse transition: composerHost slides down and text editor stays visible during slide.
        let closeStart = CACurrentMediaTime()
        container.update(
            content: AnyView(Color.clear),
            composer: makeComposer(isPresented: false),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()
        #expect(container.isAnimatingTransition)
        #expect(!container.composerHost.isHidden)
        #expect(!scrollView.isHidden)

        // Once transition completes, composerHost hides the entire subtree.
        container.stepTransitionForTesting(now: closeStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.isHidden)
        #expect(scrollView.isHiddenOrHasHiddenAncestor)
    }

    @Test func frameProbeDefersReportingUntilDockedExpandTransitionCompletes() async throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        container.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        var reportedRects: [NSRect] = []
        func makeComposer(isActive: Bool) -> AnyView {
            AnyView(
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    Color.clear
                        .frame(height: 24)
                        .background(
                            QuickInputTabOverlayFrameProbe(isActive: isActive) { rect in
                                reportedRects.append(rect)
                            }
                        )
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            )
        }

        // Initial closed mount.
        container.update(
            content: AnyView(Color.clear),
            composer: makeComposer(isActive: false),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()

        // Expand with animation: probe must NOT report intermediate off-screen frames during slide.
        let openStart = CACurrentMediaTime()
        container.update(
            content: AnyView(Color.clear),
            composer: makeComposer(isActive: true),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()
        #expect(container.isAnimatingTransition)
        try await Task.sleep(for: .milliseconds(25))
        #expect(reportedRects.isEmpty)

        // Complete transition: probe must now report the final resting frame inside container bounds.
        container.stepTransitionForTesting(now: openStart + 0.25)
        #expect(!container.isAnimatingTransition)
        try await Task.sleep(for: .milliseconds(25))
        let finalRect = try #require(reportedRects.last)
        #expect(finalRect.minY >= 0)
        #expect(finalRect.height > 20)
    }

    @Test func floatingFallbackToggleFadesShadowWithCardAndDefersHideCallbackUntilComplete() async throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 240)
        )
        container.animationsEnabledOverride = true
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 240),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        var hideCallbackCount = 0
        func update(height: CGFloat) {
            container.update(
                content: AnyView(Color.clear),
                composer: AnyView(Color.clear),
                queue: AnyView(Color.clear),
                composerHeight: height,
                queueHeight: 0,
                onComposerDidHide: { hideCallbackCount += 1 },
                layoutMode: .dockedOrFloatingFallback
            )
            container.layoutSubtreeIfNeeded()
        }

        // Initial closed mount snaps without firing hide callback.
        update(height: 0)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.isHidden)

        // Frame 0 of floating expand: composerHost stays unhidden (alpha 0) so focus can attach,
        // while the shadow stays hidden until fade-in begins.
        let openStart = CACurrentMediaTime()
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(!container.isDocked)
        #expect(!container.composerHost.isHidden)
        #expect(container.composerHost.alphaValue == 0)
        #expect(container.composerShadowLayer.isHidden)

        // Mid-flight expand: card alpha and shadow layer opacity fade in lockstep.
        container.stepTransitionForTesting(now: openStart + 0.055)
        #expect(container.isAnimatingTransition)
        #expect(!container.composerShadowLayer.isHidden)
        #expect(container.composerHost.alphaValue > 0.4 && container.composerHost.alphaValue < 1)
        #expect(abs(Double(container.composerShadowLayer.opacity) - Double(container.composerHost.alphaValue)) < 0.01)

        // Complete expand.
        container.stepTransitionForTesting(now: openStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.alphaValue == 1)
        #expect(abs(container.composerShadowLayer.opacity - 1) < 0.001)

        // Start floating collapse: Frame 0 and mid-flight keep composerHost visible and do NOT fire hide callback yet.
        let closeStart = CACurrentMediaTime()
        update(height: 0)
        #expect(container.isAnimatingTransition)
        #expect(!container.composerHost.isHidden)
        #expect(container.composerHost.alphaValue == 1)
        try await Task.sleep(for: .milliseconds(20))
        #expect(hideCallbackCount == 0)

        container.stepTransitionForTesting(now: closeStart + 0.055)
        #expect(container.isAnimatingTransition)
        #expect(!container.composerHost.isHidden)
        #expect(container.composerHost.alphaValue > 0 && container.composerHost.alphaValue < 0.6)
        #expect(abs(Double(container.composerShadowLayer.opacity) - Double(container.composerHost.alphaValue)) < 0.01)
        #expect(hideCallbackCount == 0)

        // Complete collapse: composerHost and shadow hide, and onComposerDidHide fires asynchronously.
        container.stepTransitionForTesting(now: closeStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.isHidden)
        #expect(container.composerShadowLayer.isHidden)
        try await Task.sleep(for: .milliseconds(25))
        #expect(hideCallbackCount == 1)

        // Mid-flight reversal during floating expand must NOT snap alpha/shadow to 1.0 before fading out.
        let reopenStart = CACurrentMediaTime()
        update(height: 165)
        container.stepTransitionForTesting(now: reopenStart + 0.04)
        let midExpandAlpha = container.composerHost.alphaValue
        let midExpandY = container.composerHost.frame.minY
        #expect(midExpandAlpha > 0.1 && midExpandAlpha < 0.9)

        let reverseCloseStart = CACurrentMediaTime()
        update(height: 0)
        #expect(container.isAnimatingTransition)
        #expect(abs(container.composerHost.alphaValue - midExpandAlpha) < 0.01)
        #expect(abs(Double(container.composerShadowLayer.opacity) - Double(midExpandAlpha)) < 0.01)
        #expect(abs(container.composerHost.frame.minY - midExpandY) < 0.01)

        // Mid-flight reversal during floating collapse must NOT snap alpha/shadow to 0 before fading back in.
        container.stepTransitionForTesting(now: reverseCloseStart + 0.04)
        let midCollapseAlpha = container.composerHost.alphaValue
        let midCollapseY = container.composerHost.frame.minY
        #expect(midCollapseAlpha > 0.05 && midCollapseAlpha < midExpandAlpha)

        let reverseOpenStart = CACurrentMediaTime()
        update(height: 165)
        #expect(container.isAnimatingTransition)
        #expect(abs(container.composerHost.alphaValue - midCollapseAlpha) < 0.01)
        #expect(abs(Double(container.composerShadowLayer.opacity) - Double(midCollapseAlpha)) < 0.01)
        #expect(abs(container.composerHost.frame.minY - midCollapseY) < 0.01)
        #expect(hideCallbackCount == 1)

        container.stepTransitionForTesting(now: reverseOpenStart + 0.25)
        #expect(!container.isAnimatingTransition)
        #expect(container.composerHost.alphaValue == 1)
        #expect(abs(container.composerShadowLayer.opacity - 1) < 0.001)
        #expect(hideCallbackCount == 1)
    }

    @Test func closingAlreadyHiddenZeroWidthComposerStillInvokesHideCallback() async throws {
        let container = AgentQuickInputDockContainer.Container(frame: .zero)
        var hideCallbackCount = 0
        func update(height: CGFloat) {
            container.update(
                content: AnyView(Color.clear),
                composer: AnyView(Color.clear),
                queue: AnyView(Color.clear),
                composerHeight: height,
                queueHeight: 0,
                onComposerDidHide: { hideCallbackCount += 1 },
                layoutMode: .dockedOrFloatingFallback
            )
            container.layoutSubtreeIfNeeded()
        }

        update(height: 0)
        update(height: 165)
        #expect(container.composerHost.isHidden)
        update(height: 0)
        #expect(container.composerHost.isHidden)
        try await Task.sleep(for: .milliseconds(25))
        #expect(hideCallbackCount == 1)
    }

    @Test func shortPaneFallsBackToFloatingOverlayWithoutShrinkingContentHost() {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 240)
        )
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(Color.clear),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        container.layoutSubtreeIfNeeded()

        #expect(!container.isDocked)
        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 800, height: 240))
        #expect(container.composerHost.frame == NSRect(x: 16, y: 12, width: 768, height: 165))
        #expect(!container.composerShadowLayer.isHidden)

        // Growing past 256pt transitions smoothly into docked in-flow mode.
        container.setFrameSize(NSSize(width: 800, height: 300))
        container.layoutSubtreeIfNeeded()

        #expect(container.isDocked)
        // Clamped to 300 - 160 (minimumTerminalHeight) = 140pt.
        #expect(container.contentHost.frame == NSRect(x: 0, y: 140, width: 800, height: 160))
        #expect(container.composerHost.frame == NSRect(x: 0, y: 0, width: 800, height: 140))
        #expect(container.composerShadowLayer.isHidden)
    }

    @Test func tabOverlayPositionsUnclippedPopoverWhenComposerLivesInPane() throws {
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 900, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }

        var outsideDismissCount = 0
        let footerRect = NSRect(x: 0, y: 8, width: 420, height: 28)
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(EmptyView()),
            queue: AnyView(Color.clear),
            composerHeight: 0,
            queueHeight: 120,
            queueWidth: 380,
            composerAccessoryOrigin: CGPoint(x: 80, y: 42),
            activeComposerFooterRect: footerRect,
            onOutsideAccessoryMouseDown: { outsideDismissCount += 1 },
            layoutMode: .floating
        )
        container.layoutSubtreeIfNeeded()

        #expect(container.contentHost.frame == NSRect(x: 0, y: 0, width: 900, height: 600))
        #expect(container.composerHost.isHidden)
        #expect(!container.queueHost.isHidden)
        #expect(container.queueHost.frame == NSRect(x: 80, y: 42, width: 380, height: 120))

        func mouseDown(at point: NSPoint) throws -> NSEvent {
            try #require(NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: point,
                modifierFlags: [],
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 1,
                clickCount: 1,
                pressure: 1
            ))
        }

        // Clicking the docked pane's footer toggle strip must not dismiss the tab-level popover.
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 100, y: 20)))
        #expect(outsideDismissCount == 0)

        // Clicking outside dismisses the popover.
        _ = container.handleLocalMouseDown(try mouseDown(at: NSPoint(x: 650, y: 300)))
        #expect(outsideDismissCount == 1)
    }

    @Test func visualDockResizeStateSuppressesPTYCommitOnOpenDragAndClose() {
        var state = SurfaceCoreResizeState()
        let outer = CGSize(width: 800, height: 600)

        // Initial mount commits normally to PTY.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 0)
        #expect(state.request(outer) == .normal(outer))

        // Opening docked Quick Input shrinks visually with zero PTY commit.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 165)
        #expect(state.request(CGSize(width: 800, height: 435)) == .visualOnly(CGSize(width: 800, height: 435)))
        #expect(!state.hasUncommittedLiveSize)
        #expect(state.commitLiveSizeIfNeeded() == nil)

        // Dragging Quick Input height stays visual-only.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 220)
        #expect(state.request(CGSize(width: 800, height: 380)) == .visualOnly(CGSize(width: 800, height: 380)))
        #expect(!state.hasUncommittedLiveSize)

        // Closing Quick Input restores original height visually with zero PTY commit.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 0)
        #expect(state.request(outer) == .visualOnly(outer))
        #expect(!state.hasUncommittedLiveSize)

        // Genuinely resizing the window/split while docked commits to the PTY.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 165)
        #expect(state.request(CGSize(width: 800, height: 435)) == .visualOnly(CGSize(width: 800, height: 435)))

        let resizedOuter = CGSize(width: 600, height: 600)
        state.setVisualDockContext(outerSize: resizedOuter, dockedHeight: 165)
        #expect(state.request(CGSize(width: 600, height: 435)) == .normal(CGSize(width: 600, height: 435)))

        // Closing after a genuine outer resize commits the restored full pane size.
        state.setVisualDockContext(outerSize: resizedOuter, dockedHeight: 0)
        #expect(state.request(resizedOuter) == .normal(resizedOuter))

        // Width change inside the same outer pane (e.g. in-pane inspector/editor) must NOT stay visual-only.
        state.setVisualDockContext(outerSize: resizedOuter, dockedHeight: 165)
        #expect(state.request(CGSize(width: 600, height: 435)) == .visualOnly(CGSize(width: 600, height: 435)))
        #expect(state.request(CGSize(width: 380, height: 435)) == .normal(CGSize(width: 380, height: 435)))

        // During-drag live resize returning to committedSize still refreshes committedOuterSize.
        var dragState = SurfaceCoreResizeState()
        dragState.setVisualDockContext(outerSize: CGSize(width: 800, height: 600), dockedHeight: 0)
        #expect(dragState.request(CGSize(width: 800, height: 600)) == .normal(CGSize(width: 800, height: 600)))
        dragState.beginInteraction(mode: .duringDrag)
        dragState.setVisualDockContext(outerSize: CGSize(width: 800, height: 765), dockedHeight: 165)
        #expect(dragState.request(CGSize(width: 800, height: 600)) == nil)
        dragState.setVisualDockContext(outerSize: CGSize(width: 800, height: 700), dockedHeight: 165)
        #expect(dragState.request(CGSize(width: 800, height: 535)) == .live(CGSize(width: 800, height: 535)))
        dragState.setVisualDockContext(outerSize: CGSize(width: 800, height: 765), dockedHeight: 165)
        #expect(dragState.request(CGSize(width: 800, height: 600)) == .live(CGSize(width: 800, height: 600)))
        #expect(dragState.endInteraction() == nil)
        // Subsequent dock height drag inside the new outerSize stays visual-only.
        dragState.setVisualDockContext(outerSize: CGSize(width: 800, height: 765), dockedHeight: 200)
        #expect(dragState.request(CGSize(width: 800, height: 565)) == .visualOnly(CGSize(width: 800, height: 565)))
    }

    @Test func alternateScreenDockCommitsPTYResizeOnOpenDragAndClose() {
        var state = SurfaceCoreResizeState()
        let outer = CGSize(width: 800, height: 600)

        state.setVisualDockContext(outerSize: outer, dockedHeight: 0)
        #expect(state.request(outer, allowsVisualOnlyDock: false) == .normal(outer))

        // Opening docked Quick Input on alternate screen commits so the TUI reflows.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 165)
        #expect(
            state.request(CGSize(width: 800, height: 435), allowsVisualOnlyDock: false)
                == .normal(CGSize(width: 800, height: 435))
        )

        // Dragging Quick Input height on alternate screen also commits.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 220)
        #expect(
            state.request(CGSize(width: 800, height: 380), allowsVisualOnlyDock: false)
                == .normal(CGSize(width: 800, height: 380))
        )

        // Closing Quick Input restores full pane height via .normal so no blank bottom gap remains.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 0)
        #expect(state.request(outer, allowsVisualOnlyDock: false) == .normal(outer))

        // Opening on alternate screen, exiting to primary screen, then closing must still commit
        // the restored full height because committedSize was shrunk while on alternate screen.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 165)
        #expect(
            state.request(CGSize(width: 800, height: 435), allowsVisualOnlyDock: false)
                == .normal(CGSize(width: 800, height: 435))
        )
        state.setVisualDockContext(outerSize: outer, dockedHeight: 0)
        #expect(state.request(outer, allowsVisualOnlyDock: true) == .normal(outer))

        // Visually docking first and then transitioning to committed-dock mode at the same size
        // promotes the uncommitted live size via .commit.
        state.setVisualDockContext(outerSize: outer, dockedHeight: 165)
        #expect(
            state.request(CGSize(width: 800, height: 435), allowsVisualOnlyDock: true)
                == .visualOnly(CGSize(width: 800, height: 435))
        )
        #expect(
            state.request(CGSize(width: 800, height: 435), allowsVisualOnlyDock: false)
                == .commit
        )
    }

    @Test func tabOverlayFrameProbeConvertsNestedRightSplitCoordinatesToOutermostContainer() async throws {
        let outerTabContainer = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 900, height: 600)
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = outerTabContainer
        defer { window.contentView = nil; window.close() }

        var reportedRect: NSRect?
        let innerSplitContainer = HStack(spacing: 0) {
            Color.clear.frame(width: 450, height: 600)
            AgentQuickInputDockContainer(
                content: AnyView(Color.clear),
                composer: AnyView(
                    VStack {
                        Spacer()
                        HStack {
                            Spacer().frame(width: 50)
                            Color.clear
                                .frame(width: 28, height: 24)
                                .background(
                                    QuickInputTabOverlayFrameProbe(isActive: true) { rect in
                                        reportedRect = rect
                                    }
                                )
                            Spacer()
                        }
                        .padding(.bottom, 8)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                ),
                queue: AnyView(EmptyView()),
                composerHeight: 165,
                queueHeight: 0,
                layoutMode: .dockedOrFloatingFallback
            )
            .frame(width: 450, height: 600)
        }

        outerTabContainer.update(
            content: AnyView(innerSplitContainer),
            composer: AnyView(EmptyView()),
            queue: AnyView(EmptyView()),
            composerHeight: 0,
            queueHeight: 0,
            layoutMode: .floating
        )
        outerTabContainer.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        outerTabContainer.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(50))

        let rect = try #require(reportedRect)
        // Right pane starts at x=450, button has 50pt leading spacer -> x ≈ 500, y ≈ 8 in AppKit coordinates.
        #expect(abs(rect.minX - 500) < 2)
        #expect(abs(rect.minY - 8) < 2)
        #expect(abs(rect.width - 28) < 2)
        #expect(abs(rect.height - 24) < 2)
    }

    @Test func focusRequestIDZeroDoesNotStealFocusAfterPriorFocusHandled() async throws {
        var draft = ""
        let binding = Binding<String>(get: { draft }, set: { draft = $0 })
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 200),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        let external = NSTextField(frame: NSRect(x: 0, y: 150, width: 100, height: 24))
        root.addSubview(external)
        window.contentView = root
        window.makeKeyAndOrderFront(nil)
        defer { window.contentView = nil; window.close() }

        let host = NSHostingView(rootView: AgentQuickInputTextEditor(
            text: binding,
            placeholder: "test",
            isPresented: true,
            focusRequestID: 1,
            font: .systemFont(ofSize: 13),
            onPasteImage: nil,
            onSend: {},
            onQueue: {},
            onCancel: {}
        ))
        host.frame = NSRect(x: 0, y: 0, width: 400, height: 120)
        root.addSubview(host)
        root.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        #expect(window.firstResponder is ComposerTextView)

        // Move focus away to external control, then update with focusRequestID == 0 (non-focusing switch back).
        #expect(window.makeFirstResponder(external))
        host.rootView = AgentQuickInputTextEditor(
            text: binding,
            placeholder: "test",
            isPresented: true,
            focusRequestID: 0,
            font: .systemFont(ofSize: 13),
            onPasteImage: nil,
            onSend: {},
            onQueue: {},
            onCancel: {}
        )
        root.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        #expect(!(window.firstResponder is ComposerTextView))
    }

    @Test func footerLayoutModeCompactsAtNarrowSplitWidths() {
        #expect(QuickInputFooterLayoutMode.resolve(width: 520) == .regular)
        #expect(QuickInputFooterLayoutMode.resolve(width: 460) == .regular)
        #expect(QuickInputFooterLayoutMode.resolve(width: 459) == .compact)
        #expect(QuickInputFooterLayoutMode.resolve(width: 340) == .compact)
        #expect(QuickInputFooterLayoutMode.resolve(width: 339) == .iconOnly)
        #expect(QuickInputFooterLayoutMode.regular.showsSecondaryActionTitles)
        #expect(!QuickInputFooterLayoutMode.compact.showsSecondaryActionTitles)
        #expect(QuickInputFooterLayoutMode.compact.showsPrimaryActionTitle)
        #expect(!QuickInputFooterLayoutMode.iconOnly.showsPrimaryActionTitle)
    }

    @Test func dockedTransitionCompletionFreezesCommittedSurfaceBeforeResizeEndAndSkipsPlainShell() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let ghosttyApp = try #require(app.ghostty.app)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"

        let surface = Ghostty.SurfaceView(ghosttyApp, baseConfig: configuration)
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 0, y: 0, width: 800, height: 600)
        )
        container.animationsEnabledOverride = true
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

        func update(height: CGFloat) {
            container.update(
                content: AnyView(MountProbe { surface }),
                composer: AnyView(Color.clear),
                queue: AnyView(Color.clear),
                composerHeight: height,
                queueHeight: 0,
                layoutMode: .dockedOrFloatingFallback
            )
            container.layoutSubtreeIfNeeded()
        }

        // Initial mount with plain shell (`requiresCommittedDockResize == false`).
        update(height: 0)
        #expect(!surface.requiresCommittedDockResize)
        #expect(container.isPendingDockedOpen)

        let plainOpenStart = CACurrentMediaTime()
        update(height: 165)
        #expect(!container.isPendingDockedOpen)
        container.stepTransitionForTesting(now: plainOpenStart + 0.25)
        #expect(events == ["resizeEnd"])

        let plainCloseStart = CACurrentMediaTime()
        update(height: 0)
        container.stepTransitionForTesting(now: plainCloseStart + 0.25)
        #expect(events == ["resizeEnd", "resizeEnd"])

        // Enable committed dock resize (remote/TUI surface): both expand and collapse must freeze
        // BEFORE `TerminalSurfaceResizeInteraction.didEnd` fires, then release after timeout or interrupt.
        events.removeAll()
        let connection = try GitSSHConnection(destination: "devbox")
        surface.runtimeDescriptor = SessionRuntimeDescriptor(
            connection: connection,
            revision: "test",
            policy: .init()
        )
        #expect(surface.requiresCommittedDockResize)

        let expandStart = CACurrentMediaTime()
        update(height: 165)
        container.stepTransitionForTesting(now: expandStart + 0.25)
        #expect(events == ["freeze", "resizeEnd"])
        try await waitForAppKit(timeout: .seconds(1)) {
            events == ["freeze", "resizeEnd", "unfreeze"]
        }

        events.removeAll()
        let collapseStart = CACurrentMediaTime()
        update(height: 0)
        container.stepTransitionForTesting(now: collapseStart + 0.25)
        #expect(events == ["freeze", "resizeEnd"])
        surface.releaseAllRenderFreezes()
        #expect(events == ["freeze", "resizeEnd", "unfreeze"])
    }

    @Test func focusingQuickInputEditorScopesLayoutWithoutLayingOutWindowSiblings() async throws {
        final class LayoutSpyView: NSView {
            var layoutCount = 0
            override func layout() {
                super.layout()
                layoutCount += 1
            }
        }

        func findScrollView(in view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView { return scroll }
            for sub in view.subviews {
                if let found = findScrollView(in: sub) { return found }
            }
            return nil
        }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        let unrelatedSibling = LayoutSpyView(frame: NSRect(x: 0, y: 0, width: 200, height: 600))
        let container = AgentQuickInputDockContainer.Container(
            frame: NSRect(x: 200, y: 0, width: 600, height: 600)
        )
        root.addSubview(unrelatedSibling)
        root.addSubview(container)
        window.contentView = root
        window.makeKeyAndOrderFront(nil)
        defer { window.contentView = nil; window.close() }

        var draft = ""
        let binding = Binding<String>(get: { draft }, set: { draft = $0 })
        var focusReady = false
        container.update(
            content: AnyView(Color.clear),
            composer: AnyView(
                AgentQuickInputTextEditor(
                    text: binding,
                    placeholder: "test",
                    isPresented: true,
                    focusRequestID: 1,
                    font: .systemFont(ofSize: 13),
                    onPasteImage: nil,
                    onSend: {},
                    onQueue: {},
                    onCancel: {},
                    onPresentationReady: { focusReady = true }
                )
            ),
            queue: AnyView(Color.clear),
            composerHeight: 165,
            queueHeight: 0,
            layoutMode: .dockedOrFloatingFallback
        )
        root.layoutSubtreeIfNeeded()

        let scrollView = try #require(findScrollView(in: container.composerHost))
        let dirtyComposerChild = LayoutSpyView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
        container.composerHost.addSubview(dirtyComposerChild)

        // Synchronously verify `layoutForFocus(scrollView:)` lays out only the composer subtree
        // without flushing unrelated dirty siblings in `window.contentView`.
        unrelatedSibling.layoutCount = 0
        unrelatedSibling.needsLayout = true
        dirtyComposerChild.layoutCount = 0
        dirtyComposerChild.needsLayout = true
        AgentQuickInputTextEditor.layoutForFocus(scrollView: scrollView)
        #expect(dirtyComposerChild.layoutCount == 1)
        #expect(unrelatedSibling.layoutCount == 0)
        #expect(unrelatedSibling.needsLayout)

        try await waitForAppKit(timeout: .seconds(1)) { focusReady }
        #expect(window.firstResponder is ComposerTextView)
    }
}
