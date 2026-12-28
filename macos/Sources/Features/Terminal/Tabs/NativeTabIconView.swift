import AppKit
import Combine

/// Native split composition. Source images are never resized in the shared catalog.
final class NativeTabIconView: NSView {
    struct CustomSizing: Equatable, Sendable {
        let composition: CGFloat
        let singleLogo: CGFloat
        let symbolBonus: CGFloat
        let paneSize: CGFloat
    }

    private static weak var previewOwner: NativeTabIconView?
    var previewEdge: NSRectEdge = .maxX
    var customSizing: CustomSizing? {
        didSet {
            guard oldValue != customSizing else { return }
            needsLayout = true
        }
    }
    private weak var controller: TerminalController?
    private var marks: [NSImageView] = []
    private var tracking: NSTrackingArea?
    private var previewTask: Task<Void, Never>?
    private var dismissTask: Task<Void, Never>?
    private lazy var preview: NSPopover = {
        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = false
        return popover
    }()
    private var presentation = TerminalTabIconPresentation(
        parts: [.init(rect: .init(x: 0, y: 0, width: 1, height: 1),
                      icon: .systemSymbol("terminal"), activity: nil, focused: false)], paneCount: 1
    )
    private var animationObservers: [AnyCancellable] = []
    private weak var animationWindow: NSWindow?
    private var hasWorkingParts = false
    override var isFlipped: Bool { true }

    static func image(_ icon: GhosttyTabIcon) -> NSImage? {
        switch icon {
        case .systemSymbol(let name): NSImage(systemSymbolName: name, accessibilityDescription: nil)
        case .asset(let name): NSImage(named: name)
        case .image(let image): image
        }
    }

