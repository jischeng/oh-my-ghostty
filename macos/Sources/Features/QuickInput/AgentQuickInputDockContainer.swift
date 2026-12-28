import AppKit
import SwiftUI

protocol FloatingAccessoryOcclusionContainer: AnyObject {
    func occludesContentPoint(inWindow pointInWindow: NSPoint) -> Bool
}

/// The terminal and accessories have one native geometry owner. Hosting views
/// render leaves only; none of their intrinsic sizes can resize this container.
struct AgentQuickInputDockContainer: NSViewRepresentable {
    enum LayoutMode: Equatable {
        /// Always float composer and queue cards over the full content bounds.
        case floating
        /// Dock the composer in-flow below content when the pane is tall enough,
        /// falling back to a floating card when the pane is shorter than
        /// `AgentQuickInputMetrics.minimumDockedPaneHeight`.
        case dockedOrFloatingFallback
    }

    let content: AnyView
    let composer: AnyView
    let queue: AnyView
    let composerHeight: CGFloat
    let queueHeight: CGFloat
    var queueWidth: CGFloat?
    var composerAccessoryOrigin: CGPoint?
    var activeComposerFooterRect: NSRect?
    var onOutsideAccessoryMouseDown: (() -> Void)?
    var onOverlayBoundsSizeChange: ((CGSize) -> Void)?
    var onComposerDidHide: (() -> Void)?
    var isPinned: Bool = false
    var layoutMode: LayoutMode = .floating
    var surfacePresentation: SurfacePresentation?

    func makeNSView(context: Context) -> Container { Container() }

    func updateNSView(_ view: Container, context: Context) {
        view.update(
            content: AnyView(content.environment(\.self, context.environment)),
            composer: AnyView(composer.environment(\.self, context.environment)),
            queue: AnyView(queue.environment(\.self, context.environment)),
            composerHeight: composerHeight,
            queueHeight: queueHeight,
            queueWidth: queueWidth,
            composerAccessoryOrigin: composerAccessoryOrigin,
            activeComposerFooterRect: activeComposerFooterRect,
            onOutsideAccessoryMouseDown: onOutsideAccessoryMouseDown,
            onOverlayBoundsSizeChange: onOverlayBoundsSizeChange,
            onComposerDidHide: onComposerDidHide,
            isPinned: isPinned,
            layoutMode: layoutMode,
            surfacePresentation: surfacePresentation
        )
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: Container, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
    }

    final class ComposerHostingView: NSHostingView<AnyView> {
        override func scrollWheel(with event: NSEvent) {
            // Swallow scroll events over Quick Input chrome so unhandled wheel deltas
            // cannot propagate through to the background terminal surface.
        }
    }

    final class CapsuleStackHostingView: NSHostingView<AnyView> {
        private var isForwardingScrollWheel = false

        var hasAnchorViews: Bool {
            !anchorViews(in: self).isEmpty
        }

        override func hitTest(_ point: NSPoint) -> NSView? {
            let localPoint = convert(point, from: superview)
            let anchors = anchorViews(in: self)
            guard !anchors.isEmpty else {
                return super.hitTest(point)
            }
            guard containsActiveColumnPoint(localPoint, anchors: anchors) else { return nil }
            if let hit = super.hitTest(point) {
                return hit
            }
            if let scrollView = descendantScrollView(),
               !scrollView.isHiddenOrHasHiddenAncestor {
                let pointInScroll = scrollView.convert(localPoint, from: self)
                if scrollView.bounds.contains(pointInScroll) {
                    let pointInScrollSuper = scrollView.superview?.convert(localPoint, from: self) ?? pointInScroll
                    return scrollView.hitTest(pointInScrollSuper) ?? scrollView
                }
            }
            return self
        }

        override func scrollWheel(with event: NSEvent) {
            guard !isForwardingScrollWheel else { return }
            let localPoint = convert(event.locationInWindow, from: nil)
            guard containsActiveColumnPoint(localPoint) else {
                super.scrollWheel(with: event)
                return
            }
            if let scrollView = descendantScrollView(),
               !scrollView.isHiddenOrHasHiddenAncestor {
                let pointInScroll = scrollView.convert(event.locationInWindow, from: nil)
                if !scrollView.bounds.contains(pointInScroll) {
                    isForwardingScrollWheel = true
                    defer { isForwardingScrollWheel = false }
                    scrollView.scrollWheel(with: event)
                }
            }
            // Swallow scroll events inside active capsule stacks so they never leak
            // to the underlying composer or terminal surface.
        }

        override func resetCursorRects() {
            super.resetCursorRects()
            if anchorViews(in: self).contains(where: { $0.isActive && !$0.isHiddenOrHasHiddenAncestor }) {
                addCursorRect(bounds, cursor: .arrow)
            }
        }

        func containsActiveColumnPoint(_ localPoint: NSPoint) -> Bool {
            containsActiveColumnPoint(localPoint, anchors: anchorViews(in: self))
        }

