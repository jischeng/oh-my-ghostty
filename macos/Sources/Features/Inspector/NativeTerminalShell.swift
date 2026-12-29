import AppKit
import Combine
import SwiftUI

/// Native specification for hosting `VerticalTabSidebarContainer` directly
/// inside `TerminalShellNativeView` without a SwiftUI `NSViewRepresentable`
/// wrapper, so collapsing hides the sidebar instead of tearing it down.
struct NativeLeadingSidebarSpec {
    let configuration: NativeTabSidebarConfiguration
    let divider: AnyView
}

enum TerminalChromeMotion {
    static let selectionDuration: TimeInterval = 0.12
    static let layoutDuration: TimeInterval = 0.21
    static let composerDuration: TimeInterval = 0.15
    static let timingFunction = CAMediaTimingFunction(controlPoints: 1.0 / 3.0, 1, 2.0 / 3.0, 1)

    @MainActor
    static func reveal(_ view: NSView, forward: Bool, key: String) {
        guard let layer = view.layer, view.window?.isVisible == true, !view.isHiddenOrHasHiddenAncestor,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let slide = CABasicAnimation(keyPath: "transform.translation.x")
        slide.fromValue = forward ? 6 : -6
        slide.toValue = 0
        slide.isAdditive = true
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.72
        fade.toValue = 1
        let transition = CAAnimationGroup()
        slide.duration = selectionDuration
        fade.duration = selectionDuration
        transition.animations = [slide, fade]
        transition.duration = selectionDuration
        transition.timingFunction = timingFunction
        layer.add(transition, forKey: key)
    }

    static func cubicEaseOut(_ progress: CGFloat) -> CGFloat {
        let remaining = 1 - min(max(progress, 0), 1)
        return 1 - remaining * remaining * remaining
    }

    static func panelEaseOut(_ progress: CGFloat) -> CGFloat {
        let fraction = min(max(progress, 0), 1)
        let remaining = 1 - fraction
        return 1 - remaining * remaining * remaining * (1 + fraction)
    }

    static func duration(_ fullDuration: TimeInterval, travelFraction: CGFloat) -> TimeInterval {
        max(0.001, fullDuration * sqrt(min(1, max(0, travelFraction))))
    }
}

@MainActor
final class ShellLayoutTransitionAnimator {
    nonisolated static let defaultDuration = TerminalChromeMotion.layoutDuration

    private let easing: (CGFloat) -> CGFloat
    private var startTime: CFTimeInterval = 0
    private var latestStartTime: CFTimeInterval = 0
    private var lastTickTime: CFTimeInterval = 0
    private var awaitingFirstTick = false
    private var duration: TimeInterval = defaultDuration
    private weak var clockSource: NSView?
    private var displayLinkObj: AnyObject?
    private var fallbackTimer: Timer?
    private var onTick: ((CGFloat) -> Void)?
    private var onComplete: (() -> Void)?
    private(set) var isRunning = false

    init(easing: @escaping (CGFloat) -> CGFloat = TerminalChromeMotion.cubicEaseOut) {
        self.easing = easing
    }

    var remainingDuration: TimeInterval {
        guard isRunning else { return 0 }
        return max(0, duration - (CACurrentMediaTime() - startTime))
    }

    @discardableResult
    func start(
        in view: NSView,
        duration: TimeInterval = defaultDuration,
        travelFraction: CGFloat = 1,
        onTick: @escaping (CGFloat) -> Void,
        onComplete: @escaping () -> Void
    ) -> CGFloat {
        let retargeting = isRunning && clockSource === view
        let prime = !retargeting && view.window?.isVisible == true
        let fraction = retargeting ? travelFraction : 1
        if !retargeting { stop() }
        self.duration = TerminalChromeMotion.duration(duration, travelFraction: fraction)
        let rate = max(60, view.window?.screen?.maximumFramesPerSecond ?? 60)
        let lead = prime ? min(self.duration * 0.05, 0.5 / Double(rate)) : 0
        startTime = CACurrentMediaTime()
        lastTickTime = startTime + lead
        awaitingFirstTick = true
        latestStartTime = startTime + min(self.duration, 0.16)
        self.onTick = onTick
        self.onComplete = onComplete
        self.isRunning = true
        if retargeting { return 0 }

        clockSource = view
        if #available(macOS 14.0, *) {
            let link = view.displayLink(target: self, selector: #selector(handleDisplayLink(_:)))
            if rate > 60 {
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: Float(rate), preferred: Float(rate))
            }
            link.add(to: .main, forMode: .common)
            displayLinkObj = link
        } else {
            let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.stepForDisplay(at: CACurrentMediaTime(), interval: 1.0 / 120) }
            }
            RunLoop.main.add(timer, forMode: .common)
            fallbackTimer = timer
        }
        return easing(CGFloat(lead / self.duration))
    }

    func stop() {
        isRunning = false
        clockSource = nil
        if #available(macOS 14.0, *), let link = displayLinkObj as? CADisplayLink {
            link.invalidate()
        }
        displayLinkObj = nil
        fallbackTimer?.invalidate()
        fallbackTimer = nil
        onTick = nil
        onComplete = nil
    }

    @available(macOS 14.0, *)
    @objc private func handleDisplayLink(_ link: CADisplayLink) {
        guard link === displayLinkObj else { return }
        stepForDisplay(at: max(link.targetTimestamp, CACurrentMediaTime()),
                       interval: link.targetTimestamp - link.timestamp)
    }

    func stepForDisplay(at now: CFTimeInterval, interval: CFTimeInterval) {
        guard isRunning, now > lastTickTime else { return }
        let elapsed = now - lastTickTime
        if elapsed < duration {
            let frame = min(1.0 / 60, max(1.0 / 240, interval))
            let limit = awaitingFirstTick ? max(0, frame - (lastTickTime - startTime)) : max(1.0 / 60, frame * 1.25)
            startTime = min(latestStartTime, startTime + max(0, elapsed - limit))
        }
        step(now: now)
    }

    func step(now: CFTimeInterval = CACurrentMediaTime()) {
        guard isRunning, now > lastTickTime else { return }
        awaitingFirstTick = false
        lastTickTime = now
        let elapsed = now - startTime
        let rawProgress = CGFloat(min(1, elapsed / duration))
        let eased = easing(rawProgress)
        let tick = onTick
        let complete = onComplete
        if rawProgress >= 1 {
            stop()
            complete?()
        } else {
            tick?(eased)
        }
    }

    deinit {
        if #available(macOS 14.0, *), let link = displayLinkObj as? CADisplayLink {
            link.invalidate()
        }
        fallbackTimer?.invalidate()
    }
}

