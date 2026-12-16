import AppKit
import Combine
import SwiftUI

// MARK: - FocusedValue Bridge for Layer Terminal Surfaces (Section 11.5)

/// SwiftUI view modifier bridging `@FocusedValue` (`ghosttySurfaceView`,
/// `ghosttySurfacePwd`, `ghosttySurfaceCellSize`) when focus is inside a
/// floating Layer terminal surface so macOS menus and toolbar commands continue
/// working seamlessly.
struct TabLayerFocusedSurfaceBridge: ViewModifier {
    @ObservedObject var layerStack: TabLayerStack

    func body(content: Content) -> some View {
        let surface = layerStack.focusedTerminalSurface
        content
            .focusedValue(\.ghosttySurfaceView, surface)
            .focusedValue(\.ghosttySurfacePwd, surface?.pwd)
            .focusedValue(\.ghosttySurfaceCellSize, surface?.cellSize)
    }
}

extension View {
    func bridgingTabLayerFocusedSurface(_ layerStack: TabLayerStack) -> some View {
        modifier(TabLayerFocusedSurfaceBridge(layerStack: layerStack))
    }
}

// MARK: - TabLayerHostView (AppKit Overlay Host above centerHost)

/// AppKit overlay host mounted in `TerminalShellNativeView` directly above
/// `centerHost` with `centerHost.bounds` frame (Section 11.1).
///
/// Design invariants:
/// - Never covers leading/trailing Dock columns (guaranteed by mounting above
///   `centerHost` with identical frame, not coordinate clipping).
/// - Zero views in the hierarchy when `layerStack.isEmpty` (`NativeTerminalShell`
///   unmounts `layerHost` whenever the stack is empty).
/// - `hitTest` passes through to `centerHost` outside non-modal layer frames.
/// - Not included in `NativeTerminalShell.centerBackdropRects`.
@MainActor
final class TabLayerHostView: NSView {
    private weak var layerStack: TabLayerStack?
    private var cancellables: Set<AnyCancellable> = []
    private var cardViews: [UUID: TabLayerCardView] = [:]
    private var orderedLayerIDs: [UUID] = []
    nonisolated(unsafe) private var outsideClickMonitor: Any?