        private func containsActiveColumnPoint(
            _ localPoint: NSPoint,
            anchors: [FloatingAccessoryAnchor.AnchorView]
        ) -> Bool {
            guard bounds.contains(localPoint) else { return false }
            guard !anchors.isEmpty else { return true }

            var activeRects: [NSRect] = []
            var clippedScrollRects: [NSRect] = []
            for anchor in anchors where anchor.isActive && !anchor.isHiddenOrHasHiddenAncestor {
                let rectInHost = convert(anchor.bounds, from: anchor)
                if let clipView = anchor.enclosingScrollView?.contentView {
                    let clipInHost = convert(clipView.bounds, from: clipView)
                    let clipped = rectInHost.intersection(clipInHost)
                    guard !clipped.isNull, clipped.width > 0.5, clipped.height > 0.5 else { continue }
                    activeRects.append(clipped)
                    clippedScrollRects.append(clipped)
                } else {
                    guard rectInHost.width > 0.5, rectInHost.height > 0.5 else { continue }
                    activeRects.append(rectInHost)
                }
            }

            guard !activeRects.isEmpty else { return false }
            if activeRects.contains(where: { $0.contains(localPoint) }) {
                return true
            }

            let hasAbove = activeRects.contains { rect in
                localPoint.x >= rect.minX && localPoint.x <= rect.maxX && rect.minY >= localPoint.y
            }
            let hasBelow = activeRects.contains { rect in
                localPoint.x >= rect.minX && localPoint.x <= rect.maxX && rect.maxY <= localPoint.y
            }
            if hasAbove && hasBelow {
                return true
            }

            if let scrollView = descendantScrollView(),
               !scrollView.isHiddenOrHasHiddenAncestor {
                let scrollClipRect = convert(scrollView.contentView.bounds, from: scrollView.contentView)
                if scrollClipRect.contains(localPoint) {
                    let horizontalRects = clippedScrollRects.isEmpty ? activeRects : clippedScrollRects
                    if let minX = horizontalRects.map(\.minX).min(),
                       let maxX = horizontalRects.map(\.maxX).max(),
                       localPoint.x >= minX, localPoint.x <= maxX {
                        return true
                    }
                }
            }
            return false
        }

        private func anchorViews(in view: NSView) -> [FloatingAccessoryAnchor.AnchorView] {
            var result: [FloatingAccessoryAnchor.AnchorView] = []
            for subview in view.subviews {
                if let anchor = subview as? FloatingAccessoryAnchor.AnchorView {
                    result.append(anchor)
                } else {
                    result.append(contentsOf: anchorViews(in: subview))
                }
            }
            return result
        }
    }

    final class Container: NSView, FloatingAccessoryOcclusionContainer {
        let contentHost = NSHostingView(rootView: AnyView(EmptyView()))
        let composerHost = ComposerHostingView(rootView: AnyView(EmptyView()))
        let queueHost = CapsuleStackHostingView(rootView: AnyView(EmptyView()))
        let composerShadowLayer = CALayer()
        private var requestedComposerHeight: CGFloat = 0
        private var requestedQueueHeight: CGFloat = 0
        private var requestedQueueWidth: CGFloat?
        private var requestedComposerAccessoryOrigin: CGPoint?
        private var activeComposerFooterRect: NSRect?
        private var onOutsideAccessoryMouseDown: (() -> Void)?
        private var onOverlayBoundsSizeChange: ((CGSize) -> Void)?
        private var onComposerDidHide: (() -> Void)?
        private var lastReportedOverlayBoundsSize: CGSize = .zero
        private var mouseDownMonitor: Any?
        private(set) var isPinned: Bool = false
        private(set) var isDocked: Bool = false
        private var layoutMode: LayoutMode = .floating
        private weak var surfacePresentation: SurfacePresentation?
        private let floatingAccessoryViews = NSHashTable<NSView>.weakObjects()
        private var lastOverlayShadowVisible: Bool?
        private var lastOverlayShadowFrame: NSRect = .null
        private var lastOverlayShadowBoundsSize: CGSize = .zero
        private var lastOverlayShadowAlpha: Float?
        private var hasAppliedInitialLayout = false
        private var presentedComposerHeight: CGFloat = 0
        private var composerAnimFullHeight: CGFloat = 0
        private var composerAnimProgress: CGFloat = 1
        private var isFloatingComposerTransition = false
        private var floatingTransitionExpanding = false
        private let transitionAnimator = ShellLayoutTransitionAnimator(easing: TerminalChromeMotion.panelEaseOut)
        private weak var activeResizeTransactionWindow: NSWindow?
        static let transitionDuration = TerminalChromeMotion.composerDuration
        static let postResizeCommitFreezeDuration: TimeInterval =
            TerminalSurfaceResizeInteraction.postResizeCommitFreezeDuration

        var animationsEnabledOverride: Bool?
        var isAnimatingTransition: Bool { transitionAnimator.isRunning }
        var remainingDockedTransitionDuration: TimeInterval {
            guard transitionAnimator.isRunning, !isFloatingComposerTransition else { return 0 }
            return transitionAnimator.remainingDuration
        }
        /// True when the container is eligible for an animated docked transition
        /// that has not yet been applied by SwiftUI.
        var isPendingDockedOpen: Bool {
            !isDocked
                && requestedComposerHeight == 0
                && !transitionAnimator.isRunning
                && shouldAnimateTransitions
                && canDockInFlow(safeWidth: max(0, bounds.width), safeHeight: max(0, bounds.height))
        }
        var keepsComposerVisibleForCollapse: Bool {
            transitionAnimator.isRunning || (requestedComposerHeight > 0 && shouldAnimateTransitions)
        }

        private var activeTransitionFreezeTokens: [(surface: Ghostty.SurfaceView, token: UUID)] = []

        deinit {
            if let activeWindow = activeResizeTransactionWindow {
                TerminalSurfaceResizeInteraction.end(in: activeWindow)
            }
            let leftoverTokens = activeTransitionFreezeTokens
            if !leftoverTokens.isEmpty {
                DispatchQueue.main.async {
                    TerminalSurfaceResizeInteraction.releasePostResizeRenderFreezeTokens(leftoverTokens)
                }
            }
            if let mouseDownMonitor {
                NSEvent.removeMonitor(mouseDownMonitor)
            }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil {
                cancelTransitionIfNeeded()
            }
            updateMouseDownMonitor()
        }

