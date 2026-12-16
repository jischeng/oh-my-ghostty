import AppKit
import GhosttyKit
import SwiftUI
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct NativeSplitTreeHostTests {
    // MARK: - SplitTreeLayout Geometry

    @Test func singleLeafFillsBoundsWithNoDividers() {
        let view = MockView()
        let tree = SplitTree<MockView>(view: view)
        let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)

        let layout = SplitTreeLayout.compute(for: tree.root, in: bounds)
        #expect(layout.leaves.count == 1)
        #expect(layout.leaves[0].view === view)
        #expect(layout.leaves[0].frame == bounds)
        #expect(layout.dividers.isEmpty)
    }

    @Test func horizontalSplitProducesContiguousPanesAndDivider() throws {
        let (tree, left, right) = try SplitTreeTests.makeHorizontalSplit()
        let bounds = CGRect(x: 0, y: 0, width: 801, height: 600)

        let layout = SplitTreeLayout.compute(for: tree.root, in: bounds)
        #expect(layout.leaves.count == 2)
        #expect(layout.dividers.count == 1)

        let leftLeaf = try #require(layout.leaves.first { $0.view === left })
        let rightLeaf = try #require(layout.leaves.first { $0.view === right })
        let divider = layout.dividers[0]

        #expect(leftLeaf.frame == CGRect(x: 0, y: 0, width: 400, height: 600))
        #expect(divider.visibleFrame == CGRect(x: 400, y: 0, width: 1, height: 600))
        #expect(rightLeaf.frame == CGRect(x: 401, y: 0, width: 400, height: 600))
        #expect(divider.hitFrame == CGRect(x: 397, y: 0, width: 7, height: 600))
        #expect(divider.direction == .horizontal)
        #expect(divider.path == SplitDividerPath(steps: []))
    }

    @Test func nestedVerticalAndHorizontalSplitProducesUniqueDividerPaths() throws {
        let v1 = MockView()
        let v2 = MockView()
        let v3 = MockView()
        var tree = SplitTree<MockView>(view: v1)
        tree = try tree.inserting(view: v2, at: v1, direction: .right)
        tree = try tree.inserting(view: v3, at: v2, direction: .down)
        let bounds = CGRect(x: 0, y: 0, width: 801, height: 601)

        let layout = SplitTreeLayout.compute(for: tree.root, in: bounds)
        #expect(layout.leaves.count == 3)
        #expect(layout.dividers.count == 2)
        #expect(Set(layout.dividers.map(\.path)).count == 2)

        let topRight = try #require(layout.leaves.first { $0.view === v2 })
        let bottomRight = try #require(layout.leaves.first { $0.view === v3 })
        #expect(topRight.frame == CGRect(x: 401, y: 0, width: 400, height: 300))
        #expect(bottomRight.frame == CGRect(x: 401, y: 301, width: 400, height: 300))
    }

    @Test func clampedRatioEnforcesMinimumPaneExtent() {
        let bounds = CGRect(x: 100, y: 50, width: 200, height: 100)
        #expect(SplitTreeLayout<MockView>.clampedRatio(
            for: CGPoint(x: 0, y: 80), in: bounds, direction: .horizontal
        ) == 10.0 / 200.0)
        #expect(SplitTreeLayout<MockView>.clampedRatio(
            for: CGPoint(x: 400, y: 80), in: bounds, direction: .horizontal
        ) == 190.0 / 200.0)
        #expect(SplitTreeLayout<MockView>.clampedRatio(
            for: CGPoint(x: 150, y: 75), in: bounds, direction: .vertical
        ) == 25.0 / 100.0)
        #expect(SplitTreeLayout<MockView>.clampedRatio(
            for: CGPoint(x: 5, y: 5), in: CGRect(x: 0, y: 0, width: 20, height: 20), direction: .horizontal
        ) == nil)
    }

    // MARK: - NativeSplitTreeContainerView Reuse & Lifecycle

    @Test func splitCloseSwapAndZoomReuseLeafHostsWithoutDetachingSurfaces() throws {
        let native = try #require((NSApp.delegate as? AppDelegate)?.ghostty.app)
        let app = try #require((NSApp.delegate as? AppDelegate)?.ghostty)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"

        let surfaceA = Ghostty.SurfaceView(native, baseConfig: config)
        let surfaceB = Ghostty.SurfaceView(native, baseConfig: config)

        let window = NSWindow(
            contentRect: CGRect(x: 0, y: 0, width: 801, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        defer { window.close() }

        let container = NativeSplitTreeContainerView(frame: CGRect(x: 0, y: 0, width: 801, height: 600))
        window.contentView = container
        defer { container.dismantle() }

        func apply(_ tree: SplitTree<Ghostty.SurfaceView>, lease: SurfacePresentationLease) {
            for surface in tree {
                surface.presentation.authorize(lease)
            }
            container.update(
                tree: tree,
                dividerColor: .separatorColor,
                action: { _ in },
                onEqualize: { _ in },
                makeLeafView: { surfaceView, isSplit in
                    AnyView(
                        TerminalSplitLeaf(
                            surfaceView: surfaceView,
                            presentationLease: lease,
                            isSplit: isSplit,
                            action: { _ in }
                        )
                        .environmentObject(app)
                    )
                }
            )
        }

        // 1. Single pane A
        let lease1 = SurfacePresentationLease()
        let singleTree = SplitTree<Ghostty.SurfaceView>(view: surfaceA)
        apply(singleTree, lease: lease1)

        let hostA = try #require(container.leafHosts[surfaceA.id])
        let scrollViewA = try #require(enclosingScrollView(of: surfaceA))
        #expect(surfaceA.window === window)
        #expect(hostA.frame == CGRect(x: 0, y: 0, width: 801, height: 600))
        #expect(surfaceA.bounds.width > 700 && surfaceA.bounds.height > 500)
        #expect(container.dividerViews.isEmpty)

        // 2. Split right with B: A's host and SurfaceScrollView must be reused in place.
        let lease2 = SurfacePresentationLease()
        let splitTree = try singleTree.inserting(view: surfaceB, at: surfaceA, direction: .right)
        apply(splitTree, lease: lease2)

        #expect(container.leafHosts[surfaceA.id] === hostA)
        #expect(enclosingScrollView(of: surfaceA) === scrollViewA)
        #expect(surfaceA.window === window)
        #expect(hostA.frame == CGRect(x: 0, y: 0, width: 400, height: 600))
        #expect(surfaceA.bounds.width > 300 && surfaceA.bounds.height > 500)

        let hostB = try #require(container.leafHosts[surfaceB.id])
        let scrollViewB = try #require(enclosingScrollView(of: surfaceB))
        #expect(surfaceB.window === window)
        #expect(hostB.frame == CGRect(x: 401, y: 0, width: 400, height: 600))
        #expect(surfaceB.bounds.width > 300 && surfaceB.bounds.height > 500)
        #expect(container.dividerViews.count == 1)

        // 3. Swap A and B: both hosts and scroll views are reused, frames swap.
        let lease3 = SurfacePresentationLease()
        let swappedRoot: SplitTree<Ghostty.SurfaceView>.Node = .split(.init(
            direction: .horizontal,
            ratio: 0.5,
            left: .leaf(view: surfaceB),
            right: .leaf(view: surfaceA)
        ))
        let swappedTree = SplitTree<Ghostty.SurfaceView>(root: swappedRoot, zoomed: nil)
        apply(swappedTree, lease: lease3)

        #expect(container.leafHosts[surfaceA.id] === hostA)
        #expect(container.leafHosts[surfaceB.id] === hostB)
        #expect(enclosingScrollView(of: surfaceA) === scrollViewA)
        #expect(enclosingScrollView(of: surfaceB) === scrollViewB)
        #expect(hostB.frame == CGRect(x: 0, y: 0, width: 400, height: 600))
        #expect(hostA.frame == CGRect(x: 401, y: 0, width: 400, height: 600))

        // 4. Zoom A: A fills bounds, B stays mounted (hidden) with non-empty frame.
        let lease4 = SurfacePresentationLease()
        let zoomedTree = SplitTree<Ghostty.SurfaceView>(root: swappedRoot, zoomed: .leaf(view: surfaceA))
        apply(zoomedTree, lease: lease4)

        #expect(container.leafHosts[surfaceA.id] === hostA)
        #expect(container.leafHosts[surfaceB.id] === hostB)
        #expect(!hostA.isHidden)
        #expect(hostA.frame == CGRect(x: 0, y: 0, width: 801, height: 600))
        #expect(hostB.isHidden)
        #expect(!hostB.frame.isEmpty)
        #expect(container.dividerViews.isEmpty)

        // 5. Unzoom: both hosts reused and restored.
        let lease5 = SurfacePresentationLease()
        apply(swappedTree, lease: lease5)

        #expect(container.leafHosts[surfaceA.id] === hostA)
        #expect(container.leafHosts[surfaceB.id] === hostB)
        #expect(!hostA.isHidden)
        #expect(!hostB.isHidden)
        #expect(container.dividerViews.count == 1)

        // 6. Close B: B evicted, A reused and fills bounds.
        let lease6 = SurfacePresentationLease()
        apply(singleTree, lease: lease6)

        #expect(container.leafHosts[surfaceB.id] == nil)
        #expect(container.leafHosts[surfaceA.id] === hostA)
        #expect(enclosingScrollView(of: surfaceA) === scrollViewA)
        #expect(hostA.frame == CGRect(x: 0, y: 0, width: 801, height: 600))
        #expect(container.dividerViews.isEmpty)
    }

    @Test func dividerDragAndDoubleClickEmitExpectedSplitOperations() throws {
        let native = try #require((NSApp.delegate as? AppDelegate)?.ghostty.app)
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"

        let surfaceA = Ghostty.SurfaceView(native, baseConfig: config)
        let surfaceB = Ghostty.SurfaceView(native, baseConfig: config)
        let tree = try SplitTree<Ghostty.SurfaceView>(view: surfaceA)
            .inserting(view: surfaceB, at: surfaceA, direction: .right)

        let container = NativeSplitTreeContainerView(frame: CGRect(x: 0, y: 0, width: 800, height: 600))
        defer { container.dismantle() }

        var events: [String] = []
        var lastRatio: Double?
        var equalizedCount = 0

        container.update(
            tree: tree,
            dividerColor: .separatorColor,
            action: { operation in
                switch operation {
                case .resizeBegan:
                    events.append("began")
                case .resize(let resize):
                    events.append("resize")
                    lastRatio = resize.ratio
                case .resizeEnded:
                    events.append("ended")
                case .drop:
                    events.append("drop")
                }
            },
            onEqualize: { _ in
                equalizedCount += 1
            },
            makeLeafView: { _, _ in
                AnyView(EmptyView())
            }
        )

        let divider = try #require(container.dividerViews[SplitDividerPath(steps: [])])
        // Hit-testing on the divider itself (in container superview coordinates) must return the divider,
        // while points away from the divider (including 2 * divider.minX) must pass through to leaves.
        let centerHit = container.hitTest(CGPoint(x: divider.frame.midX, y: divider.frame.midY))
        #expect(centerHit === divider)
        let phantomDoubleOffsetHit = container.hitTest(CGPoint(x: min(container.bounds.maxX - 1, divider.frame.minX * 2 + 2), y: divider.frame.midY))
        #expect(phantomDoubleOffsetHit !== divider)

        divider.simulateDrag(to: CGPoint(x: 200, y: 300), ended: false)
        divider.simulateDrag(to: CGPoint(x: 600, y: 300), ended: true)
        divider.simulateDoubleClick()

        #expect(events == ["began", "resize", "resize", "ended"])
        #expect(lastRatio == 0.75)
        #expect(equalizedCount == 1)

        // After updating the tree to a new ratio, hit-testing must track the moved divider frame.
        let resizedTree = try tree.replacing(node: divider.node, with: divider.node.resizing(to: 0.3))
        container.update(
            tree: resizedTree,
            dividerColor: .separatorColor,
            action: { _ in },
            onEqualize: { _ in },
            makeLeafView: { _, _ in AnyView(EmptyView()) }
        )
        let movedDivider = try #require(container.dividerViews[SplitDividerPath(steps: [])])
        #expect(container.hitTest(CGPoint(x: movedDivider.frame.midX, y: movedDivider.frame.midY)) === movedDivider)
        #expect(container.hitTest(CGPoint(x: movedDivider.frame.minX * 2 + 2, y: movedDivider.frame.midY)) !== movedDivider)

        // While dragging a divider, ratio-only tree updates must update AppKit frames
        // without replacing leaf NSHostingView rootViews on every mouseDragged tick.
        let baselineRootUpdates = container.leafRootViewUpdateCount
        movedDivider.simulateDrag(to: CGPoint(x: 480, y: 300), ended: false)
        let midDragTree = try resizedTree.replacing(node: movedDivider.node.resizing(to: 0.3), with: movedDivider.node.resizing(to: 0.6))
        container.update(
            tree: midDragTree,
            dividerColor: .separatorColor,
            action: { _ in },
            onEqualize: { _ in },
            makeLeafView: { _, _ in AnyView(EmptyView()) }
        )
        #expect(container.leafRootViewUpdateCount == baselineRootUpdates)
        movedDivider.finishResizeIfNeeded()
    }

    @Test func resizeOverlayProjectsLiveGridSizeDuringDeferredDrag() {
        let committed = ghostty_surface_size_s(
            columns: 95,
            rows: 67,
            width_px: 1920,
            height_px: 2030,
            cell_width_px: 20,
            cell_height_px: 30
        )
        // Matching backing size returns committed dimensions unchanged.
        let exact = Ghostty.SurfaceResizeOverlay.displayedGridSize(
            backingSize: CGSize(width: 1920, height: 2030),
            committed: committed
        )
        #expect(exact.columns == 95)
        #expect(exact.rows == 67)

        // Growing width by 200px (10 cells) while preserving the 20px horizontal padding
        // projects 105 x 67 even before the PTY commits the resize.
        let wider = Ghostty.SurfaceResizeOverlay.displayedGridSize(
            backingSize: CGSize(width: 2120, height: 2030),
            committed: committed
        )
        #expect(wider.columns == 105)
        #expect(wider.rows == 67)
    }

    private func enclosingScrollView(of view: NSView) -> SurfaceScrollView? {
        var current = view.superview
        while let candidate = current {
            if let scrollView = candidate as? SurfaceScrollView {
                return scrollView
            }
            current = candidate.superview
        }
        return nil
    }
}
