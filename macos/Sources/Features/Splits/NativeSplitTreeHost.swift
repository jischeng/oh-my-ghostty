import AppKit
import SwiftUI

/// Identifies a split divider uniquely by its path from the displayed root node.
struct SplitDividerPath: Hashable {
    enum Step: Hashable {
        case left
        case right
    }

    let steps: [Step]

    func appending(_ step: Step) -> Self {
        Self(steps: steps + [step])
    }
}

/// Pure, deterministic layout computation for a `SplitTree` within a top-left-origin rect.
struct SplitTreeLayout<ViewType: NSView & Codable & Identifiable> {
    static var dividerVisibleThickness: CGFloat { 1 }
    static var dividerInvisiblePadding: CGFloat { 3 }
    static var minimumPaneExtent: CGFloat { 10 }

    struct Leaf {
        let view: ViewType
        let frame: CGRect
    }

    struct Divider {
        let path: SplitDividerPath
        let node: SplitTree<ViewType>.Node
        let direction: SplitTree<ViewType>.Direction
        let ratio: Double
        let splitBounds: CGRect
        let visibleFrame: CGRect
        let hitFrame: CGRect
    }

    let leaves: [Leaf]
    let dividers: [Divider]

    static func compute(
        for node: SplitTree<ViewType>.Node?,
        in bounds: CGRect
    ) -> Self {
        guard let node else { return Self(leaves: [], dividers: []) }
        var leaves: [Leaf] = []
        var dividers: [Divider] = []
        layout(
            node: node,
            in: bounds,
            path: SplitDividerPath(steps: []),
            leaves: &leaves,
            dividers: &dividers
        )
        return Self(leaves: leaves, dividers: dividers)
    }

    static func clampedRatio(
        for point: CGPoint,
        in splitBounds: CGRect,
        direction: SplitTree<ViewType>.Direction
    ) -> Double? {
        let minExtent = minimumPaneExtent
        switch direction {
        case .horizontal:
            guard splitBounds.width > minExtent * 2 else { return nil }
            let localX = point.x - splitBounds.minX
            let clamped = min(max(minExtent, localX), splitBounds.width - minExtent)
            return Double(clamped / splitBounds.width)

        case .vertical:
            guard splitBounds.height > minExtent * 2 else { return nil }
            let localY = point.y - splitBounds.minY
            let clamped = min(max(minExtent, localY), splitBounds.height - minExtent)
            return Double(clamped / splitBounds.height)
        }
    }

    private static func layout(
        node: SplitTree<ViewType>.Node,
        in rect: CGRect,
        path: SplitDividerPath,
        leaves: inout [Leaf],
        dividers: inout [Divider]
    ) {
        switch node {
        case .leaf(let view):
            leaves.append(Leaf(view: view, frame: rect))

        case .split(let split):
            let visible = dividerVisibleThickness
            let padding = dividerInvisiblePadding
            let leftRect: CGRect
            let rightRect: CGRect
            let visibleFrame: CGRect
            let hitFrame: CGRect

            switch split.direction {
            case .horizontal:
                let available = max(0, rect.width - visible)
                let rawLeft = rect.width * CGFloat(split.ratio) - visible / 2
                let snappedLeft = floor(rawLeft)
                let leftWidth = min(max(0, snappedLeft), available)
                let rightWidth = max(0, available - leftWidth)

                leftRect = CGRect(x: rect.minX, y: rect.minY, width: leftWidth, height: rect.height)
                visibleFrame = CGRect(x: rect.minX + leftWidth, y: rect.minY, width: visible, height: rect.height)
                rightRect = CGRect(
                    x: rect.minX + leftWidth + visible,
                    y: rect.minY,
                    width: rightWidth,
                    height: rect.height
                )
                hitFrame = CGRect(
                    x: visibleFrame.minX - padding,
                    y: rect.minY,
                    width: visible + padding * 2,
                    height: rect.height
                ).intersection(rect)

            case .vertical:
                let available = max(0, rect.height - visible)
                let rawTop = rect.height * CGFloat(split.ratio) - visible / 2
                let snappedTop = floor(rawTop)
                let topHeight = min(max(0, snappedTop), available)
                let bottomHeight = max(0, available - topHeight)

                leftRect = CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: topHeight)
                visibleFrame = CGRect(x: rect.minX, y: rect.minY + topHeight, width: rect.width, height: visible)
                rightRect = CGRect(
                    x: rect.minX,
                    y: rect.minY + topHeight + visible,
                    width: rect.width,
                    height: bottomHeight
                )
                hitFrame = CGRect(
                    x: rect.minX,
                    y: visibleFrame.minY - padding,
                    width: rect.width,
                    height: visible + padding * 2
                ).intersection(rect)
            }

            dividers.append(Divider(
                path: path,
                node: node,
                direction: split.direction,
                ratio: split.ratio,
                splitBounds: rect,
                visibleFrame: visibleFrame,
                hitFrame: hitFrame
            ))

            layout(
                node: split.left,
                in: leftRect,
                path: path.appending(.left),
                leaves: &leaves,
                dividers: &dividers
            )
            layout(
                node: split.right,
                in: rightRect,
                path: path.appending(.right),
                leaves: &leaves,
                dividers: &dividers
            )
        }
    }
}