        private func updateMouseDownMonitor() {
            if window == nil || onOutsideAccessoryMouseDown == nil {
                if let mouseDownMonitor {
                    NSEvent.removeMonitor(mouseDownMonitor)
                    self.mouseDownMonitor = nil
                }
                return
            }
            guard mouseDownMonitor == nil else { return }
            mouseDownMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown]
            ) { [weak self] event in
                self?.handleLocalMouseDown(event) ?? event
            }
        }

        @discardableResult
        func handleLocalMouseDown(_ event: NSEvent) -> NSEvent {
            guard let window, event.window === window,
                  !queueHost.isHidden,
                  let onOutsideAccessoryMouseDown else {
                return event
            }
            let pt = convert(event.locationInWindow, from: nil)
            if queueHost.hitTest(pt) != nil {
                return event
            }
            if !composerHost.isHidden,
               composerHost.frame.contains(pt),
               pt.y < composerHost.frame.minY + 36 {
                return event
            }
            if let activeComposerFooterRect, activeComposerFooterRect.contains(pt) {
                return event
            }
            onOutsideAccessoryMouseDown()
            return event
        }

        func registerFloatingAccessoryView(_ view: NSView) {
            floatingAccessoryViews.add(view)
        }

        func unregisterFloatingAccessoryView(_ view: NSView) {
            floatingAccessoryViews.remove(view)
        }

        func occludesContentPoint(inWindow pointInWindow: NSPoint) -> Bool {
            let local = convert(pointInWindow, from: nil)
            if !isDocked, !composerHost.isHidden, composerHost.frame.contains(local) {
                return true
            }
            if !queueHost.isHidden {
                let queueLocal = queueHost.convert(pointInWindow, from: nil)
                if queueHost.containsActiveColumnPoint(queueLocal) {
                    return true
                }
            }
            if let window = self.window {
                for accessory in floatingAccessoryViews.allObjects
                where !accessory.isHiddenOrHasHiddenAncestor && accessory.window === window {
                    let accessoryPoint = accessory.convert(pointInWindow, from: nil)
                    if let anchor = accessory as? FloatingAccessoryAnchor.AnchorView {
                        if anchor.containsActivePoint(accessoryPoint) {
                            return true
                        }
                    } else if accessory.bounds.contains(accessoryPoint) {
                        return true
                    }
                }
            }
            return false
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            clipsToBounds = true
            layer?.masksToBounds = true
            for host in [contentHost, composerHost, queueHost] {
                host.wantsLayer = true
                host.sizingOptions = []
                addSubview(host)
            }
            composerShadowLayer.backgroundColor = NSColor.clear.cgColor
            composerShadowLayer.isOpaque = false
            composerShadowLayer.isHidden = true
            if let containerLayer = layer, let composerLayer = composerHost.layer {
                containerLayer.insertSublayer(composerShadowLayer, below: composerLayer)
            }
            configureOverlayLayers(composerVisible: false)
            composerHost.isHidden = true
            queueHost.isHidden = true
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        private var shouldAnimateTransitions: Bool {
            if let override = animationsEnabledOverride { return override }
            guard !OMGApplicationEnvironment.isRunningTests else { return false }
            guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return false }
            return window?.isVisible == true && !isHiddenOrHasHiddenAncestor && bounds.width > 0 && bounds.height > 0
        }

        func stepTransitionForTesting(now: CFTimeInterval) {
            transitionAnimator.step(now: now)
        }

        func update(
            content: AnyView,
            composer: AnyView,
            queue: AnyView,
            composerHeight: CGFloat,
            queueHeight: CGFloat,
            queueWidth: CGFloat? = nil,
            composerAccessoryOrigin: CGPoint? = nil,
            activeComposerFooterRect: NSRect? = nil,
            onOutsideAccessoryMouseDown: (() -> Void)? = nil,
            onOverlayBoundsSizeChange: ((CGSize) -> Void)? = nil,
            onComposerDidHide: (() -> Void)? = nil,
            isPinned: Bool = false,
            layoutMode: LayoutMode = .floating,
            surfacePresentation: SurfacePresentation? = nil
        ) {
            let previousRequestedComposerHeight = requestedComposerHeight
            let nextRequestedComposerHeight = max(0, composerHeight)

            requestedComposerHeight = nextRequestedComposerHeight
            requestedQueueHeight = max(0, queueHeight)
            requestedQueueWidth = queueWidth.map { max(0, $0) }
            requestedComposerAccessoryOrigin = composerAccessoryOrigin
            self.activeComposerFooterRect = activeComposerFooterRect
            self.onOutsideAccessoryMouseDown = onOutsideAccessoryMouseDown
            self.onOverlayBoundsSizeChange = onOverlayBoundsSizeChange
            self.onComposerDidHide = onComposerDidHide
            updateMouseDownMonitor()
            self.isPinned = isPinned
            self.layoutMode = layoutMode
            self.surfacePresentation = surfacePresentation

            let didToggleComposer = hasAppliedInitialLayout
                && ((previousRequestedComposerHeight == 0) != (nextRequestedComposerHeight == 0))

            if didToggleComposer && shouldAnimateTransitions {
                startComposerTransition(expanding: nextRequestedComposerHeight > 0)
            } else if transitionAnimator.isRunning {
                // Live height drag while visible: cancel transition and snap to dragged height.
                // Ignore unrelated SwiftUI re-renders (e.g. frame probes or draft import)
                // that keep the same requested height so the toggle animation completes smoothly.
                if nextRequestedComposerHeight > 0
                    && previousRequestedComposerHeight > 0
                    && abs(nextRequestedComposerHeight - previousRequestedComposerHeight) > 0.5 {
                    cancelTransitionIfNeeded(applyFramesBeforeEnd: true)
                }
            } else {
                presentedComposerHeight = resolvedDockedComposerHeight(for: nextRequestedComposerHeight)
            }

            hasAppliedInitialLayout = true
            let previousContentSize = contentHost.frame.size
            let wasComposerHidden = composerHost.isHidden
            let backdropChanged = applyAccessoryFrames(notifyBackdrop: false)
            if didToggleComposer,
               nextRequestedComposerHeight == 0,
               !transitionAnimator.isRunning,
               wasComposerHidden,
               composerHost.isHidden,
               let onComposerDidHide {
                DispatchQueue.main.async {
                    onComposerDidHide()
                }
            }
            // Preserve the Surface and ComposerTextView instances, including
            // first responder, selection, marked text and scrollback state.
            contentHost.rootView = content
            if nextRequestedComposerHeight > 0 || !wasComposerHidden || !composerHost.isHidden {
                composerHost.rootView = composer
            }
            queueHost.rootView = queue
            if backdropChanged {
                if contentHost.frame.size != previousContentSize {
                    contentHost.layoutSubtreeIfNeeded()
                }
                notifyEnclosingTerminalShellBackdrop()
            }
        }

        override func layout() {
            let backdropChanged = applyAccessoryFrames(notifyBackdrop: false)
            super.layout()
            if backdropChanged {
                notifyEnclosingTerminalShellBackdrop()
            }
            reportOverlayBoundsSizeIfNeeded()
        }

        override func setFrameSize(_ newSize: NSSize) {
            super.setFrameSize(newSize)
            applyAccessoryFrames()
            reportOverlayBoundsSizeIfNeeded()
        }

        private func reportOverlayBoundsSizeIfNeeded() {
            guard requestedQueueHeight > 0,
                  let onOverlayBoundsSizeChange,
                  bounds.width > 0, bounds.height > 0 else { return }
            let size = bounds.size
            guard abs(lastReportedOverlayBoundsSize.width - size.width) > 0.5
                || abs(lastReportedOverlayBoundsSize.height - size.height) > 0.5 else { return }
            lastReportedOverlayBoundsSize = size
            DispatchQueue.main.async {
                onOverlayBoundsSizeChange(size)
            }
        }

        private func canDockInFlow(safeWidth: CGFloat, safeHeight: CGFloat) -> Bool {
            layoutMode == .dockedOrFloatingFallback
                && safeWidth > 0
                && AgentQuickInputMetrics.shouldDockInFlow(availableHeight: safeHeight)
        }

        private func resolvedDockedComposerHeight(for requested: CGFloat) -> CGFloat {
            guard requested > 0 else { return 0 }
            let safeHeight = max(0, bounds.height)
            let maxDockedHeight = max(
                AgentQuickInputMetrics.minimumHeight,
                safeHeight - AgentQuickInputMetrics.minimumTerminalHeight
            )
            return min(requested, maxDockedHeight)
        }

        private func startComposerTransition(expanding: Bool) {
            let safeWidth = max(0, bounds.width)
            let safeHeight = max(0, bounds.height)
            let dockedFlow = canDockInFlow(safeWidth: safeWidth, safeHeight: safeHeight)

            if dockedFlow {
                let startHeight = presentedComposerHeight
                let targetHeight = expanding ? resolvedDockedComposerHeight(for: requestedComposerHeight) : 0
                composerAnimFullHeight = max(
                    startHeight,
                    targetHeight,
                    composerHost.frame.height,
                    AgentQuickInputMetrics.minimumHeight
                )
                isFloatingComposerTransition = false
                composerHost.alphaValue = 1

                if activeResizeTransactionWindow == nil, let window {
                    activeResizeTransactionWindow = window
                    TerminalSurfaceResizeInteraction.begin(in: window)
                }
                if activeTransitionFreezeTokens.isEmpty {
                    activeTransitionFreezeTokens = TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreezeTokens(
                        in: contentHost,
                        timeout: 0.50,
                        releaseOnPostResizeSettle: false
                    )
                } else {
                    activeTransitionFreezeTokens = TerminalSurfaceResizeInteraction.renewPostResizeRenderFreezeTokens(
                        activeTransitionFreezeTokens,
                        timeout: 0.50,
                        releaseOnPostResizeSettle: false
                    )
                }

                let travel = abs(targetHeight - startHeight)
                let scale = window?.backingScaleFactor ?? 1
                func alignedHeight(at progress: CGFloat) -> CGFloat {
                    let height = startHeight + (targetHeight - startHeight) * progress
                    return (height * scale).rounded() / scale
                }
                let initial = transitionAnimator.start(
                    in: self,
                    duration: Self.transitionDuration,
                    travelFraction: travel / max(1, composerAnimFullHeight),
                    onTick: { [weak self] eased in
                        guard let self else { return }
                        let height = alignedHeight(at: eased)
                        guard height != self.presentedComposerHeight else { return }
                        self.presentedComposerHeight = height
                        self.applyAccessoryFramesSynchronously()
                    },
                    onComplete: { [weak self] in
                        guard let self else { return }
                        self.presentedComposerHeight = self.resolvedDockedComposerHeight(
                            for: self.requestedComposerHeight
                        )
                        self.acquirePostResizeRenderFreezeIfNeeded()
                        self.releaseTransitionFreezeTokens()
                        self.applyAccessoryFramesSynchronously()
                        self.endResizeTransactionIfNeeded()
                        self.scheduleFrameProbeReportsIfNeeded()
                    }
                )
                if initial > 0 { presentedComposerHeight = alignedHeight(at: initial) }
            } else {
                let startProgress: CGFloat = (transitionAnimator.isRunning && isFloatingComposerTransition)
                    ? composerAnimProgress
                    : (expanding ? 0 : 1)
                let targetProgress: CGFloat = expanding ? 1 : 0
                isFloatingComposerTransition = true
                floatingTransitionExpanding = expanding
                composerAnimFullHeight = max(
                    requestedComposerHeight,
                    composerHost.frame.height,
                    AgentQuickInputMetrics.minimumHeight
                )

                let initial = transitionAnimator.start(
                    in: self,
                    duration: Self.transitionDuration,
                    travelFraction: abs(targetProgress - startProgress),
                    onTick: { [weak self] eased in
                        guard let self else { return }
                        self.composerAnimProgress = startProgress + (targetProgress - startProgress) * eased
                        self.applyAccessoryFramesSynchronously()
                    },
                    onComplete: { [weak self] in
                        guard let self else { return }
                        self.isFloatingComposerTransition = false
                        self.composerAnimProgress = 1
                        self.composerHost.alphaValue = 1
                        self.applyAccessoryFramesSynchronously()
                        self.scheduleFrameProbeReportsIfNeeded()
                    }
                )
                composerAnimProgress = startProgress + (targetProgress - startProgress) * initial
            }
        }

        private func cancelTransitionIfNeeded(applyFramesBeforeEnd: Bool = false) {
            guard transitionAnimator.isRunning || activeResizeTransactionWindow != nil else { return }
            let wasDockedTransition = !isFloatingComposerTransition
            transitionAnimator.stop()
            isFloatingComposerTransition = false
            composerAnimProgress = 1
            composerHost.alphaValue = 1
            presentedComposerHeight = resolvedDockedComposerHeight(for: requestedComposerHeight)
            if applyFramesBeforeEnd {
                if wasDockedTransition {
                    acquirePostResizeRenderFreezeIfNeeded()
                }
                applyAccessoryFramesSynchronously()
            }
            endResizeTransactionIfNeeded()
            scheduleFrameProbeReportsIfNeeded()
        }

        private func scheduleFrameProbeReportsIfNeeded() {
            guard requestedComposerHeight > 0 else { return }
            func schedule(in view: NSView) {
                if let probe = view as? QuickInputTabOverlayFrameProbe.ProbeView {
                    probe.scheduleReport()
                }
                for subview in view.subviews {
                    schedule(in: subview)
                }
            }
            schedule(in: composerHost)
        }

        private func acquirePostResizeRenderFreezeIfNeeded() {
            guard activeResizeTransactionWindow != nil else { return }
            TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreeze(
                in: contentHost,
                timeout: Self.postResizeCommitFreezeDuration
            )
        }

        private func releaseTransitionFreezeTokens() {
            guard !activeTransitionFreezeTokens.isEmpty else { return }
            let tokens = activeTransitionFreezeTokens
            activeTransitionFreezeTokens.removeAll()
            TerminalSurfaceResizeInteraction.releasePostResizeRenderFreezeTokens(tokens)
        }

        private func endResizeTransactionIfNeeded() {
            guard let window = activeResizeTransactionWindow else {
                releaseTransitionFreezeTokens()
                return
            }
            activeResizeTransactionWindow = nil
            releaseTransitionFreezeTokens()
            TerminalSurfaceResizeInteraction.end(in: window)
        }

        private func applyAccessoryFramesSynchronously() {
            let previousContentSize = contentHost.frame.size
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let backdropChanged = applyAccessoryFrames(notifyBackdrop: false)
            if contentHost.frame.size != previousContentSize {
                contentHost.layoutSubtreeIfNeeded()
            }
            if backdropChanged {
                notifyEnclosingTerminalShellBackdrop()
            }
            CATransaction.commit()
        }

        @discardableResult
        private func applyAccessoryFrames(notifyBackdrop: Bool = true) -> Bool {
            let previousDocked = isDocked
            let previousComposerHidden = composerHost.isHidden
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                context.allowsImplicitAnimation = false
                let safeWidth = max(0, bounds.width)
                let safeHeight = max(0, bounds.height)

                let isDockedAnimating = transitionAnimator.isRunning && !isFloatingComposerTransition
                let effectiveRequestedDockedHeight = isDockedAnimating
                    ? presentedComposerHeight
                    : requestedComposerHeight
                let shouldDock = canDockInFlow(safeWidth: safeWidth, safeHeight: safeHeight)
                    && (effectiveRequestedDockedHeight > 0 || isDockedAnimating)
                isDocked = shouldDock

                let contentFrame: NSRect
                let composerFrame: NSRect
                let nextComposerHeight: CGFloat
                let composerVisible: Bool

                let insetX = min(
                    AgentQuickInputMetrics.floatingHorizontalInset,
                    max(0, (safeWidth - 120) * 0.5)
                )
                let cardWidth = max(0, safeWidth - insetX * 2)
                let topMargin = min(AgentQuickInputMetrics.floatingTopMargin, safeHeight * 0.1)
                let availableOverlay = max(
                    0,
                    safeHeight - AgentQuickInputMetrics.floatingBottomInset - topMargin
                )

                if shouldDock {
                    let maxDockedHeight = max(
                        AgentQuickInputMetrics.minimumHeight,
                        safeHeight - AgentQuickInputMetrics.minimumTerminalHeight
                    )
                    if isDockedAnimating {
                        nextComposerHeight = min(max(0, presentedComposerHeight), maxDockedHeight)
                        let fullHeight = min(max(composerAnimFullHeight, nextComposerHeight), maxDockedHeight)
                        // Decouple the slide from per-tick SurfaceView resizing:
                        // keep contentHost full-height behind the sliding composer so
                        // expanding slides over it (shrinking once in onComplete behind
                        // the render freeze) and collapsing reveals full content with zero gap.
                        contentFrame = NSRect(
                            x: 0,
                            y: 0,
                            width: safeWidth,
                            height: safeHeight
                        )
                        composerFrame = NSRect(
                            x: 0,
                            y: nextComposerHeight - fullHeight,
                            width: safeWidth,
                            height: fullHeight
                        )
                        composerVisible = nextComposerHeight > 0.5 || requestedComposerHeight > 0
                    } else {
                        nextComposerHeight = min(requestedComposerHeight, maxDockedHeight)
                        presentedComposerHeight = nextComposerHeight
                        contentFrame = NSRect(
                            x: 0,
                            y: nextComposerHeight,
                            width: safeWidth,
                            height: max(0, safeHeight - nextComposerHeight)
                        )
                        composerFrame = NSRect(
                            x: 0,
                            y: 0,
                            width: safeWidth,
                            height: nextComposerHeight
                        )
                        composerVisible = nextComposerHeight > 0
                    }
                    composerHost.alphaValue = 1
                    surfacePresentation?.setVisualDockContext(
                        outerSize: bounds.size,
                        dockedHeight: isDockedAnimating ? 0 : nextComposerHeight
                    )
                } else {
                    contentFrame = NSRect(x: 0, y: 0, width: safeWidth, height: safeHeight)
                    let floatingHeightSource = (isFloatingComposerTransition && !floatingTransitionExpanding)
                        ? composerAnimFullHeight
                        : requestedComposerHeight
                    nextComposerHeight = cardWidth > 0
                        ? min(floatingHeightSource, availableOverlay)
                        : 0
                    let baseComposerY = nextComposerHeight > 0
                        ? min(AgentQuickInputMetrics.floatingBottomInset, max(0, safeHeight - nextComposerHeight))
                        : 0
                    let slideOffset: CGFloat = isFloatingComposerTransition
                        ? (1 - composerAnimProgress) * 10
                        : 0
                    composerFrame = NSRect(
                        x: insetX,
                        y: baseComposerY - slideOffset,
                        width: cardWidth,
                        height: nextComposerHeight
                    )
                    composerHost.alphaValue = isFloatingComposerTransition ? composerAnimProgress : 1
                    composerVisible = isFloatingComposerTransition
                        ? (nextComposerHeight > 0 && (floatingTransitionExpanding || composerAnimProgress > 0.01))
                        : (nextComposerHeight > 0)
                    surfacePresentation?.setVisualDockContext(
                        outerSize: bounds.size,
                        dockedHeight: 0
                    )
                }

                let nextQueueHeight: CGFloat
                let queueFrame: NSRect
                if requestedQueueHeight > 0, let origin = requestedComposerAccessoryOrigin {
                    let rawY = nextComposerHeight > 0
                        ? composerFrame.minY + origin.y
                        : max(0, origin.y)
                    let minQueueX: CGFloat = nextComposerHeight > 0 ? insetX : 8
                    let maxAvailableWidth = max(0, safeWidth - minQueueX * 2)
                    nextQueueHeight = maxAvailableWidth > 0
                        ? min(requestedQueueHeight, max(0, safeHeight - topMargin - rawY))
                        : 0
                    let resolvedWidth = min(maxAvailableWidth, requestedQueueWidth ?? maxAvailableWidth)
                    let maxQueueX = max(minQueueX, safeWidth - minQueueX - resolvedWidth)
                    let baseX = nextComposerHeight > 0 ? composerFrame.minX + origin.x : origin.x
                    let queueX = min(max(minQueueX, baseX), maxQueueX)
                    queueFrame = NSRect(
                        x: queueX,
                        y: nextQueueHeight > 0 ? rawY : 0,
                        width: resolvedWidth,
                        height: nextQueueHeight
                    )
                } else {
                    let stackGap = nextComposerHeight > 0
                        ? AgentQuickInputMetrics.floatingStackSpacing
                        : 0
                    let remainingForQueue = max(0, availableOverlay - nextComposerHeight - stackGap)
                    nextQueueHeight = cardWidth > 0
                        ? min(requestedQueueHeight, remainingForQueue)
                        : 0
                    let queueY: CGFloat = if nextQueueHeight > 0 {
                        nextComposerHeight > 0
                            ? composerFrame.minY + nextComposerHeight + AgentQuickInputMetrics.floatingStackSpacing
                            : min(AgentQuickInputMetrics.floatingBottomInset, max(0, safeHeight - nextQueueHeight))
                    } else {
                        0
                    }
                    if nextQueueHeight > 0,
                       nextComposerHeight == 0,
                       let requestedQueueWidth {
                        let resolvedWidth = min(cardWidth, requestedQueueWidth)
                        let queueX = max(insetX, safeWidth - insetX - resolvedWidth)
                        queueFrame = NSRect(x: queueX, y: queueY, width: resolvedWidth, height: nextQueueHeight)
                    } else {
                        queueFrame = NSRect(x: insetX, y: queueY, width: cardWidth, height: nextQueueHeight)
                    }
                }

                let frames: [(NSView, NSRect)] = [
                    (contentHost, contentFrame),
                    (composerHost, composerFrame),
                    (queueHost, queueFrame)
                ]
                for (host, frame) in frames where host.frame != frame {
                    if host.frame.size == frame.size {
                        host.setFrameOrigin(frame.origin)
                    } else {
                        host.frame = frame
                    }
                }
                if composerHost.isHidden != !composerVisible {
                    composerHost.isHidden = !composerVisible
                    if composerHost.isHidden {
                        window?.invalidateCursorRects(for: composerHost)
                        if let onComposerDidHide {
                            DispatchQueue.main.async {
                                onComposerDidHide()
                            }
                        }
                    }
                }
                if queueHost.isHidden != (nextQueueHeight == 0) {
                    queueHost.isHidden = nextQueueHeight == 0
                }
                configureOverlayLayers(
                    composerVisible: composerVisible
                        && !shouldDock
                        && (!isFloatingComposerTransition || composerAnimProgress > 0.01),
                    shadowAlpha: isFloatingComposerTransition ? Float(composerAnimProgress) : 1
                )
            }
            let backdropChanged = previousDocked != isDocked || previousComposerHidden != composerHost.isHidden
            if notifyBackdrop && backdropChanged {
                notifyEnclosingTerminalShellBackdrop()
            }
            return backdropChanged
        }

        private func configureOverlayLayers(composerVisible: Bool, shadowAlpha: Float = 1) {
            let effectiveVisible = composerVisible && !composerHost.bounds.isEmpty
            let effectiveShadowAlpha: Float = effectiveVisible ? min(max(shadowAlpha, 0), 1) : 0
            let targetFrame = effectiveVisible ? composerHost.frame : .zero
            let targetBoundsSize = effectiveVisible ? composerHost.bounds.size : .zero
            if lastOverlayShadowVisible == effectiveVisible,
               lastOverlayShadowFrame == targetFrame,
               let lastAlpha = lastOverlayShadowAlpha,
               abs(lastAlpha - effectiveShadowAlpha) < 0.001,
               composerShadowLayer.superlayer != nil {
                return
            }
            if effectiveVisible,
               lastOverlayShadowVisible == true,
               lastOverlayShadowBoundsSize == targetBoundsSize,
               composerShadowLayer.superlayer != nil {
                let pad: CGFloat = 44
                lastOverlayShadowFrame = targetFrame
                lastOverlayShadowAlpha = effectiveShadowAlpha
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                composerShadowLayer.frame = targetFrame.insetBy(dx: -pad, dy: -pad)
                composerShadowLayer.opacity = effectiveShadowAlpha
                CATransaction.commit()
                return
            }
            lastOverlayShadowVisible = effectiveVisible
            lastOverlayShadowFrame = targetFrame
            lastOverlayShadowBoundsSize = targetBoundsSize
            lastOverlayShadowAlpha = effectiveShadowAlpha

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }

            for host in [composerHost, queueHost] {
                host.wantsLayer = true
                host.layer?.masksToBounds = false
                host.layer?.backgroundColor = NSColor.clear.cgColor
            }
            // Keep composerHost completely unmasked and shadow-free so an
            // in-window NSVisualEffectView samples underlying layers cleanly.
            composerHost.layer?.shadowOpacity = 0
            composerHost.layer?.shadowPath = nil
            composerHost.layer?.mask = nil

            if composerShadowLayer.superlayer == nil,
               let containerLayer = layer,
               let composerLayer = composerHost.layer {
                containerLayer.insertSublayer(composerShadowLayer, below: composerLayer)
            }

            if effectiveVisible {
                let pad: CGFloat = 44
                composerShadowLayer.frame = composerHost.frame.insetBy(dx: -pad, dy: -pad)
                let localCard = CGRect(
                    x: pad,
                    y: pad,
                    width: composerHost.bounds.width,
                    height: composerHost.bounds.height
                )
                let cardPath = CGPath(
                    roundedRect: localCard,
                    cornerWidth: AgentQuickInputMetrics.cardCornerRadius,
                    cornerHeight: AgentQuickInputMetrics.cardCornerRadius,
                    transform: nil
                )
                composerShadowLayer.shadowColor = NSColor.black.cgColor
                composerShadowLayer.shadowOpacity = 0.30
                composerShadowLayer.shadowRadius = 18
                composerShadowLayer.shadowOffset = CGSize(width: 0, height: -5)
                composerShadowLayer.shadowPath = cardPath
                composerShadowLayer.opacity = effectiveShadowAlpha
                composerShadowLayer.isHidden = false

                let maskPath = CGMutablePath()
                maskPath.addRect(composerShadowLayer.bounds)
                maskPath.addPath(cardPath)
                let maskLayer = (composerShadowLayer.mask as? CAShapeLayer) ?? CAShapeLayer()
                maskLayer.frame = composerShadowLayer.bounds
                maskLayer.fillRule = .evenOdd
                maskLayer.path = maskPath
                composerShadowLayer.mask = maskLayer
            } else {
                composerShadowLayer.shadowOpacity = 0
                composerShadowLayer.shadowPath = nil
                composerShadowLayer.mask = nil
                composerShadowLayer.opacity = 0
                composerShadowLayer.isHidden = true
            }
        }
    }
}