/// Only this native container assigns the three shell frames. Hosted leaves
/// cannot feed their fitting sizes back into the terminal's available geometry.
struct NativeTerminalShell: NSViewControllerRepresentable {
    let layoutState: VerticalTabWindowLayoutState
    let inspectorAvailable: Bool
    let chromeBackground: Color
    var fillsCenterUntilSurfaceReady = false
    var trackedSurfaces: [Ghostty.SurfaceView] = []
    var isEditorCoveringSurface: ((UUID) -> Bool)?
    var leadingSidebar: NativeLeadingSidebarSpec?
    let center: AnyView
    let trailing: AnyView

    func makeNSViewController(context: Context) -> TerminalShellController {
        TerminalShellController()
    }

    func updateNSViewController(_ controller: TerminalShellController, context: Context) {
        if let config = leadingSidebar?.configuration, config.layoutState !== config.controller.tabLayoutState {
            return
        }
        let chrome = TerminalShellChrome(leading: leadingSidebar, inspectorAvailable: inspectorAvailable)
        controller.bindLayout(layoutState, chrome: chrome)
        controller.update(
            leading: AnyView(EmptyView()),
            center: center,
            trailing: trailing,
            layout: chrome.geometry(for: layoutState, selected: controller.isSelected, retaining: controller.container),
            background: NSColor(chromeBackground),
            fillsCenterUntilSurfaceReady: fillsCenterUntilSurfaceReady,
            trackedSurfaces: trackedSurfaces,
            isEditorCoveringSurface: isEditorCoveringSurface,
            leadingSidebar: leadingSidebar
        )
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsViewController: TerminalShellController,
                      context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
    }
}

struct TerminalShellChrome {
    let leading: NativeLeadingSidebarSpec?
    let inspectorAvailable: Bool

    @MainActor
    func geometry(
        for state: VerticalTabWindowLayoutState,
        selected: Bool,
        retaining shell: TerminalShellNativeView? = nil
    ) -> TerminalShellGeometry {
        let sidebar = selected ? state.sidebarWidth : state.committedSidebarWidth
        let panels = selected ? nil : shell?.retainedPanels(for: state)
        return .init(
            leadingWidth: sidebar + TerminalShellStyle.dividerWidth,
            trailingWidth: selected ? state.effectiveInspectorWidth : state.committedInspectorWidth,
            leadingVisible: leading != nil && (panels?.leading ?? state.isSidebarVisible),
            trailingVisible: inspectorAvailable && (panels?.trailing ?? state.isInspectorVisible),
            layoutStateID: ObjectIdentifier(state),
            leadingToggleGeneration: state.sidebarToggleGeneration,
            trailingToggleGeneration: state.inspectorToggleGeneration
        )
    }
}

struct TerminalShellGeometry {
    let leadingWidth: CGFloat
    let trailingWidth: CGFloat
    let leadingVisible: Bool
    let trailingVisible: Bool
    var layoutStateID: ObjectIdentifier?
    var leadingToggleGeneration: UInt64 = 0
    var trailingToggleGeneration: UInt64 = 0
}

@MainActor
final class TerminalShellWidthQueue {
    private var pending: [ObjectIdentifier: Weak<TerminalShellController>] = [:]
    private var scheduled = false

    func enqueue(_ controller: TerminalShellController) {
        pending[ObjectIdentifier(controller)] = Weak(controller)
        schedule()
    }

    private func schedule() {
        guard !scheduled, !pending.isEmpty else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(8)) { [weak self] in
            guard let self else { return }
            self.scheduled = false
            self.pending.popFirst()?.value.value?.applyCommittedWidths(from: self)
            self.schedule()
        }
    }
}

final class TerminalShellController: NSViewController {
    let container = TerminalShellNativeView()
    private weak var observedLayoutState: VerticalTabWindowLayoutState?
    private var liveInspectorWidthCancellable: AnyCancellable?
    private var layoutChanges: AnyCancellable?
    private var committedWidthChanges: AnyCancellable?
    private var chrome: TerminalShellChrome?
    private var layoutScheduled = false
    private var pendingLayout = false

    override func loadView() { view = container }

    var isSelected: Bool { container.isSelectedInTabGroup }

    func bindLayout(_ state: VerticalTabWindowLayoutState, chrome: TerminalShellChrome) {
        self.chrome = chrome
        guard observedLayoutState !== state else { return }
        bindLiveInspectorWidth(layoutState: state)
        pendingLayout = false
        layoutChanges = Publishers.CombineLatest4(
            state.$isSidebarVisible, state.$isInspectorVisible, state.$sidebarWidth, state.$inspectorWidth
        ).dropFirst().sink { [weak self] _ in
            self?.scheduleLayout()
        }
        committedWidthChanges = state.$committedSidebarWidth.combineLatest(state.$committedInspectorWidth)
            .dropFirst()
            .sink { [weak self, weak state] sidebar, inspector in
                guard let self, let state,
                      self.container.needsCommittedWidths(sidebar: sidebar, inspector: inspector) else { return }
                state.backgroundWidthQueue.enqueue(self)
            }
        container.didBecomeSelected = { [weak self] in
            guard let self, self.pendingLayout, self.isSelected else { return }
            self.applyLayout(animated: false)
        }
    }

    private func scheduleLayout() {
        pendingLayout = true
        guard !layoutScheduled, isSelected else { return }
        layoutScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.layoutScheduled = false
            guard self.pendingLayout, self.isSelected else { return }
            self.applyLayout(animated: true)
        }
    }

    fileprivate func applyCommittedWidths(from queue: TerminalShellWidthQueue) {
        guard let state = observedLayoutState, state.backgroundWidthQueue === queue,
              let controller = container.window?.windowController as? TerminalController,
              controller.isAvailableForWorkspace, !controller.workspacePresentationIsParked,
              !controller.workspaceCoordinator.isTerminating,
              controller.tabLayoutState === state, !controller.isSelectedForTabLayout else { return }
        container.applyCommittedWidths(state)
    }

    private func applyLayout(animated: Bool) {
        guard let state = observedLayoutState, let chrome else { return }
        if let configuration = chrome.leading?.configuration,
           configuration.controller.tabLayoutState !== state { return }
        pendingLayout = false
        container.updateGeometry(
            chrome.geometry(for: state, selected: true),
            leadingSidebar: chrome.leading, animate: animated
        )
    }

    @MainActor
    func bindLiveInspectorWidth(layoutState: VerticalTabWindowLayoutState?) {
        guard observedLayoutState !== layoutState else { return }
        observedLayoutState = layoutState
        liveInspectorWidthCancellable = layoutState?.inspectorWidthChanges.sink { [weak self] width in
            guard let self, let window = self.container.window else { return }
            if let controller = window.windowController as? TerminalController {
                guard controller.selectedTabID == ObjectIdentifier(controller),
                      !controller.workspacePresentationIsParked else { return }
            }
            self.container.setTrailingWidth(width)
        }
    }

    func update(leading: AnyView, center: AnyView, trailing: AnyView,
                layout: TerminalShellGeometry, background: NSColor = .clear,
                fillsCenterUntilSurfaceReady: Bool = false,
                trackedSurfaces: [Ghostty.SurfaceView] = [],
                isEditorCoveringSurface: ((UUID) -> Bool)? = nil,
                leadingSidebar: NativeLeadingSidebarSpec? = nil) {
        _ = view
        container.update(leading: leading, center: center, trailing: trailing,
                         layout: layout, background: background,
                         fillsCenterUntilSurfaceReady: fillsCenterUntilSurfaceReady,
                         trackedSurfaces: trackedSurfaces,
                         isEditorCoveringSurface: isEditorCoveringSurface,
                         leadingSidebar: leadingSidebar)
    }
}