/// Interactive AppKit divider for a split node.
final class NativeSplitDividerView: NSView {
    private let lineLayer = CALayer()
    private var trackingArea: NSTrackingArea?
    private var isHovered = false
    private(set) var isDragging = false
    private var didBeginResize = false

    private(set) var node: SplitTree<Ghostty.SurfaceView>.Node
    private(set) var direction: SplitTree<Ghostty.SurfaceView>.Direction
    private(set) var ratio: Double
    private(set) var splitBounds: CGRect
    private var visibleLineRectInContainer: CGRect
    private var normalColor: NSColor

    var onResizeBegan: (() -> Void)?
    var onResize: ((SplitTree<Ghostty.SurfaceView>.Node, Double) -> Void)?
    var onResizeEnded: (() -> Void)?
    var onEqualize: ((SplitTree<Ghostty.SurfaceView>.Node) -> Void)?

    override var isFlipped: Bool { true }

    init(
        layout: SplitTreeLayout<Ghostty.SurfaceView>.Divider,
        color: NSColor
    ) {
        self.node = layout.node
        self.direction = layout.direction
        self.ratio = layout.ratio
        self.splitBounds = layout.splitBounds
        self.visibleLineRectInContainer = layout.visibleFrame
        self.normalColor = color
        super.init(frame: layout.hitFrame)
        wantsLayer = true
        layer?.addSublayer(lineLayer)
        updateLineLayer()
        updateAccessibility()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func update(
        layout: SplitTreeLayout<Ghostty.SurfaceView>.Divider,
        color: NSColor
    ) {
        let directionChanged = direction != layout.direction
        node = layout.node
        direction = layout.direction
        ratio = layout.ratio
        splitBounds = layout.splitBounds
        visibleLineRectInContainer = layout.visibleFrame
        normalColor = color

        if frame != layout.hitFrame {
            frame = layout.hitFrame
        }
        updateLineLayer()
        updateAccessibility()
        if directionChanged {
            window?.invalidateCursorRects(for: self)
        }
    }

    func finishResizeIfNeeded() {
        isDragging = false
        if didBeginResize {
            didBeginResize = false
            onResizeEnded?()
        }
        updateLineColor()
    }

    override func viewWillMove(toSuperview newSuperview: NSView?) {
        if newSuperview == nil {
            finishResizeIfNeeded()
        }
        super.viewWillMove(toSuperview: newSuperview)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateLineColor()
    }

    override func layout() {
        super.layout()
        updateLineLayer()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea {
            removeTrackingArea(trackingArea)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .cursorUpdate, .activeInActiveApp, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: resizeCursor)
    }

    override func cursorUpdate(with event: NSEvent) {
        resizeCursor.set()
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateLineColor()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateLineColor()
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            onEqualize?(node)
            return
        }
        isDragging = true
        updateLineColor()
    }