/// Registers an overlaid per-pane floating badge with the enclosing dock
/// container so terminal hover/link hints stay suppressed underneath it.
struct FloatingAccessoryAnchor: NSViewRepresentable {
    var isActive: Bool = true

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.isActive = isActive
        return view
    }

    func updateNSView(_ view: AnchorView, context: Context) {
        view.isActive = isActive
        view.syncRegistration()
    }

    static func dismantleNSView(_ view: AnchorView, coordinator: ()) {
        view.unregister()
    }

    final class AnchorView: NSView {
        private weak var registeredContainer: AgentQuickInputDockContainer.Container?
        var isActive: Bool = true {
            didSet {
                guard isActive != oldValue else { return }
                syncRegistration()
            }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func containsActivePoint(_ pointInAnchor: NSPoint) -> Bool {
            guard isActive, !isHiddenOrHasHiddenAncestor, bounds.contains(pointInAnchor) else {
                return false
            }
            if let clipView = enclosingScrollView?.contentView {
                return clipView.bounds.contains(convert(pointInAnchor, to: clipView))
            }
            return true
        }

        override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            syncRegistration()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            syncRegistration()
        }

        func syncRegistration() {
            let container = enclosingDockContainer()
            guard isActive else {
                registeredContainer?.unregisterFloatingAccessoryView(self)
                container?.unregisterFloatingAccessoryView(self)
                registeredContainer = container
                return
            }
            if registeredContainer !== container {
                registeredContainer?.unregisterFloatingAccessoryView(self)
                registeredContainer = container
            }
            container?.registerFloatingAccessoryView(self)
        }

        func unregister() {
            registeredContainer?.unregisterFloatingAccessoryView(self)
            registeredContainer = nil
        }
    }
}