final class TerminalShellNativeView: NSView {
    private final class SurfaceObservation {
        weak var surface: Ghostty.SurfaceView?
        var layerObservation: NSKeyValueObservation?
        weak var observedLayer: CALayer?
        var contentsObservation: NSKeyValueObservation?

        init(surface: Ghostty.SurfaceView) {
            self.surface = surface
        }

        func invalidate() {
            layerObservation?.invalidate()
            layerObservation = nil
            contentsObservation?.invalidate()
            contentsObservation = nil
            observedLayer = nil
        }
    }

    let chromeBackdrop = CAShapeLayer()
    private(set) var leadingHost: NSHostingView<AnyView>?
    private(set) var leadingSidebarContainer: VerticalTabSidebarContainer?
    private(set) var leadingDividerHost: NSHostingView<AnyView>?
    private(set) var trailingHost: NSHostingView<AnyView>?
    private var trailingContent = AnyView(EmptyView())
    let centerHost = NSHostingView(rootView: AnyView(EmptyView()))
    private let centerViewport = NSView()
    private var transitionContentWidth: CGFloat = 0
    private(set) var rootViewUpdateCount = 0
    private var usesNativeLeadingSidebar = false
    private var leadingWidth: CGFloat = 0
    private var trailingWidth: CGFloat = 0
    private var leadingVisible = false
    private var trailingVisible = false
    private var presentedLeadingWidth: CGFloat = 0
    private var presentedTrailingWidth: CGFloat = 0
    private var leadingAnimStart: CGFloat = 0
    private var leadingAnimTarget: CGFloat = 0
    private var trailingAnimStart: CGFloat = 0
    private var trailingAnimTarget: CGFloat = 0
    private var hasAppliedInitialLayout = false
    private var lastObservedLayoutStateID: ObjectIdentifier?
    private var lastObservedLeadingToggleGeneration: UInt64 = 0
    private var lastObservedTrailingToggleGeneration: UInt64 = 0
    private var wasSelectedInTabGroup = false
    var didBecomeSelected: (() -> Void)?
    private let transitionAnimator = ShellLayoutTransitionAnimator(easing: TerminalChromeMotion.panelEaseOut)
    private weak var activeResizeTransactionWindow: NSWindow?
    private var resizeTransactionStartLeadingWidth: CGFloat?
    private var resizeTransactionStartTrailingWidth: CGFloat?
    private var resizeTransactionStartBoundsWidth: CGFloat?
    var animationsEnabledOverride: Bool?
    var isAnimatingTransition: Bool { transitionAnimator.isRunning }

    fileprivate func retainedPanels(for state: VerticalTabWindowLayoutState) -> (leading: Bool, trailing: Bool)? {
        guard window != nil, hasAppliedInitialLayout, lastObservedLayoutStateID == ObjectIdentifier(state) else { return nil }
        return (leadingVisible, trailingVisible)
    }

    fileprivate func needsCommittedWidths(sidebar: CGFloat, inspector: CGFloat) -> Bool {
        (leadingVisible && leadingWidth != sidebar + TerminalShellStyle.dividerWidth) ||
            (trailingVisible && trailingWidth != inspector)
    }

    fileprivate func applyCommittedWidths(_ state: VerticalTabWindowLayoutState) {
        guard retainedPanels(for: state) != nil,
              needsCommittedWidths(sidebar: state.committedSidebarWidth, inspector: state.committedInspectorWidth) else { return }
        leadingWidth = state.committedSidebarWidth + TerminalShellStyle.dividerWidth
        trailingWidth = state.committedInspectorWidth
        needsLayout = true
    }