    override func mouseDragged(with event: NSEvent) {
        guard isDragging, let container = superview?.superview else { return }
        if !didBeginResize {
            didBeginResize = true
            onResizeBegan?()
        }
        let point = container.convert(event.locationInWindow, from: nil)
        guard let newRatio = SplitTreeLayout<Ghostty.SurfaceView>.clampedRatio(
            for: point,
            in: splitBounds,
            direction: direction
        ) else { return }
        let previousNode = node
        node = node.resizing(to: newRatio)
        ratio = newRatio
        onResize?(previousNode, newRatio)
    }

    override func mouseUp(with event: NSEvent) {
        finishResizeIfNeeded()
    }

    /// Test hook for exercising interactive drag callbacks without synthetic NSEvents.
    func simulateDrag(to containerPoint: CGPoint, ended: Bool) {
        if !isDragging {
            isDragging = true
            updateLineColor()
        }
        if !didBeginResize {
            didBeginResize = true
            onResizeBegan?()
        }
        if let newRatio = SplitTreeLayout<Ghostty.SurfaceView>.clampedRatio(
            for: containerPoint,
            in: splitBounds,
            direction: direction
        ) {
            onResize?(node, newRatio)
        }
        if ended {
            finishResizeIfNeeded()
        }
    }

    /// Test hook for exercising double-click equalization.
    func simulateDoubleClick() {
        onEqualize?(node)
    }

    private var resizeCursor: NSCursor {
        switch direction {
        case .horizontal: .resizeLeftRight
        case .vertical: .resizeUpDown
        }
    }

    private func updateLineLayer() {
        let localRect = CGRect(
            x: visibleLineRectInContainer.minX - frame.minX,
            y: visibleLineRectInContainer.minY - frame.minY,
            width: visibleLineRectInContainer.width,
            height: visibleLineRectInContainer.height
        )
        if lineLayer.frame != localRect {
            lineLayer.frame = localRect
        }
        updateLineColor()
    }

    private func updateLineColor() {
        let activeColor = NSColor(TerminalResizeBoundary.activeColor)
        let color = (isHovered || isDragging) ? activeColor : normalColor
        effectiveAppearance.performAsCurrentDrawingAppearance {
            lineLayer.backgroundColor = color.cgColor
        }
    }

    private func updateAccessibility() {
        setAccessibilityElement(true)
        setAccessibilityRole(.splitter)
        switch direction {
        case .horizontal:
            setAccessibilityLabel("Horizontal split divider")
        case .vertical:
            setAccessibilityLabel("Vertical split divider")
        }
        setAccessibilityValue("\(Int(ratio * 100))%")
    }
}

/// Transparent overlay layer that only accepts hits on its divider subviews.
private final class SplitDividersOverlayView: NSView {
    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        for subview in subviews.reversed() where !subview.isHidden {
            if let hit = subview.hitTest(local) {
                return hit
            }
        }
        return nil
    }
}

/// Flipped container for leaf `NSHostingView`s so all leaves stay beneath dividers.
private final class SplitLeavesContainerView: NSView {
    override var isFlipped: Bool { true }
}

/// Persistent AppKit container that hosts split-tree leaves keyed by `surface.id`.
///
/// Existing leaf `NSHostingView`s (and their embedded `SurfaceScrollView`s) are
/// retained across split, close, swap, and zoom mutations so surfaces never detach
/// from the window or reset to `.zero` bounds.
final class NativeSplitTreeContainerView: NSView {
    private let leavesContainer = SplitLeavesContainerView()
    private let dividersContainer = SplitDividersOverlayView()

    private(set) var leafHosts: [UUID: NSHostingView<AnyView>] = [:]
    private(set) var dividerViews: [SplitDividerPath: NativeSplitDividerView] = [:]
    private var leafMetadata: [UUID: (isSplit: Bool, leaseID: ObjectIdentifier)] = [:]
    private(set) var leafRootViewUpdateCount = 0