/// Bridges inter-capsule gaps in standalone floating stacks (such as the per-pane
/// bottom-right Queue overlay) so wheel events and cursors stay out of the terminal.
struct QuickInputScrollTrapBackground: NSViewRepresentable {
    var isActive: Bool = true

    func makeNSView(context: Context) -> TrapView {
        let view = TrapView()
        view.isActive = isActive
        return view
    }

    func updateNSView(_ view: TrapView, context: Context) {
        view.isActive = isActive
        view.syncRegistration()
    }

    static func dismantleNSView(_ view: TrapView, coordinator: ()) {
        view.unregister()
    }

    final class TrapView: NSView {
        private weak var registeredContainer: AgentQuickInputDockContainer.Container?
        private var isForwardingScrollWheel = false
        var isActive: Bool = true {
            didSet {
                guard isActive != oldValue else { return }
                syncRegistration()
                window?.invalidateCursorRects(for: self)
            }
        }

        override func hitTest(_ point: NSPoint) -> NSView? {
            guard isActive, !isHiddenOrHasHiddenAncestor else { return nil }
            let localPoint = convert(point, from: superview)
            return bounds.contains(localPoint) ? self : nil
        }

        override func scrollWheel(with event: NSEvent) {
            guard isActive else {
                super.scrollWheel(with: event)
                return
            }
            guard !isForwardingScrollWheel else { return }
            if let root = superview?.superview,
               let scrollView = root.descendantScrollView(),
               !scrollView.isHiddenOrHasHiddenAncestor {
                let pointInScroll = scrollView.convert(event.locationInWindow, from: nil)
                if !scrollView.bounds.contains(pointInScroll) {
                    isForwardingScrollWheel = true
                    defer { isForwardingScrollWheel = false }
                    scrollView.scrollWheel(with: event)
                }
            }
        }

