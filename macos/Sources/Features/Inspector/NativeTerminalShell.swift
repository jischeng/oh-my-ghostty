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

/// Display-synced cubic ease-out transition driver (165ms) used by
/// `TerminalShellNativeView` and `AgentQuickInputDockContainer.Container` to
/// smoothly animate sidebar, Inspector, and Quick Input layout changes.
@MainActor
final class ShellLayoutTransitionAnimator {
    static let defaultDuration: TimeInterval = 0.165

    private var startTime: CFTimeInterval = 0
    private var duration: TimeInterval = defaultDuration
    private var displayLinkObj: AnyObject?
    private var fallbackTimer: Timer?
    private var onTick: ((CGFloat) -> Void)?
    private var onComplete: (() -> Void)?
    private(set) var isRunning = false

    var remainingDuration: TimeInterval {
        guard isRunning else { return 0 }
        return max(0, duration - (CACurrentMediaTime() - startTime))
    }

    static func cubicEaseOut(_ t: CGFloat) -> CGFloat {
        let clamped = min(max(t, 0), 1)
        let inv = 1 - clamped
        return 1 - inv * inv * inv
    }

    func start(
        in view: NSView,
        duration: TimeInterval = defaultDuration,
        onTick: @escaping (CGFloat) -> Void,
        onComplete: @escaping () -> Void
    ) {
        stop()
        self.duration = max(0.001, duration)
        self.startTime = CACurrentMediaTime()
        self.onTick = onTick
        self.onComplete = onComplete
        self.isRunning = true

        if #available(macOS 14.0, *) {
            let link = view.displayLink(target: self, selector: #selector(handleDisplayLink(_:)))
            link.add(to: .main, forMode: .common)
            displayLinkObj = link
        } else {
            let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.step() }
            }
            RunLoop.main.add(timer, forMode: .common)
            fallbackTimer = timer
        }
    }

    func stop() {
        isRunning = false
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
        step()
    }

    func step(now: CFTimeInterval = CACurrentMediaTime()) {
        guard isRunning else { return }
        let elapsed = max(0, now - startTime)
        let rawProgress = CGFloat(min(1, elapsed / duration))
        let eased = Self.cubicEaseOut(rawProgress)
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
    let leadingWidth: CGFloat
    let trailingWidth: CGFloat
    var layoutState: VerticalTabWindowLayoutState?
    var tracksLiveInspectorWidth = false
    let leadingVisible: Bool
    let trailingVisible: Bool
    var leadingToggleGeneration: UInt64 = 0
    var trailingToggleGeneration: UInt64 = 0
    let chromeBackground: Color
    var fillsCenterUntilSurfaceReady = false
    var trackedSurfaces: [Ghostty.SurfaceView] = []
    var isEditorCoveringSurface: ((UUID) -> Bool)?
    var leadingSidebar: NativeLeadingSidebarSpec?
    var layerStack: TabLayerStack?
    let leading: AnyView
    let center: AnyView
    let trailing: AnyView

    func makeNSViewController(context: Context) -> TerminalShellController {
        TerminalShellController()
    }

    func updateNSViewController(_ controller: TerminalShellController, context: Context) {
        controller.bindLiveInspectorWidth(
            layoutState: layoutState,
            enabled: tracksLiveInspectorWidth
        )
        let resolvedLeadingSidebar = leadingSidebar.map { spec in
            NativeLeadingSidebarSpec(
                configuration: spec.configuration,
                divider: AnyView(spec.divider.environment(\.self, context.environment))
            )
        }
        controller.update(
            leading: AnyView(leading.environment(\.self, context.environment)),
            center: AnyView(center.environment(\.self, context.environment)),
            trailing: AnyView(trailing.environment(\.self, context.environment)),
            layout: .init(
                leadingWidth: leadingWidth,
                trailingWidth: trailingWidth,
                leadingVisible: leadingVisible,
                trailingVisible: trailingVisible,
                layoutStateID: layoutState.map(ObjectIdentifier.init),
                leadingToggleGeneration: layoutState?.sidebarToggleGeneration ?? leadingToggleGeneration,
                trailingToggleGeneration: layoutState?.inspectorToggleGeneration ?? trailingToggleGeneration
            ),
            background: NSColor(chromeBackground),
            fillsCenterUntilSurfaceReady: fillsCenterUntilSurfaceReady,
            trackedSurfaces: trackedSurfaces,
            isEditorCoveringSurface: isEditorCoveringSurface,
            leadingSidebar: resolvedLeadingSidebar,
            layerStack: layerStack
        )
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsViewController: TerminalShellController,
                      context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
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

final class TerminalShellController: NSViewController {
    let container = TerminalShellNativeView()
    private weak var observedLayoutState: VerticalTabWindowLayoutState?
    private var tracksLiveInspectorWidth = false
    private var liveInspectorWidthCancellable: AnyCancellable?

    override func loadView() { view = container }

    @MainActor
    func bindLiveInspectorWidth(
        layoutState: VerticalTabWindowLayoutState?,
        enabled: Bool
    ) {
        guard observedLayoutState !== layoutState || tracksLiveInspectorWidth != enabled else { return }
        observedLayoutState = layoutState
        tracksLiveInspectorWidth = enabled
        guard enabled, let layoutState else {
            liveInspectorWidthCancellable = nil
            return
        }
        liveInspectorWidthCancellable = layoutState.inspectorWidthChanges.sink { [weak self] width in
            self?.container.setTrailingWidth(width)
        }
    }

    func update(leading: AnyView, center: AnyView, trailing: AnyView,
                layout: TerminalShellGeometry, background: NSColor = .clear,
                fillsCenterUntilSurfaceReady: Bool = false,
                trackedSurfaces: [Ghostty.SurfaceView] = [],
                isEditorCoveringSurface: ((UUID) -> Bool)? = nil,
                leadingSidebar: NativeLeadingSidebarSpec? = nil,
                layerStack: TabLayerStack? = nil) {
        _ = view
        container.update(leading: leading, center: center, trailing: trailing,
                         layout: layout, background: background,
                         fillsCenterUntilSurfaceReady: fillsCenterUntilSurfaceReady,
                         trackedSurfaces: trackedSurfaces,
                         isEditorCoveringSurface: isEditorCoveringSurface,
                         leadingSidebar: leadingSidebar,
                         layerStack: layerStack)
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
    let centerHost = NSHostingView(rootView: AnyView(EmptyView()))
    private(set) var layerHost: TabLayerHostView?
    private weak var observedLayerStack: TabLayerStack?
    private var layerStackCancellable: AnyCancellable?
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
    private let transitionAnimator = ShellLayoutTransitionAnimator()
    private weak var activeResizeTransactionWindow: NSWindow?
    private var resizeTransactionStartLeadingWidth: CGFloat?
    private var resizeTransactionStartTrailingWidth: CGFloat?
    private var resizeTransactionStartBoundsWidth: CGFloat?
    var animationsEnabledOverride: Bool?
    var isAnimatingTransition: Bool { transitionAnimator.isRunning }
    private var fillsCenterUntilSurfaceReady = false
    private var isEditorCoveringSurface: ((UUID) -> Bool)?
    private var surfaceObservations: [ObjectIdentifier: SurfaceObservation] = [:]
    private weak var lastContentResponder: NSView?
    private var windowObservation: NSObjectProtocol?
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
        addSubview(centerHost)
    }

    convenience init() { self.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        chromeBackdrop.contentsScale = window?.backingScaleFactor ?? 1
        if let windowObservation { NotificationCenter.default.removeObserver(windowObservation) }
        windowObservation = nil
        lastContentResponder = nil
        guard let window else {
            wasSelectedInTabGroup = false
            cancelTransitionIfNeeded()
            return
        }
        wasSelectedInTabGroup = window.isSelectedInTabGroup
        windowObservation = NotificationCenter.default.addObserver(
            forName: NSWindow.didUpdateNotification, object: window, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let window = self.window, !window.isSelectedInTabGroup {
                    self.wasSelectedInTabGroup = false
                    self.cancelTransitionIfNeeded()
                }
                self.rememberContentResponder()
            }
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
        if let windowObservation { NotificationCenter.default.removeObserver(windowObservation) }
        if let editorCoverageObservation { NotificationCenter.default.removeObserver(editorCoverageObservation) }
        surfaceObservations.values.forEach { $0.invalidate() }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        chromeBackdrop.contentsScale = window?.backingScaleFactor ?? 1
    }

    private var isSelectedInTabGroup: Bool {
        window?.isSelectedInTabGroup ?? false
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
        return window.isVisible && window.isSelectedInTabGroup && wasSelectedInTabGroup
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
                leadingSidebar: NativeLeadingSidebarSpec? = nil,
                layerStack: TabLayerStack? = nil) {
        let previousLeadingVisible = self.leadingVisible
        let previousTrailingVisible = self.trailingVisible

        self.leadingWidth = layout.leadingWidth
        self.trailingWidth = layout.trailingWidth
        self.leadingVisible = layout.leadingVisible
        self.trailingVisible = layout.trailingVisible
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
        let targetLeft = resolvedTargetLeadingWidth(totalWidth: width)
        let targetRight = resolvedTargetTrailingWidth(totalWidth: width, leading: targetLeft)
        let canAnimate = shouldAnimateTransitions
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

        updateLeadingViews(
            nativeSpec: leadingSidebar,
            fallbackContent: leading,
            visible: layout.leadingVisible,
            presentedLeadingWidth: leadingFrameWidth
        )
        updateHost(&trailingHost, content: trailing, visible: layout.trailingVisible, hideImmediately: false)
        bindLayerStack(layerStack)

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
            presentedLeadingWidth: targetLeft
        )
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

        transitionAnimator.start(
            in: self,
            duration: ShellLayoutTransitionAnimator.defaultDuration,
            onTick: { [weak self] eased in
                guard let self else { return }
                self.presentedLeadingWidth =
                    self.leadingAnimStart + (self.leadingAnimTarget - self.leadingAnimStart) * eased
                self.presentedTrailingWidth =
                    self.trailingAnimStart + (self.trailingAnimTarget - self.trailingAnimStart) * eased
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
        presentedLeadingWidth: CGFloat
    ) {
        if let spec = nativeSpec {
            usesNativeLeadingSidebar = true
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
                leadingDividerHost?.rootView = spec.divider
            }
            if !visible {
                restoreContentResponderIfInside(leadingSidebarContainer)
                restoreContentResponderIfInside(leadingDividerHost)
            }
        } else {
            usesNativeLeadingSidebar = false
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
        entry.contentsObservation = layer.observe(\.contents, options: [.new]) { [weak self] _, _ in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.updateChromeBackdropPath() }
            } else {
                DispatchQueue.main.async { [weak self] in
                    self?.updateChromeBackdropPath()
                }
            }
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
        leadingVisible ? min(max(0, leadingWidth), totalWidth) : 0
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
        let fullLeading = min(max(0, leadingWidth), width)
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
        setFrame(NSRect(x: left, y: 0, width: max(0, width - left - right), height: height), on: centerHost)
        syncLayerHostPresence()
        if let layerHost {
            setFrame(centerHost.frame, on: layerHost)
        }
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
                coveredRects.append(rect)
            }
        }
        for rect in visibleDockedComposerRects(in: centerRect) {
            coveredRects.append(rect)
        }
        return Self.subtractRects(coveredRects, from: centerRect)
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

    private func bindLayerStack(_ stack: TabLayerStack?) {
        if observedLayerStack !== stack {
            layerStackCancellable = nil
            observedLayerStack = stack
            if let stack {
                layerStackCancellable = stack.$layers
                    .receive(on: DispatchQueue.main)
                    .sink { [weak self] _ in
                        self?.syncLayerHostPresence()
                        self?.needsLayout = true
                    }
            }
        }
        syncLayerHostPresence()
    }

    private func syncLayerHostPresence() {
        guard let stack = observedLayerStack, !stack.isEmpty else {
            if let existing = layerHost {
                existing.bind(to: nil)
                existing.removeFromSuperview()
                layerHost = nil
            }
            return
        }

        let host: TabLayerHostView
        if let existing = layerHost {
            host = existing
        } else {
            let created = TabLayerHostView(frame: centerHost.frame)
            addSubview(created, positioned: .above, relativeTo: centerHost)
            layerHost = created
            host = created
        }
        host.bind(to: stack)
        setFrame(centerHost.frame, on: host)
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