    private var tree: SplitTree<Ghostty.SurfaceView> = .init()
    private var dividerColor: NSColor = .separatorColor
    private var onAction: ((TerminalSplitOperation) -> Void)?
    private var onEqualize: ((SplitTree<Ghostty.SurfaceView>.Node) -> Void)?
    private var isApplyingLayout = false

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        leavesContainer.frame = bounds
        leavesContainer.autoresizingMask = [.width, .height]
        dividersContainer.frame = bounds
        dividersContainer.autoresizingMask = [.width, .height]
        addSubview(leavesContainer)
        addSubview(dividersContainer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func update(
        tree: SplitTree<Ghostty.SurfaceView>,
        presentationLease: SurfacePresentationLease? = nil,
        dividerColor: NSColor,
        action: @escaping (TerminalSplitOperation) -> Void,
        onEqualize: @escaping (SplitTree<Ghostty.SurfaceView>.Node) -> Void,
        makeLeafView: (Ghostty.SurfaceView, Bool) -> AnyView
    ) {
        self.tree = tree
        self.dividerColor = dividerColor
        self.onAction = action
        self.onEqualize = onEqualize

        reconcileAndLayout(
            presentationLease: presentationLease,
            makeLeafView: makeLeafView
        )
    }

    override func layout() {
        super.layout()
        guard !isApplyingLayout else { return }
        applyGeometryLayout()
    }

    func dismantle() {
        for divider in dividerViews.values {
            divider.finishResizeIfNeeded()
            divider.removeFromSuperview()
        }
        dividerViews.removeAll()

        for host in leafHosts.values {
            host.removeFromSuperview()
        }
        leafHosts.removeAll()
        leafMetadata.removeAll()
        tree = .init()
    }

    private func reconcileAndLayout(
        presentationLease: SurfacePresentationLease?,
        makeLeafView: (Ghostty.SurfaceView, Bool) -> AnyView
    ) {
        guard !isApplyingLayout else { return }
        isApplyingLayout = true
        defer { isApplyingLayout = false }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        syncSubcontainerFrames()

        let allSurfaces = Array(tree)
        let activeIDs = Set(allSurfaces.map(\.id))

        // Remove leaves that are no longer part of the split tree.
        for surfaceID in Array(leafHosts.keys) where !activeIDs.contains(surfaceID) {
            if let host = leafHosts.removeValue(forKey: surfaceID) {
                host.removeFromSuperview()
            }
            leafMetadata.removeValue(forKey: surfaceID)
        }

        let displayedNode = tree.zoomed ?? tree.root
        let layout = SplitTreeLayout.compute(for: displayedNode, in: bounds)
        let visibleFramesByID = Dictionary(
            uniqueKeysWithValues: layout.leaves.map { ($0.view.id, $0.frame) }
        )

        let isSplit = tree.isSplit
        let leaseID = presentationLease.map(ObjectIdentifier.init) ?? ObjectIdentifier(self)
        let isDraggingDivider = dividerViews.values.contains(where: \.isDragging)
        var newlyCreatedIDs = Set<UUID>()
        for surface in allSurfaces {
            if let host = leafHosts[surface.id] {
                let previous = leafMetadata[surface.id]
                let metadataChanged = previous?.isSplit != isSplit || previous?.leaseID != leaseID
                if !isDraggingDivider || metadataChanged {
                    host.rootView = makeLeafView(surface, isSplit)
                    leafMetadata[surface.id] = (isSplit, leaseID)
                    leafRootViewUpdateCount += 1
                }
            } else {
                let initialFrame = visibleFramesByID[surface.id] ?? .zero
                let host = NSHostingView(rootView: makeLeafView(surface, isSplit))
                host.sizingOptions = []
                host.frame = initialFrame
                leavesContainer.addSubview(host)
                leafHosts[surface.id] = host
                leafMetadata[surface.id] = (isSplit, leaseID)
                leafRootViewUpdateCount += 1
                newlyCreatedIDs.insert(surface.id)
            }
        }

        applyLeafAndDividerFrames(layout: layout, newlyCreatedIDs: newlyCreatedIDs)
    }

    private func applyGeometryLayout() {
        guard !isApplyingLayout else { return }
        isApplyingLayout = true
        defer { isApplyingLayout = false }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        syncSubcontainerFrames()
        let displayedNode = tree.zoomed ?? tree.root
        let layout = SplitTreeLayout.compute(for: displayedNode, in: bounds)
        applyLeafAndDividerFrames(layout: layout)
    }

    private func syncSubcontainerFrames() {
        if leavesContainer.frame != bounds {
            leavesContainer.frame = bounds
        }
        if dividersContainer.frame != bounds {
            dividersContainer.frame = bounds
        }
    }

    private func applyLeafAndDividerFrames(
        layout: SplitTreeLayout<Ghostty.SurfaceView>,
        newlyCreatedIDs: Set<UUID> = []
    ) {
        let visibleFramesByID = Dictionary(
            uniqueKeysWithValues: layout.leaves.map { ($0.view.id, $0.frame) }
        )

        for (surfaceID, host) in leafHosts {
            if let frame = visibleFramesByID[surfaceID] {
                let wasHidden = host.isHidden
                if wasHidden {
                    host.isHidden = false
                }
                let frameChanged = host.frame != frame
                if frameChanged {
                    host.frame = frame
                }
                if frameChanged || wasHidden || newlyCreatedIDs.contains(surfaceID), !frame.isEmpty {
                    if window?.isVisible == true {
                        host.needsLayout = true
                    } else {
                        host.layoutSubtreeIfNeeded()
                    }
                }
            } else if !host.isHidden {
                // Keep non-zoomed panes mounted and retain their frame so unzoom
                // never detaches or resets their SurfaceScrollView to .zero.
                host.isHidden = true
            }
        }

        let activePaths = Set(layout.dividers.map(\.path))
        for path in Array(dividerViews.keys) where !activePaths.contains(path) {
            if let divider = dividerViews.removeValue(forKey: path) {
                divider.finishResizeIfNeeded()
                divider.removeFromSuperview()
            }
        }

        for dividerLayout in layout.dividers {
            let divider: NativeSplitDividerView
            if let existing = dividerViews[dividerLayout.path] {
                existing.update(layout: dividerLayout, color: dividerColor)
                divider = existing
            } else {
                let created = NativeSplitDividerView(layout: dividerLayout, color: dividerColor)
                dividersContainer.addSubview(created)
                dividerViews[dividerLayout.path] = created
                divider = created
            }

            divider.onResizeBegan = { [weak self] in
                self?.onAction?(.resizeBegan)
            }
            divider.onResize = { [weak self] node, ratio in
                self?.onAction?(.resize(.init(node: node, ratio: ratio)))
            }
            divider.onResizeEnded = { [weak self] in
                self?.onAction?(.resizeEnded)
            }
            divider.onEqualize = { [weak self] node in
                self?.onEqualize?(node)
            }
        }
    }
}

/// SwiftUI bridge hosting `NativeSplitTreeContainerView`.
struct NativeSplitTreeRepresentable: NSViewRepresentable {
    let tree: SplitTree<Ghostty.SurfaceView>
    let presentationLease: SurfacePresentationLease
    let dividerColor: Color
    let action: (TerminalSplitOperation) -> Void
    let onEqualize: (SplitTree<Ghostty.SurfaceView>.Node) -> Void

    func makeNSView(context: Context) -> NativeSplitTreeContainerView {
        NativeSplitTreeContainerView()
    }

    func updateNSView(_ nsView: NativeSplitTreeContainerView, context: Context) {
        let environment = context.environment
        nsView.update(
            tree: tree,
            presentationLease: presentationLease,
            dividerColor: NSColor(dividerColor),
            action: action,
            onEqualize: onEqualize
        ) { surfaceView, isSplit in
            AnyView(
                TerminalSplitLeaf(
                    surfaceView: surfaceView,
                    presentationLease: presentationLease,
                    isSplit: isSplit,
                    action: action
                )
                .environment(\.self, environment)
            )
        }
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        nsView: NativeSplitTreeContainerView,
        context: Context
    ) -> CGSize? {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
    }

    static func dismantleNSView(_ nsView: NativeSplitTreeContainerView, coordinator: ()) {
        nsView.dismantle()
    }
}