        override func resetCursorRects() {
            super.resetCursorRects()
            if isActive {
                addCursorRect(bounds, cursor: .arrow)
            }
        }

        override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            syncRegistration()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            syncRegistration()
        }

        func syncRegistration() {
            let container = enclosingDockContainer()
            guard isActive else {
                registeredContainer?.unregisterFloatingAccessoryView(self)
                container?.unregisterFloatingAccessoryView(self)
                registeredContainer = container
                return
            }
            if registeredContainer !== container {
                registeredContainer?.unregisterFloatingAccessoryView(self)
                registeredContainer = container
            }
            container?.registerFloatingAccessoryView(self)
        }

        func unregister() {
            registeredContainer?.unregisterFloatingAccessoryView(self)
            registeredContainer = nil
        }
    }
}

/// Measures a SwiftUI view's frame in the outermost (tab-level) dock container's
/// AppKit coordinate space, crossing nested `NSHostingView` boundaries cleanly.
struct QuickInputTabOverlayFrameProbe: NSViewRepresentable {
    var isActive: Bool
    var onFrameChange: (NSRect) -> Void

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.isActive = isActive
        view.onFrameChange = onFrameChange
        return view
    }

    func updateNSView(_ view: ProbeView, context: Context) {
        view.isActive = isActive
        view.onFrameChange = onFrameChange
        view.scheduleReport()
    }

    final class ProbeView: NSView {
        var isActive: Bool = false
        var onFrameChange: ((NSRect) -> Void)?
        private var lastReportedFrame: NSRect?
        private var isReportScheduled = false

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            scheduleReport()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            scheduleReport()
        }

        override func layout() {
            super.layout()
            scheduleReport()
        }

        func scheduleReport() {
            guard isActive else {
                lastReportedFrame = nil
                isReportScheduled = false
                return
            }
            guard !isReportScheduled else { return }
            isReportScheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.isReportScheduled = false
                self.reportFrameIfNeeded()
            }
        }

        func reportFrameIfNeeded() {
            guard isActive,
                  !isHiddenOrHasHiddenAncestor,
                  bounds.width > 0, bounds.height > 0,
                  enclosingDockContainer()?.isAnimatingTransition != true,
                  let container = outermostDockContainer() else {
                return
            }
            let rect = container.convert(bounds, from: self)
            if let last = lastReportedFrame,
               abs(last.origin.x - rect.origin.x) <= 0.5,
               abs(last.origin.y - rect.origin.y) <= 0.5,
               abs(last.width - rect.width) <= 0.5,
               abs(last.height - rect.height) <= 0.5 {
                return
            }
            lastReportedFrame = rect
            onFrameChange?(rect)
        }
    }
}

extension NSView {
    func enclosingDockContainer() -> AgentQuickInputDockContainer.Container? {
        var current = superview
        while let view = current {
            if let container = view as? AgentQuickInputDockContainer.Container {
                return container
            }
            current = view.superview
        }
        return nil
    }
}

private extension NSView {

    func outermostDockContainer() -> AgentQuickInputDockContainer.Container? {
        var outermost: AgentQuickInputDockContainer.Container?
        var current = superview
        while let view = current {
            if let container = view as? AgentQuickInputDockContainer.Container {
                outermost = container
            }
            current = view.superview
        }
        return outermost
    }

    func descendantScrollView() -> NSScrollView? {
        if let scrollView = self as? NSScrollView {
            return scrollView
        }
        for subview in subviews {
            if let found = subview.descendantScrollView() {
                return found
            }
        }
        return nil
    }
}