    /// Invoked when a declarative `omg.widget` block triggers an action.
    var onWidgetAction: ((_ layerID: UUID, _ blockID: UUID, _ action: String, _ itemID: String?, _ payload: JSONValue?) -> Void)?

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        autoresizingMask = []
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil {
            removeOutsideClickMonitor()
        }
    }

    func bind(to stack: TabLayerStack?) {
        guard layerStack !== stack else {
            syncLayers()
            return
        }
        cancellables.removeAll()
        layerStack = stack

        guard let stack else {
            clearAllCards()
            removeOutsideClickMonitor()
            return
        }

        stack.$layers
            .sink { [weak self] _ in
                self?.syncLayers()
            }
            .store(in: &cancellables)

        stack.$focusedLayerID
            .sink { [weak self] _ in
                self?.updateFocusAppearance()
            }
            .store(in: &cancellables)

        syncLayers()
    }

    // MARK: - Hit Testing & Outside Click Pass-Through

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, let stack = layerStack, !stack.isEmpty else {
            return nil
        }

        let localPoint = convert(point, from: superview)
        guard bounds.contains(localPoint) else {
            return nil
        }

        // Check layer cards from topmost to bottommost.
        for layerID in orderedLayerIDs.reversed() {
            guard let card = cardViews[layerID], !card.isHidden else { continue }
            if card.frame.contains(localPoint) {
                return card.hitTest(localPoint) ?? card
            }
        }

        // Outside all layer frames:
        // Modal layers intercept clicks; non-modal layers pass straight through to centerHost.
        if stack.layers.contains(where: { $0.options.modal }) {
            return self
        }
        return nil
    }

    override func mouseDown(with event: NSEvent) {
        guard let stack = layerStack, !stack.isEmpty else {
            super.mouseDown(with: event)
            return
        }
        // Only reached when a modal layer intercepted a click outside layer frames.
        _ = stack.handleOutsideClick()
    }

    override func layout() {
        super.layout()
        layoutCards()
    }

    // MARK: - Card Synchronization

    func syncLayers() {
        guard let stack = layerStack else {
            clearAllCards()
            removeOutsideClickMonitor()
            return
        }

        let activeIDs = Set(stack.layers.map(\.id))
        for (id, card) in cardViews where !activeIDs.contains(id) {
            card.removeFromSuperview()
            cardViews.removeValue(forKey: id)
        }

        orderedLayerIDs = stack.layers.map(\.id)

        for layer in stack.layers {
            let card: TabLayerCardView
            if let existing = cardViews[layer.id] {
                card = existing
            } else {
                card = TabLayerCardView(layerID: layer.id)
                cardViews[layer.id] = card
                addSubview(card)
            }
            card.onActivate = { [weak stack] layerID, blockID in
                _ = try? stack?.focus(id: layerID, blockID: blockID)
            }
            card.onWidgetAction = { [weak self] blockID, action, itemID, payload in
                self?.onWidgetAction?(layer.id, blockID, action, itemID, payload)
            }
            card.configure(
                layer: layer,
                isFocused: stack.focusedLayerID == layer.id,
                surfaceProvider: { [weak stack] blockID in
                    stack?.terminalSurfaces[blockID]
                }
            )
            // Enforce Z-order by moving subview to the end in bottom-to-top order.
            addSubview(card, positioned: .above, relativeTo: nil)
        }

        layoutCards()
        updateOutsideClickMonitorIfNeeded()
    }

    private func updateFocusAppearance() {
        guard let stack = layerStack else { return }
        for layer in stack.layers {
            cardViews[layer.id]?.setFocused(stack.focusedLayerID == layer.id)
        }
    }

    private func layoutCards() {
        guard let stack = layerStack else { return }
        for layer in stack.layers {
            guard let card = cardViews[layer.id] else { continue }
            let targetFrame = layer.bounds.rect(in: bounds)
            if card.frame != targetFrame {
                card.frame = targetFrame
            }
            card.needsLayout = true
        }
    }

    private func clearAllCards() {
        for card in cardViews.values {
            card.removeFromSuperview()
        }
        cardViews.removeAll()
        orderedLayerIDs.removeAll()
    }

    private func updateOutsideClickMonitorIfNeeded() {
        guard let stack = layerStack,
              !stack.isEmpty,
              stack.layers.contains(where: { !$0.options.modal && stack.shouldCloseOnOutsideClick(layerID: $0.id) }) else {
            removeOutsideClickMonitor()
            return
        }

        guard outsideClickMonitor == nil else { return }
        outsideClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            self?.handleLocalMouseDownForOutsideClick(event)
            return event
        }
    }

    private func removeOutsideClickMonitor() {
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
            outsideClickMonitor = nil
        }
    }

    private func handleLocalMouseDownForOutsideClick(_ event: NSEvent) {
        guard let window, event.window === window, let stack = layerStack, !stack.isEmpty else {
            return
        }
        let pointInHost = convert(event.locationInWindow, from: nil)
        let insideAnyCard = orderedLayerIDs.contains { id in
            guard let card = cardViews[id], !card.isHidden else { return false }
            return card.frame.contains(pointInHost)
        }
        if !insideAnyCard {
            _ = stack.handleOutsideClick()
        }
    }

    /// Returns the mounted layer card view for a layer ID (used by unit tests).
    func cardView(for layerID: UUID) -> NSView? {
        cardViews[layerID]
    }
}

// MARK: - TabLayerCardView (Single Floating Layer Container)

@MainActor
private final class TabLayerCardView: NSView {
    let layerID: UUID
    private var currentLayer: TabLayer?
    private var blockViews: [UUID: NSView] = [:]

    var onActivate: ((UUID, UUID?) -> Void)?
    var onWidgetAction: ((UUID, String, String?, JSONValue?) -> Void)?

    override var isFlipped: Bool { true }