    private var fillsCenterUntilSurfaceReady = false
    private var isEditorCoveringSurface: ((UUID) -> Bool)?
    private var surfaceObservations: [ObjectIdentifier: SurfaceObservation] = [:]
    private weak var lastContentResponder: NSView?
    private var windowObservation: AnyCancellable?
    private var editorCoverageObservation: NSObjectProtocol?
    private var activeTransitionFreezeTokens: [(surface: Ghostty.SurfaceView, token: UUID)] = []

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true
        chromeBackdrop.name = "omg.terminal.chrome.background"
        chromeBackdrop.zPosition = -1
        chromeBackdrop.fillColor = NSColor.clear.cgColor
        layer?.insertSublayer(chromeBackdrop, at: 0)
        centerHost.sizingOptions = []
        centerViewport.wantsLayer = true
        centerViewport.clipsToBounds = true
        centerViewport.autoresizesSubviews = false
        addSubview(centerViewport)
        centerViewport.addSubview(centerHost)
    }

    convenience init() { self.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        chromeBackdrop.contentsScale = window?.backingScaleFactor ?? 1
        windowObservation = nil
        lastContentResponder = nil
        guard let window else {
            wasSelectedInTabGroup = false
            cancelTransitionIfNeeded()
            return
        }
        wasSelectedInTabGroup = isSelectedInTabGroup
        if wasSelectedInTabGroup { didBecomeSelected?() }
        let notifications = NotificationCenter.default
        windowObservation = notifications.publisher(for: NSWindow.didUpdateNotification, object: window)
            .merge(with: notifications.publisher(for: NSWindow.didBecomeKeyNotification, object: window))
            .sink { [weak self] notification in
                guard let self else { return }
                let selected = self.isSelectedInTabGroup
                if selected && (!self.wasSelectedInTabGroup || notification.name == NSWindow.didBecomeKeyNotification) {
                    self.didBecomeSelected?()
                } else if !selected {
                    self.cancelTransitionIfNeeded()
                }
                self.wasSelectedInTabGroup = selected
                self.rememberContentResponder()
            }
    }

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
        if let editorCoverageObservation { NotificationCenter.default.removeObserver(editorCoverageObservation) }
        surfaceObservations.values.forEach { $0.invalidate() }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        chromeBackdrop.contentsScale = window?.backingScaleFactor ?? 1
    }

    fileprivate var isSelectedInTabGroup: Bool {
        guard let window else { return false }
        if let controller = window.windowController as? TerminalController {
            return controller.isSelectedForTabLayout
        }
        return window.isSelectedInTabGroup
    }

    private var shouldAnimateTransitions: Bool {
        if let override = animationsEnabledOverride { return override }
        guard !OMGApplicationEnvironment.isRunningTests else { return false }
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return false }
        guard let window, bounds.width > 0, bounds.height > 0 else { return false }
        // Only animate sidebar toggles on a window that was already the active
        // selected tab before this update. Background tabs and tabs just
        // becoming selected must snap synchronously to the shared layout state
        // so switching tabs never plays a catch-up slide/retract animation.
        return window.isVisible && wasSelectedInTabGroup && isSelectedInTabGroup
    }

    private func rememberContentResponder() {
        if let responder = window?.firstResponder as? NSView,
           responder.isDescendant(of: centerHost), !responder.isHiddenOrHasHiddenAncestor {
            lastContentResponder = responder
        }
    }

    private func restoreContentResponderIfInside(_ view: NSView?) {
        guard let view, let responder = window?.firstResponder as? NSView,
              responder.isDescendant(of: view) else { return }
        if let previous = lastContentResponder, previous.window === window,
           previous.isDescendant(of: centerHost), !previous.isHiddenOrHasHiddenAncestor {
            window?.makeFirstResponder(previous)
        } else {
            window?.makeFirstResponder(nil)
        }
    }

    func update(leading: AnyView, center: AnyView, trailing: AnyView,
                layout: TerminalShellGeometry, background: NSColor = .clear,
                fillsCenterUntilSurfaceReady: Bool = false,
                trackedSurfaces: [Ghostty.SurfaceView] = [],
                isEditorCoveringSurface: ((UUID) -> Bool)? = nil,
                leadingSidebar: NativeLeadingSidebarSpec? = nil) {
        self.fillsCenterUntilSurfaceReady = fillsCenterUntilSurfaceReady
        self.isEditorCoveringSurface = isEditorCoveringSurface
        syncTrackedSurfaces(fillsCenterUntilSurfaceReady ? trackedSurfaces : [])
        syncEditorCoverageObservation(enabled: fillsCenterUntilSurfaceReady)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        chromeBackdrop.fillColor = background.cgColor
        CATransaction.commit()
        rememberContentResponder()
        rootViewUpdateCount += 1
        centerHost.rootView = center
        trailingContent = trailing
        updateGeometry(layout, leadingSidebar: leadingSidebar, leading: leading, refreshContent: true)
    }

    func updateGeometry(
        _ layout: TerminalShellGeometry,
        leadingSidebar: NativeLeadingSidebarSpec?,
        leading: AnyView = AnyView(EmptyView()),
        refreshContent: Bool = false,
        animate: Bool = true
    ) {
        let previousLeadingVisible = leadingVisible
        let previousTrailingVisible = trailingVisible
        leadingWidth = layout.leadingWidth
        trailingWidth = layout.trailingWidth
        leadingVisible = layout.leadingVisible
        trailingVisible = layout.trailingVisible

        let sameLayoutState = hasAppliedInitialLayout && (layout.layoutStateID == lastObservedLayoutStateID)
        let leadingToggled = hasAppliedInitialLayout && (previousLeadingVisible != layout.leadingVisible)
        let trailingToggled = hasAppliedInitialLayout && (previousTrailingVisible != layout.trailingVisible)
        let leadingHasExplicitToggle = sameLayoutState
            && layout.leadingToggleGeneration > 0
            && layout.leadingToggleGeneration != lastObservedLeadingToggleGeneration
        let trailingHasExplicitToggle = sameLayoutState
            && layout.trailingToggleGeneration > 0
            && layout.trailingToggleGeneration != lastObservedTrailingToggleGeneration
        let width = max(0, bounds.width)
        let updateLeading = refreshContent || (leadingVisible && leadingSidebarContainer == nil)
        if updateLeading { usesNativeLeadingSidebar = leadingSidebar != nil }
        let targetLeft = resolvedTargetLeadingWidth(totalWidth: width)
        let targetRight = resolvedTargetTrailingWidth(totalWidth: width, leading: targetLeft)
        let canAnimate = animate && shouldAnimateTransitions
        let animateLeading = leadingToggled && leadingHasExplicitToggle && canAnimate
        let animateTrailing = trailingToggled && trailingHasExplicitToggle && canAnimate
        let willAnimateTransition = animateLeading || animateTrailing

        if hasAppliedInitialLayout && !sameLayoutState {
            cancelTransitionIfNeeded()
        }

        if willAnimateTransition {
            if !animateLeading && (leadingToggled || !transitionAnimator.isRunning) {
                presentedLeadingWidth = targetLeft
            }
            if !animateTrailing && (trailingToggled || !transitionAnimator.isRunning) {
                presentedTrailingWidth = targetRight
            }
        } else if transitionAnimator.isRunning {
            if leadingToggled {
                presentedLeadingWidth = targetLeft
                leadingAnimStart = targetLeft
                leadingAnimTarget = targetLeft
            } else {
                leadingAnimTarget = targetLeft
            }
            if trailingToggled {
                presentedTrailingWidth = targetRight
                trailingAnimStart = targetRight
                trailingAnimTarget = targetRight
            } else {
                trailingAnimTarget = targetRight
            }
            if abs(presentedLeadingWidth - leadingAnimTarget) <= 0.5
                && abs(presentedTrailingWidth - trailingAnimTarget) <= 0.5 {
                cancelTransitionIfNeeded()
            }
        } else {
            presentedLeadingWidth = targetLeft
            presentedTrailingWidth = targetRight
        }

        let leadingFrameWidth = (willAnimateTransition || transitionAnimator.isRunning)
            ? min(max(0, presentedLeadingWidth), width)
            : targetLeft

        if updateLeading {
            updateLeadingViews(
                nativeSpec: leadingSidebar,
                fallbackContent: leading,
                visible: leadingVisible,
                presentedLeadingWidth: leadingFrameWidth
            )
        } else if !leadingVisible {
            restoreContentResponderIfInside(leadingSidebarContainer)
            restoreContentResponderIfInside(leadingDividerHost)
        }
        syncTrailingHost(refreshContent: refreshContent)

        if willAnimateTransition {
            startTransition(targetLeft: targetLeft, targetRight: targetRight)
        } else if !transitionAnimator.isRunning {
            syncSidebarHiddenStates()
        }

        hasAppliedInitialLayout = true
        lastObservedLayoutStateID = layout.layoutStateID
        lastObservedLeadingToggleGeneration = layout.leadingToggleGeneration
        lastObservedTrailingToggleGeneration = layout.trailingToggleGeneration
        wasSelectedInTabGroup = isSelectedInTabGroup
        needsLayout = true
    }

    /// Synchronously ensures the native leading sidebar container is created,
    /// sized to the resolved sidebar rect, and registered with the shared
    /// `VerticalTabSidebarHost` before a native tab switch exposes this window.
    func prepareLeadingSidebarForPresentation(
        leadingWidth: CGFloat,
        leadingVisible: Bool,
        trailingWidth: CGFloat? = nil,
        trailingVisible: Bool? = nil,
        layoutStateID: ObjectIdentifier? = nil,
        leadingToggleGeneration: UInt64? = nil,
        trailingToggleGeneration: UInt64? = nil,
        background: NSColor,
        spec: NativeLeadingSidebarSpec
    ) {
        cancelTransitionIfNeeded()
        self.leadingWidth = leadingWidth
        self.leadingVisible = leadingVisible
        usesNativeLeadingSidebar = true
        if let trailingWidth { self.trailingWidth = trailingWidth }
        if let trailingVisible { self.trailingVisible = trailingVisible }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        chromeBackdrop.fillColor = background.cgColor
        CATransaction.commit()

        let width = max(0, bounds.width)
        let targetLeft = width > 0
            ? resolvedTargetLeadingWidth(totalWidth: width)
            : (leadingVisible ? max(0, leadingWidth) : 0)
        let targetRight = width > 0
            ? resolvedTargetTrailingWidth(totalWidth: width, leading: targetLeft)
            : (self.trailingVisible ? max(0, self.trailingWidth) : 0)
        presentedLeadingWidth = targetLeft
        presentedTrailingWidth = targetRight
        updateLeadingViews(
            nativeSpec: spec,
            fallbackContent: AnyView(EmptyView()),
            visible: leadingVisible,
            presentedLeadingWidth: targetLeft,
            refreshDivider: lastObservedLayoutStateID != ObjectIdentifier(spec.configuration.layoutState)
        )
        syncTrailingHost()
        syncSidebarHiddenStates()
        let resolvedLayoutState = spec.configuration.layoutState
        hasAppliedInitialLayout = true
        lastObservedLayoutStateID = layoutStateID ?? ObjectIdentifier(resolvedLayoutState)
        lastObservedLeadingToggleGeneration = leadingToggleGeneration ?? resolvedLayoutState.sidebarToggleGeneration
        lastObservedTrailingToggleGeneration = trailingToggleGeneration ?? resolvedLayoutState.inspectorToggleGeneration
        wasSelectedInTabGroup = isSelectedInTabGroup
        if width > 0 {
            applyLayoutSynchronously()
        } else {
            needsLayout = true
        }
    }

    /// Updates the Inspector width directly in AppKit during a live resize drag
    /// without reassigning `NSHostingView.rootView` on any of the three panes.
    func setTrailingWidth(_ width: CGFloat) {
        guard trailingWidth != width else { return }
        trailingWidth = width
        if transitionAnimator.isRunning {
            let totalWidth = max(0, bounds.width)
            trailingAnimTarget = resolvedTargetTrailingWidth(totalWidth: totalWidth, leading: leadingAnimTarget)
        }
        needsLayout = true
    }

    /// Recomputes `chromeBackdrop.path` immediately after a mounted surface
    /// changes visibility or receives its first IOSurface frame.
    func refreshCenterBackdrop() {
        guard fillsCenterUntilSurfaceReady else { return }
        updateChromeBackdropPath()
    }

    /// Advances an active transition deterministically (used in unit tests).
    func stepTransitionForTesting(now: CFTimeInterval) {
        transitionAnimator.step(now: now)
    }

    private func startTransition(targetLeft: CGFloat, targetRight: CGFloat) {
        transitionContentWidth = max(centerHost.frame.width, bounds.width - targetLeft - targetRight)
        leadingAnimStart = presentedLeadingWidth
        leadingAnimTarget = targetLeft
        trailingAnimStart = presentedTrailingWidth
        trailingAnimTarget = targetRight

        // Keep any visible or animating sidebar unhidden during the slide.
        if leadingVisible || presentedLeadingWidth > 0 {
            if usesNativeLeadingSidebar {
                leadingSidebarContainer?.isHidden = false
                leadingDividerHost?.isHidden = false
            } else {
                leadingHost?.isHidden = false
            }
        }
        if trailingVisible || presentedTrailingWidth > 0 {
            trailingHost?.isHidden = false
        }

        if activeResizeTransactionWindow == nil, let window {
            activeResizeTransactionWindow = window
            resizeTransactionStartLeadingWidth = presentedLeadingWidth
            resizeTransactionStartTrailingWidth = presentedTrailingWidth
            resizeTransactionStartBoundsWidth = max(0, bounds.width)
            TerminalSurfaceResizeInteraction.begin(in: window)
        }
        if let window {
            if activeTransitionFreezeTokens.isEmpty {
                activeTransitionFreezeTokens = TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreezeTokens(
                    in: window,
                    timeout: 0.50,
                    releaseOnPostResizeSettle: false
                )
            } else {
                activeTransitionFreezeTokens = TerminalSurfaceResizeInteraction.renewPostResizeRenderFreezeTokens(
                    activeTransitionFreezeTokens,
                    in: window,
                    timeout: 0.50,
                    releaseOnPostResizeSettle: false
                )
            }
        }

        let leftFraction = abs(leadingAnimStart - targetLeft) / max(1, leadingWidth)
        let rightFraction = abs(trailingAnimStart - targetRight) / max(1, trailingWidth)
        let scale = window?.backingScaleFactor ?? 1
        let initial = transitionAnimator.start(
            in: self,
            duration: ShellLayoutTransitionAnimator.defaultDuration,
            travelFraction: max(leftFraction, rightFraction),
            onTick: { [weak self] eased in
                guard let self, self.updatePresentedWidths(progress: eased, scale: scale) else { return }
                self.applyLayoutSynchronously()
            },
            onComplete: { [weak self] in
                guard let self else { return }
                let width = max(0, self.bounds.width)
                self.presentedLeadingWidth = self.resolvedTargetLeadingWidth(totalWidth: width)
                self.presentedTrailingWidth = self.resolvedTargetTrailingWidth(
                    totalWidth: width,
                    leading: self.presentedLeadingWidth
                )
                self.syncSidebarHiddenStates()
                self.applyLayoutSynchronously()
                self.endResizeTransactionIfNeeded()
            }
        )
        if initial > 0 { _ = updatePresentedWidths(progress: initial, scale: scale) }
    }

    private func updatePresentedWidths(progress: CGFloat, scale: CGFloat) -> Bool {
        let left = leadingAnimStart + (leadingAnimTarget - leadingAnimStart) * progress
        let right = trailingAnimStart + (trailingAnimTarget - trailingAnimStart) * progress
        let alignedLeft = (left * scale).rounded() / scale
        let alignedRight = (right * scale).rounded() / scale
        guard alignedLeft != presentedLeadingWidth || alignedRight != presentedTrailingWidth else { return false }
        presentedLeadingWidth = alignedLeft
        presentedTrailingWidth = alignedRight
        return true
    }

    private func cancelTransitionIfNeeded() {
        guard transitionAnimator.isRunning || activeResizeTransactionWindow != nil || !activeTransitionFreezeTokens.isEmpty else { return }
        transitionAnimator.stop()
        let width = max(0, bounds.width)
        presentedLeadingWidth = resolvedTargetLeadingWidth(totalWidth: width)
        presentedTrailingWidth = resolvedTargetTrailingWidth(totalWidth: width, leading: presentedLeadingWidth)
        syncSidebarHiddenStates()
        endResizeTransactionIfNeeded()
    }

    private func releaseTransitionFreezeTokens() {
        guard !activeTransitionFreezeTokens.isEmpty else { return }
        let tokens = activeTransitionFreezeTokens
        activeTransitionFreezeTokens.removeAll()
        TerminalSurfaceResizeInteraction.releasePostResizeRenderFreezeTokens(tokens)
    }

    private func endResizeTransactionIfNeeded() {
        let startLeading = resizeTransactionStartLeadingWidth
        let startTrailing = resizeTransactionStartTrailingWidth
        let startBoundsWidth = resizeTransactionStartBoundsWidth
        resizeTransactionStartLeadingWidth = nil
        resizeTransactionStartTrailingWidth = nil
        resizeTransactionStartBoundsWidth = nil

        guard let window = activeResizeTransactionWindow else {
            releaseTransitionFreezeTokens()
            return
        }
        activeResizeTransactionWindow = nil
        let returnedToStartingWidths: Bool
        if let startLeading, let startTrailing, let startBoundsWidth {
            let currentBoundsWidth = max(0, bounds.width)
            returnedToStartingWidths = abs(presentedLeadingWidth - startLeading) <= 0.5
                && abs(presentedTrailingWidth - startTrailing) <= 0.5
                && abs(currentBoundsWidth - startBoundsWidth) <= 0.5
        } else {
            returnedToStartingWidths = false
        }
        if !returnedToStartingWidths {
            TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreeze(in: window)
        }
        releaseTransitionFreezeTokens()
        TerminalSurfaceResizeInteraction.end(in: window)
    }

    private func syncSidebarHiddenStates() {
        let hideLeading = !leadingVisible && presentedLeadingWidth <= 0.5
        let hideTrailing = !trailingVisible && presentedTrailingWidth <= 0.5
        if usesNativeLeadingSidebar {
            leadingSidebarContainer?.isHidden = hideLeading
            leadingDividerHost?.isHidden = hideLeading
        } else {
            leadingHost?.isHidden = hideLeading
        }
        trailingHost?.isHidden = hideTrailing
    }

    private func updateLeadingViews(
        nativeSpec: NativeLeadingSidebarSpec?,
        fallbackContent: AnyView,
        visible: Bool,
        presentedLeadingWidth: CGFloat,
        refreshDivider: Bool = true
    ) {
        if let spec = nativeSpec {
            if let fallback = leadingHost {
                fallback.rootView = AnyView(EmptyView())
                fallback.removeFromSuperview()
                leadingHost = nil
            }
            let frames = resolvedNativeLeadingFrames(left: presentedLeadingWidth)
            if leadingSidebarContainer == nil, visible {
                let container = VerticalTabSidebarContainer(frame: frames.sidebar)
                addSubview(container)
                leadingSidebarContainer = container

                let divider = NSHostingView(rootView: spec.divider)
                divider.sizingOptions = []
                divider.frame = frames.divider
                addSubview(divider)
                leadingDividerHost = divider
            } else if refreshDivider {
                leadingDividerHost?.rootView = spec.divider
            }
            if let container = leadingSidebarContainer {
                if visible {
                    setFrame(frames.sidebar, on: container)
                    setFrame(frames.divider, on: leadingDividerHost)
                    container.isHidden = false
                    leadingDividerHost?.isHidden = false
                }
                container.configure(
                    controller: spec.configuration.controller,
                    owner: spec.configuration.layoutState.sidebarHost,
                    content: spec.configuration
                )
            }
            if !visible {
                restoreContentResponderIfInside(leadingSidebarContainer)
                restoreContentResponderIfInside(leadingDividerHost)
            }
        } else {
            if let container = leadingSidebarContainer {
                container.owner?.unregister(container)
                container.removeFromSuperview()
                leadingSidebarContainer = nil
            }
            if let divider = leadingDividerHost {
                divider.removeFromSuperview()
                leadingDividerHost = nil
            }
            updateHost(&leadingHost, content: fallbackContent, visible: visible, hideImmediately: false)
        }
    }

    private func syncEditorCoverageObservation(enabled: Bool) {
        if enabled {
            guard editorCoverageObservation == nil else { return }
            editorCoverageObservation = NotificationCenter.default.addObserver(
                forName: EditorWorkspaceStore.surfaceCoverageDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.updateChromeBackdropPath() }
            }
        } else if let editorCoverageObservation {
            NotificationCenter.default.removeObserver(editorCoverageObservation)
            self.editorCoverageObservation = nil
        }
    }

    private func syncTrackedSurfaces(_ surfaces: [Ghostty.SurfaceView]) {
        let activeIDs = Set(surfaces.map(ObjectIdentifier.init))
        for (id, entry) in surfaceObservations where !activeIDs.contains(id) {
            entry.invalidate()
            surfaceObservations.removeValue(forKey: id)
        }
        for surface in surfaces {
            let id = ObjectIdentifier(surface)
            if let existing = surfaceObservations[id] {
                if existing.observedLayer !== surface.layer {
                    bindContentsObservation(for: surface, entry: existing)
                }
                continue
            }
            let entry = SurfaceObservation(surface: surface)
            entry.layerObservation = surface.observe(\.layer, options: [.new]) { [weak self, weak surface] _, _ in
                let refresh = { [weak self, weak surface] in
                    guard let self, let surface else { return }
                    let key = ObjectIdentifier(surface)
                    if let entry = self.surfaceObservations[key] {
                        self.bindContentsObservation(for: surface, entry: entry)
                    }
                    self.updateChromeBackdropPath()
                }
                if Thread.isMainThread {
                    MainActor.assumeIsolated { refresh() }
                } else {
                    DispatchQueue.main.async(execute: refresh)
                }
            }
            bindContentsObservation(for: surface, entry: entry)
            surfaceObservations[id] = entry
        }
    }

    private func bindContentsObservation(for surface: Ghostty.SurfaceView, entry: SurfaceObservation) {
        entry.contentsObservation?.invalidate()
        entry.contentsObservation = nil
        guard let layer = surface.layer else {
            entry.observedLayer = nil
            return
        }
        entry.observedLayer = layer
        entry.contentsObservation = layer.observe(\.contents, options: [.old, .new]) { [weak self] _, change in
            if let previous = change.oldValue ?? nil, !(previous is NSNull),
               let current = change.newValue ?? nil, !(current is NSNull) { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.updateChromeBackdropPath() }
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.updateChromeBackdropPath()
                }
            }
        }
    }

    private func syncTrailingHost(refreshContent: Bool = false) {
        if refreshContent || (trailingVisible && trailingHost == nil) {
            updateHost(&trailingHost, content: trailingContent, visible: trailingVisible, hideImmediately: false)
        } else if !trailingVisible {
            restoreContentResponderIfInside(trailingHost)
        }
    }

    private func updateHost(
        _ host: inout NSHostingView<AnyView>?,
        content: AnyView,
        visible: Bool,
        hideImmediately: Bool = true
    ) {
        if host == nil, visible {
            let created = NSHostingView(rootView: content)
            created.sizingOptions = []
            addSubview(created)
            host = created
        } else {
            // Hidden Inspector still receives visibility=false so its native
            // presenter can stop provider work while keeping the cached views.
            host?.rootView = content
        }
        if !visible {
            restoreContentResponderIfInside(host)
        }
        if hideImmediately {
            host?.isHidden = !visible
        }
    }

    private func resolvedTargetLeadingWidth(totalWidth: CGFloat) -> CGFloat {
        leadingVisible ? fullLeadingWidth(totalWidth: totalWidth) : 0
    }

    private func fullLeadingWidth(totalWidth: CGFloat) -> CGFloat {
        guard usesNativeLeadingSidebar, leadingWidth > 0 else { return min(max(0, leadingWidth), totalWidth) }
        let divider = TerminalShellStyle.dividerWidth
        return min(totalWidth, VerticalTabSidebarMetrics.width(leadingWidth - divider, available: totalWidth) + divider)
    }

    private func resolvedTargetTrailingWidth(totalWidth: CGFloat, leading: CGFloat) -> CGFloat {
        trailingVisible ? min(
            max(0, totalWidth - leading),
            TerminalShellStyle.presentedInspectorWidth(
                preferred: trailingWidth, totalWidth: totalWidth, leadingWidth: leading
            ) + TerminalShellStyle.dividerWidth
        ) : 0
    }

    private func currentLeftAndRightWidths() -> (left: CGFloat, right: CGFloat) {
        let width = max(0, bounds.width)
        if !transitionAnimator.isRunning {
            presentedLeadingWidth = resolvedTargetLeadingWidth(totalWidth: width)
            presentedTrailingWidth = resolvedTargetTrailingWidth(
                totalWidth: width,
                leading: presentedLeadingWidth
            )
        }
        let left = min(max(0, presentedLeadingWidth), width)
        let right = min(max(0, presentedTrailingWidth), max(0, width - left))
        return (left, right)
    }

    private func resolvedNativeLeadingFrames(left: CGFloat) -> (sidebar: NSRect, divider: NSRect) {
        let width = max(0, bounds.width)
        let height = max(0, bounds.height)
        let fullLeading = fullLeadingWidth(totalWidth: width)
        let dividerW = min(TerminalShellStyle.dividerWidth, fullLeading)
        let sidebarW = max(0, fullLeading - dividerW)
        let originX = left - fullLeading
        return (
            sidebar: NSRect(x: originX, y: 0, width: sidebarW, height: height),
            divider: NSRect(x: originX + sidebarW, y: 0, width: dividerW, height: height)
        )
    }

    @discardableResult
    private func applyFrames() -> (left: CGFloat, right: CGFloat) {
        let width = max(0, bounds.width)
        let height = max(0, bounds.height)
        let (left, right) = currentLeftAndRightWidths()
        let fullLeading = min(max(0, leadingWidth), width)

        if left > 0 || leadingVisible {
            if usesNativeLeadingSidebar {
                let frames = resolvedNativeLeadingFrames(left: left)
                setFrame(frames.sidebar, on: leadingSidebarContainer)
                setFrame(frames.divider, on: leadingDividerHost)
            } else {
                let hostWidth = transitionAnimator.isRunning ? max(fullLeading, left) : left
                setFrame(NSRect(x: left - hostWidth, y: 0, width: hostWidth, height: height), on: leadingHost)
            }
        }
        let viewportWidth = max(0, width - right)
        let contentWidth = transitionAnimator.isRunning ? min(width, transitionContentWidth) : max(0, viewportWidth - left)
        setFrame(NSRect(x: 0, y: 0, width: viewportWidth, height: height), on: centerViewport)
        setFrame(NSRect(x: left, y: 0, width: contentWidth, height: height), on: centerHost)
        if right > 0 || trailingVisible {
            let targetLeading = resolvedTargetLeadingWidth(totalWidth: width)
            let fullTrailing = min(
                max(0, width - targetLeading),
                TerminalShellStyle.presentedInspectorWidth(
                    preferred: trailingWidth, totalWidth: width, leadingWidth: targetLeading
                ) + TerminalShellStyle.dividerWidth
            )
            let hostWidth = transitionAnimator.isRunning ? max(fullTrailing, right) : right
            setFrame(NSRect(x: width - right, y: 0, width: hostWidth, height: height), on: trailingHost)
        }
        return (left, right)
    }

    private func applyLayoutSynchronously() {
        let previousCenterSize = centerHost.frame.size
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let (left, right) = applyFrames()
        if centerHost.frame.size != previousCenterSize {
            centerHost.layoutSubtreeIfNeeded()
        }
        updateChromeBackdropPath(left: left, right: right)
        CATransaction.commit()
    }

    override func layout() {
        // Assign shell frames BEFORE super.layout() so centerHost and its
        // nested QuickInput / SurfaceScrollView subtree lay out synchronously
        // at the new geometry in the same AppKit display pass.
        let (left, right) = applyFrames()
        super.layout()
        updateChromeBackdropPath(left: left, right: right)
    }

    private func updateChromeBackdropPath() {
        let (left, right) = currentLeftAndRightWidths()
        updateChromeBackdropPath(left: left, right: right)
    }

    private func updateChromeBackdropPath(left: CGFloat, right: CGFloat) {
        let width = max(0, bounds.width)
        let centerRect = CGRect(x: left, y: 0, width: max(0, width - left - right), height: bounds.height)
        // One color/compositing owner for both sidebars. The center stays empty
        // once terminal surfaces (and any docked Quick Input composers) cover it
        // so translucent frames are never painted twice, while uncovered strips
        // (cold startup, unready splits, or sidebar collapse) receive a matching
        // fallback fill to prevent transparent flashes.
        let path = CGMutablePath()
        if left > 0 { path.addRect(.init(x: 0, y: 0, width: left, height: bounds.height)) }
        if right > 0 {
            path.addRect(.init(x: width - right, y: 0, width: right, height: bounds.height))
        }
        for rect in centerBackdropRects(in: centerRect) {
            path.addRect(rect)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        chromeBackdrop.frame = bounds
        chromeBackdrop.path = path
        chromeBackdrop.isHidden = path.isEmpty
        CATransaction.commit()
    }

    private func centerBackdropRects(in centerRect: CGRect) -> [CGRect] {
        guard fillsCenterUntilSurfaceReady, !centerRect.isEmpty else { return [] }
        let surfaces = surfaceObservations.values.compactMap(\.surface)
        let mounted = surfaces.filter { surface in
            surface.isDescendant(of: centerHost)
                && !surface.isHiddenOrHasHiddenAncestor
                && !surface.bounds.isEmpty
        }
        // Before SwiftUI mounts and lays out any terminal surface inside
        // `centerHost`, paint the entire center rect so cold startup never
        // exposes a transparent hole over a non-opaque window.
        guard !mounted.isEmpty else {
            return [centerRect]
        }
        // Compute the complement of `centerRect` not covered by valid-sized
        // ready surfaces or visible docked Quick Input composers so newly
        // exposed strips (e.g. sidebar collapse) never flash transparent,
        // while ready surfaces and docked composers are never double-blended.
        var coveredRects: [CGRect] = []
        for surface in mounted where isSurfaceCovered(surface) {
            let rect = surface.convert(surface.bounds, to: self).intersection(centerRect)
            if !rect.isNull && !rect.isEmpty {
                if rect == centerRect { return [] }
                coveredRects.append(rect)
            }
        }
        let uncovered = Self.subtractRects(coveredRects, from: centerRect)
        guard !uncovered.isEmpty else { return [] }
        let composers = visibleDockedComposerRects(in: centerRect)
        return composers.isEmpty ? uncovered : uncovered.flatMap { Self.subtractRects(composers, from: $0) }
    }

    private func visibleDockedComposerRects(in centerRect: CGRect) -> [CGRect] {
        var rects: [CGRect] = []
        func collect(from view: NSView) {
            guard !view.isHidden else { return }
            if let dock = view as? AgentQuickInputDockContainer.Container,
               dock.isDocked,
               !dock.composerHost.isHidden,
               !dock.composerHost.bounds.isEmpty {
                let visibleComposer = dock.composerHost.frame.intersection(dock.bounds)
                if !visibleComposer.isNull && !visibleComposer.isEmpty {
                    let rect = dock.convert(visibleComposer, to: self)
                        .intersection(centerRect)
                    if !rect.isNull && !rect.isEmpty {
                        rects.append(rect)
                    }
                }
            }
            for subview in view.subviews {
                collect(from: subview)
            }
        }
        collect(from: centerHost)
        return rects
    }

    static func subtractRects(_ holes: [CGRect], from base: CGRect) -> [CGRect] {
        guard !base.isNull, !base.isEmpty else { return [] }
        var remaining = [base]
        let minExtent: CGFloat = 0.5
        for hole in holes where !hole.isNull && !hole.isEmpty {
            var next: [CGRect] = []
            for rect in remaining {
                let cut = rect.intersection(hole)
                if cut.isNull || cut.isEmpty {
                    next.append(rect)
                    continue
                }
                if cut.minY - rect.minY > minExtent {
                    next.append(CGRect(x: rect.minX, y: rect.minY,
                                       width: rect.width, height: cut.minY - rect.minY))
                }
                if rect.maxY - cut.maxY > minExtent {
                    next.append(CGRect(x: rect.minX, y: cut.maxY,
                                       width: rect.width, height: rect.maxY - cut.maxY))
                }
                if cut.minX - rect.minX > minExtent {
                    next.append(CGRect(x: rect.minX, y: cut.minY,
                                       width: cut.minX - rect.minX, height: cut.height))
                }
                if rect.maxX - cut.maxX > minExtent {
                    next.append(CGRect(x: cut.maxX, y: cut.minY,
                                       width: rect.maxX - cut.maxX, height: cut.height))
                }
            }
            remaining = next
            if remaining.isEmpty { break }
        }
        return remaining
    }

    private func isSurfaceCovered(_ surface: Ghostty.SurfaceView) -> Bool {
        if surface.layer?.contents != nil { return true }
        if !surface.healthy || surface.error != nil { return true }
        if isEditorCoveringSurface?(surface.id) == true { return true }
        return false
    }

    private func setFrame(_ frame: NSRect, on view: NSView?) {
        guard let view, view.frame != frame else { return }
        if view.frame.size == frame.size {
            view.setFrameOrigin(frame.origin)
        } else {
            view.frame = frame
        }
    }
}

extension NSView {
    @MainActor
    func notifyEnclosingTerminalShellBackdrop() {
        var current = superview
        while let view = current {
            if let shell = view as? TerminalShellNativeView {
                shell.refreshCenterBackdrop()
                return
            }
            current = view.superview
        }
    }

    @MainActor
    func firstDescendantTerminalShell() -> TerminalShellNativeView? {
        if let shell = self as? TerminalShellNativeView { return shell }
        for subview in subviews {
            if let shell = subview.firstDescendantTerminalShell() {
                return shell
            }
        }
        return nil
    }
}