    func configure(controller: TerminalController?, icon: GhosttyTabIcon, selected: Bool, activity: TabActivity?) {
        if self.controller !== controller { closePreview() }
        self.controller = controller
        let previous = presentation
        presentation = TerminalTabPresentationResolver.iconPresentation(
            controller: controller, icon: icon, selected: selected, activity: activity
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        let parts = presentation.parts
        let countChanged = marks.count != parts.count
        while marks.count > parts.count { marks.removeLast().removeFromSuperview() }
        while marks.count < parts.count {
            let image = NSImageView()
            image.imageScaling = .scaleProportionallyUpOrDown
            image.wantsLayer = true
            image.layer?.cornerRadius = 3
            addSubview(image)
            marks.append(image)
        }
        var geometryChanged = countChanged || customSizing == nil
        for (index, part) in parts.enumerated() {
            if countChanged || part.icon != previous.parts[index].icon {
                marks[index].image = Self.image(part.icon)
                geometryChanged = true
            } else if part.rect != previous.parts[index].rect {
                geometryChanged = true
            }
        }
        if countChanged || previous.paneCount != presentation.paneCount {
            setAccessibilityLabel(presentation.paneCount > 1 ? "\(presentation.paneCount) Panes" : "Terminal")
        }
        updateTints()
        let wasWorking = hasWorkingParts
        hasWorkingParts = parts.contains(where: \.isWorking)
        if hasWorkingParts || wasWorking { syncAnimationWindow() }
        if geometryChanged { needsLayout = true }
    }

    private func updateTints() {
        guard !marks.isEmpty else { return }
        let theme = OMGNativeTheme.resolve(for: self)
        for (mark, part) in zip(marks, presentation.parts) {
            let color = part.color(theme: theme)
            if mark.contentTintColor != color { mark.contentTintColor = color }
        }
    }

    private func syncAnimationWindow() {
        let target = hasWorkingParts ? window : nil
        if animationWindow !== target || (target == nil && !animationObservers.isEmpty) {
            animationWindow = target
            animationObservers.removeAll()
            if let target {
                let center = NotificationCenter.default
                let workspace = NSWorkspace.shared.notificationCenter
                animationObservers = [
                    center.publisher(for: NSWindow.didChangeOcclusionStateNotification, object: target),
                    center.publisher(for: NSWindow.didMiniaturizeNotification, object: target),
                    center.publisher(for: NSWindow.didDeminiaturizeNotification, object: target),
                    center.publisher(for: MissionControlPresentationMonitor.didChangeNotification),
                    center.publisher(for: MissionControlPresentationMonitor.windowSpaceOrStateDidSettleNotification),
                    workspace.publisher(for: NSWorkspace.activeSpaceDidChangeNotification),
                    workspace.publisher(for: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification)
                ].map { publisher in
                    publisher.receive(on: RunLoop.main).sink { [weak self] _ in self?.updateBreathing() }
                }
            }
        }
        updateBreathing()
    }

    private func updateBreathing() {
        let visible = animationWindow.map { $0.isVisible && !$0.isMiniaturized && $0.occlusionState.contains(.visible) } ?? false
        let animates = visible && !isHiddenOrHasHiddenAncestor &&
            !MissionControlPresentationMonitor.shared.shouldSuppressBehindWindowBlur(for: window) &&
            !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        for (mark, part) in zip(marks, presentation.parts) {
            if let layer = mark.layer { AgentLogoLayerBreath.setRunning(part.isWorking && animates, on: layer) }
        }
    }

    var isBreathingAnimationRunning: Bool {
        marks.contains { $0.layer?.animation(forKey: AgentLogoLayerBreath.key) != nil }
    }

    override func layout() {
        super.layout()
        let compositionMetric = customSizing?.composition ?? TabIconMetrics.composition
        let edge = min(compositionMetric, min(bounds.width, bounds.height))
        let composition = CGRect(x: bounds.midX - edge / 2, y: bounds.midY - edge / 2, width: edge, height: edge)
        let singleLogo = customSizing?.singleLogo ?? TabIconMetrics.singleLogo(OhMyGhosttySettings.shared.tabIconSize)
        let symbolBonus = customSizing?.symbolBonus ?? 3
        let paneSize = customSizing?.paneSize ?? TabIconMetrics.pane
        let isSplit = presentation.parts.count > 1
        for (mark, part) in zip(marks, presentation.parts) {
            let slot = part.rect
            let area = CGRect(x: composition.minX + slot.minX * edge, y: composition.minY + slot.minY * edge,
                              width: slot.width * edge, height: slot.height * edge)
            let symbol: Bool
            if case .systemSymbol = part.icon { symbol = true } else { symbol = false }
            let size = isSplit
                ? min(paneSize, min(area.width, area.height))
                : min(edge, symbol ? singleLogo + symbolBonus : singleLogo)
            let markX: CGFloat
            if isSplit && slot.width < 1 {
                if slot.minX <= 0.001 {
                    markX = area.minX
                } else if slot.maxX >= 0.999 {
                    markX = area.maxX - size
                } else {
                    markX = area.midX - size / 2
                }
            } else {
                markX = area.midX - size / 2
            }
            let markY: CGFloat
            if isSplit && slot.height < 1 {
                if slot.minY <= 0.001 {
                    markY = area.minY
                } else if slot.maxY >= 0.999 {
                    markY = area.maxY - size
                } else {
                    markY = area.midY - size / 2
                }
            } else {
                markY = area.midY - size / 2
            }
            let frame = CGRect(x: markX, y: markY, width: size, height: size)
            if mark.frame != frame { mark.frame = frame }
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if tracking == nil {
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
            tracking = area
            addTrackingArea(area)
        }
    }

    @MainActor
    static func previewMenuEntries(for controller: TerminalController) -> [NativeMenuEntry] {
        let panes = Array(controller.surfaceTree)
        return [.action("\(panes.count) Panes", enabled: false) {}] + panes.map { surface in
            let symbol = TerminalTabPresentationResolver.paneSymbolName(for: surface, in: controller)
            let activity = controller.agentActivity(for: surface)
            let agent = activity.flatMap { SupportedAgent(rawValue: $0.source) }
                ?? controller.agentResumeDescriptor(for: surface)?.agent
            let rawTitle = surface.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let userTitle = surface.hasUserSetTitle ? rawTitle : ""
            let paneTitle: String = if !userTitle.isEmpty {
                userTitle
            } else if rawTitle.isEmpty || rawTitle == "👻" {
                agent?.displayName ?? "Terminal"
            } else {
                agent?.normalizedTitle(rawTitle) ?? rawTitle
            }
            return .action(
                paneTitle,
                symbol: symbol,
                checked: controller.focusedSurface === surface
            ) { [weak controller, weak surface] in
                guard let controller, let surface, controller.surfaceTree.contains(where: { $0 === surface }) else { return }
                controller.selectVerticalTab(controller)
                Ghostty.moveFocus(to: surface)
            }
        }
    }

    override func mouseEntered(with event: NSEvent) {
        guard controller?.surfaceTree.isSplit == true else { return }
        dismissTask?.cancel()
        guard !preview.isShown else { return }
        previewTask?.cancel()
        previewTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(550)) } catch { return }
            guard let self, NativePointerLocation.contains(self), let controller = self.controller, let window = self.window else { return }
            Self.previewOwner?.closePreview()
            Self.previewOwner = self
            let entries = Self.previewMenuEntries(for: controller)
            let content = NativeActionPopoverController(entries: entries)
            let panel = NativeTabPanePreviewController(controller: controller, actions: content)
            panel.surface.onExit = { [weak self] in self?.scheduleDismiss() }
            panel.surface.onEnter = { [weak self] in self?.dismissTask?.cancel() }
            panel.surface.bindTheme(to: window)
            content.onCancel = { [weak self] in self?.preview.close() }
            content.onSelect = { [weak self] index in
                guard entries.indices.contains(index), case let .action(_, _, enabled, _, action) = entries[index], enabled else { return }
                self?.preview.close()
                action()
            }
            self.preview.contentViewController = panel
            self.preview.contentSize = panel.preferredContentSize
            self.preview.show(relativeTo: self.bounds, of: self, preferredEdge: self.previewEdge)
        }
    }
    override func mouseExited(with event: NSEvent) {
        previewTask?.cancel()
        if Self.previewOwner === self { scheduleDismiss() }
    }
    private func scheduleDismiss() {
        dismissTask?.cancel()
        dismissTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
            guard let self, !NativePointerLocation.contains(self) else { return }
            if let content = self.preview.contentViewController?.view as? NativeTabPanePreviewSurface, content.pointerIsInside { return }
            self.closePreview()
        }
    }
    private func closePreview() {
        previewTask?.cancel()
        dismissTask?.cancel()
        guard Self.previewOwner === self else { return }
        preview.close()
        preview.contentViewController = nil
        Self.previewOwner = nil
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            closePreview()
        } else {
            updateTints()
        }
        if hasWorkingParts { syncAnimationWindow() }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateTints()
    }

    override func viewDidHide() {
        super.viewDidHide()
        closePreview()
        if hasWorkingParts { updateBreathing() }
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        if hasWorkingParts { updateBreathing() }
    }
}