    init(layerID: UUID) {
        self.layerID = layerID
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.masksToBounds = false
        layer?.backgroundColor = NSColor.windowBackgroundColor.withAlphaComponent(0.96).cgColor
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.separatorColor.cgColor
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.28
        layer?.shadowRadius = 14
        layer?.shadowOffset = CGSize(width: 0, height: -4)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func setFocused(_ focused: Bool) {
        layer?.borderColor = focused
            ? NSColor.controlAccentColor.withAlphaComponent(0.85).cgColor
            : NSColor.separatorColor.cgColor
        layer?.borderWidth = focused ? 1.5 : 1.0
    }

    func configure(
        layer tabLayer: TabLayer,
        isFocused: Bool,
        surfaceProvider: (UUID) -> Ghostty.SurfaceView?
    ) {
        currentLayer = tabLayer
        setFocused(isFocused)

        let leaves = tabLayer.layout.leaves
        let activeBlockIDs = Set(leaves.map(\.id))

        for (blockID, view) in blockViews where !activeBlockIDs.contains(blockID) {
            view.removeFromSuperview()
            blockViews.removeValue(forKey: blockID)
        }

        for leaf in leaves {
            switch leaf.flavor {
            case .terminal:
                if let surface = surfaceProvider(leaf.id) {
                    if blockViews[leaf.id] !== surface {
                        blockViews[leaf.id]?.removeFromSuperview()
                        addSubview(surface)
                        blockViews[leaf.id] = surface
                    }
                } else if blockViews[leaf.id] == nil {
                    let placeholder = makePlaceholderView(
                        title: leaf.label ?? "Terminal",
                        subtitle: leaf.sessionID.map { "Session \($0)" } ?? "Attaching terminal…"
                    )
                    addSubview(placeholder)
                    blockViews[leaf.id] = placeholder
                }

            case .widget:
                let node = (try? leaf.widgetContentNode()) ?? .empty(
                    title: leaf.label ?? "Widget",
                    message: nil,
                    icon: nil
                )
                let rootView = TabLayerWidgetContentView(
                    label: leaf.label,
                    node: node,
                    perform: { [weak self] action, itemID, payload in
                        self?.onWidgetAction?(leaf.id, action, itemID, payload)
                    }
                )
                if let hosting = blockViews[leaf.id] as? NSHostingView<TabLayerWidgetContentView> {
                    hosting.rootView = rootView
                } else {
                    blockViews[leaf.id]?.removeFromSuperview()
                    let hosting = NSHostingView(rootView: rootView)
                    hosting.sizingOptions = []
                    addSubview(hosting)
                    blockViews[leaf.id] = hosting
                }

            case .editor, .viewer:
                if blockViews[leaf.id] == nil {
                    let kindTitle = leaf.flavor == .editor ? "Editor" : "Viewer"
                    let placeholder = makePlaceholderView(
                        title: leaf.label ?? kindTitle,
                        subtitle: leaf.documentPath ?? kindTitle
                    )
                    addSubview(placeholder)
                    blockViews[leaf.id] = placeholder
                }
            }
        }

        needsLayout = true
    }

    override func layout() {
        super.layout()
        guard let tabLayer = currentLayer else { return }
        let contentBounds = bounds.insetBy(dx: 4, dy: 4)
        let rects = tabLayer.layout.rects(in: contentBounds)
        for (blockID, rect) in rects {
            guard let view = blockViews[blockID] else { continue }
            let insetRect = tabLayer.layout.blockCount > 1 ? rect.insetBy(dx: 2, dy: 2) : rect
            if view.frame != insetRect {
                view.frame = insetRect
            }
        }
    }

    override func mouseDown(with event: NSEvent) {
        let localPoint = convert(event.locationInWindow, from: nil)
        var hitBlockID: UUID?
        if let tabLayer = currentLayer {
            let rects = tabLayer.layout.rects(in: bounds.insetBy(dx: 4, dy: 4))
            hitBlockID = rects.first(where: { $0.value.contains(localPoint) })?.key
        }
        onActivate?(layerID, hitBlockID)
        super.mouseDown(with: event)
    }

    private func makePlaceholderView(title: String, subtitle: String) -> NSView {
        let hosting = NSHostingView(rootView: VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.headline)
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer()
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading))
        hosting.sizingOptions = []
        return hosting
    }
}

// MARK: - Declarative Widget Renderer (Reusing InspectorNode)

private struct TabLayerWidgetContentView: View {
    let label: String?
    let node: InspectorNode
    let perform: (String, String?, JSONValue?) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if let label, !label.isEmpty {
                    Text(label)
                        .font(.headline)
                }
                InspectorDeclarativeNodeView(node: node, perform: perform)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
    }
}