final class NativeTabPanePreviewController: NSViewController {
    let surface = NativeTabPanePreviewSurface()
    private let diagram: NativeSplitPreviewView
    private let actions: NativeActionPopoverController

    init(controller: TerminalController, actions: NativeActionPopoverController) {
        self.diagram = NativeSplitPreviewView(controller: controller)
        self.actions = actions
        super.init(nibName: nil, bundle: nil)
        _ = view
        preferredContentSize = .init(width: 320, height: min(260, actions.preferredContentSize.height) + 146)
        surface.setFrameSize(preferredContentSize)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func loadView() {
        view = surface
        addChild(actions)
        actions.surface.paintsBackground = false
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        actions.view.frame = .init(x: 0, y: 0, width: 320, height: actions.preferredContentSize.height)
        actions.view.autoresizingMask = [.width]
        scroll.documentView = actions.view
        surface.diagram = diagram
        surface.scroll = scroll
        surface.addSubview(diagram)
        surface.addSubview(scroll)
        surface.onThemeChange = { [weak self] theme in
            self?.diagram.applyTheme(theme)
        }
    }
}

/// The popover owns its size. Neither a scroll view's fitting size nor a child
/// controller's preferred size should collapse the preview to a narrow strip.
final class NativeTabPanePreviewSurface: OMGNativeSurfaceView {
    var diagram: NSView?
    var scroll: NSScrollView?
    var onEnter: (() -> Void)?
    var onExit: (() -> Void)?
    private var tracking: NSTrackingArea?

    var pointerIsInside: Bool {
        guard let window, window.isVisible else { return false }
        let point = NSEvent.mouseLocation
        return NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0) == window.windowNumber &&
            bounds.contains(convert(window.convertPoint(fromScreen: point), from: nil))
    }

    override func layout() {
        super.layout()
        diagram?.frame = .init(x: 0, y: max(0, bounds.height - 140), width: bounds.width, height: 140)
        scroll?.frame = .init(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - 146))
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        tracking = area
        addTrackingArea(area)
    }
    override func mouseEntered(with event: NSEvent) { onEnter?() }
    override func mouseExited(with event: NSEvent) { onExit?() }
}

private final class NativeSplitPreviewView: NSView {
    private weak var controller: TerminalController?
    private var images: [UUID: NSImageView] = [:]
    private var theme = OMGNativeTheme(background: .windowBackgroundColor, foreground: .labelColor)
    override var isFlipped: Bool { true }

    init(controller: TerminalController) {
        self.controller = controller
        super.init(frame: .zero)
        wantsLayer = true
        for surface in controller.surfaceTree {
            let image = NSImageView()
            image.imageScaling = .scaleProportionallyUpOrDown
            let activity = controller.agentActivity(for: surface)
            let icon: GhosttyTabIcon
            if let requested = activity?.icon {
                icon = requested.kind == .bundledAsset ? .asset(requested.name) : .systemSymbol(requested.name)
            } else {
                icon = controller.paneSessionContext(for: surface)?.workspace?.icon ?? .systemSymbol("terminal")
            }
            image.image = NativeTabIconView.image(icon)
            images[surface.id] = image
            addSubview(image)
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func applyTheme(_ theme: OMGNativeTheme) {
        self.theme = theme
        images.forEach { id, view in
            view.contentTintColor = controller?.focusedSurface?.id == id ? theme.accent : theme.foreground
        }
        needsDisplay = true
    }
    override func layout() {
        super.layout()
        guard let spatial = controller?.surfaceTree.root?.spatial(within: bounds.size) else { return }
        for slot in spatial.slots {
            guard case .leaf(let surface) = slot.node, let image = images[surface.id] else { continue }
            let size = min(22, max(1, min(slot.bounds.width, slot.bounds.height) - 10))
            image.frame = .init(x: slot.bounds.midX - size / 2, y: slot.bounds.midY - size / 2, width: size, height: size)
        }
    }
    override func draw(_ dirtyRect: NSRect) {
        guard let controller else { return }
        theme.controlFill.setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 4, dy: 4), xRadius: 5, yRadius: 5).fill()
        theme.border.setStroke()
        let path = NSBezierPath()
        for divider in TabSplitPreviewLayout.dividers(tree: controller.surfaceTree, size: bounds.size) {
            path.move(to: divider.start)
            path.line(to: divider.end)
        }
        path.lineWidth = 0.75
        path.stroke()
    }
}
