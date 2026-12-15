import AppKit

final class GitGraphCellView: NSView {
    static let nodeDiameter: CGFloat = 7
    static let lineWidth: CGFloat = 1.6

    private static let palette: [NSColor] = [
        .systemBlue,
        .systemGreen,
        .systemOrange,
        .systemPurple,
        .systemPink,
        .systemTeal,
        .systemRed,
        .systemIndigo,
    ]

    private var row: GitGraphRow?
    private(set) var isHead = false
    enum Section { case commit, expandedCommit, continuation, expansionEnd }
    private(set) var section = Section.commit
    private var column: GitGraphColumnLayout?

    override var isFlipped: Bool {
        true
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: column?.width ?? 10, height: NSView.noIntrinsicMetric)
    }

    func configure(row: GitGraphRow, isHead: Bool = false, layout: GitGraphColumnLayout? = nil, section: Section = .commit) {
        self.row = row
        self.isHead = isHead
        self.section = section
        column = layout ?? GitGraphColumnLayout(row: row)
        invalidateIntrinsicContentSize()
        needsDisplay = true
        if row.isRemoteOnly {
            toolTip = GitL10n.format("Fetched from remote, not yet merged · {0}", String(describing: row.commitID.shortSHA))
        } else {
            toolTip = isHead ? GitL10n.format("Current HEAD · {0}", String(describing: row.commitID.shortSHA)) : row.commitID.shortSHA
        }
        setAccessibilityLabel(toolTip)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let row else { return }

        NSGraphicsContext.current?.cgContext.setShouldAntialias(true)

        if section == .commit {
            for segment in row.segments { draw(segment) }
            drawNode(row)
            return
        }
        // Keep the current lane and all passing lanes vertical through the
        // expanded block. Forks and lane compaction happen only at its end.
        let ending = section == .expansionEnd
        let bendY = ending ? max(0, bounds.height - 10) : bounds.height
        for segment in row.segments where segment.kind == .passthrough {
            let top = point(for: segment.from)
            let middleX = column?.middleX(lane: segment.from.lane, row: row) ?? top.x
            var points = [top]
            if section == .expandedCommit { points.append(NSPoint(x: middleX, y: min(GitHistoryRowMetrics.contentAxisY, bounds.midY))) }
            points.append(NSPoint(x: middleX, y: bendY))
            if ending { points.append(point(for: segment.to)) }
            stroke(points, colorIndex: segment.colorIndex)
        }
        let outgoingParents = row.segments.filter {
            if case .parent = $0.kind, case .bottom = $0.to { return true }
            return false
        }
        if !outgoingParents.isEmpty {
            let start = point(for: section == .expandedCommit ? .node(lane: row.nodeLane) : .top(lane: row.nodeLane))
            let bend = NSPoint(x: start.x, y: bendY)
            stroke([start, bend], colorIndex: row.nodeColorIndex)
            if ending {
                for segment in outgoingParents {
                    stroke([bend, point(for: segment.to)], colorIndex: segment.colorIndex)
                }
            }
        }
        if section == .expandedCommit {
            for segment in row.segments {
                switch (segment.kind, segment.to) {
                case (.incoming, _), (.parent, .node):
                    draw(segment)
                default:
                    break
                }
            }
            drawNode(row)
        }
    }

    private func stroke(_ points: [NSPoint], colorIndex: Int) {
        guard let first = points.first else { return }
        let path = NSBezierPath()
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        path.lineWidth = Self.lineWidth
        path.move(to: first)
        var previous = first
        for point in points.dropFirst() {
            if point.x == previous.x {
                path.line(to: point)
            } else {
                // Git Graph's cubic: control points pulled 0.8 row-heights
                // toward each endpoint give a smooth branch curve.
                let pull = min(abs(point.y - previous.y) * 0.8, 18)
                path.curve(to: point,
                           controlPoint1: NSPoint(x: previous.x, y: previous.y + (point.y > previous.y ? pull : -pull)),
                           controlPoint2: NSPoint(x: point.x, y: point.y + (point.y > previous.y ? -pull : pull)))
            }
            previous = point
        }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        if let row, section == .commit || section == .expandedCommit {
            // Mask only the actual node disk, never move the path endpoints.
            // Row-boundary endpoints often share the node's x coordinate but
            // must stay at y=0/height to connect with adjacent cells. This also
            // masks curves and the entire HEAD halo without leaving line stubs.
            let center = point(for: .node(lane: row.nodeLane))
            let radius = Self.nodeDiameter / 2 + (isHead ? 3.3 : 0)
            let mask = NSBezierPath(rect: bounds.insetBy(dx: -Self.lineWidth, dy: -Self.lineWidth))
            mask.appendOval(in: NSRect(x: center.x - radius, y: center.y - radius,
                                      width: radius * 2, height: radius * 2))
            mask.windingRule = .evenOdd
            mask.addClip()
        }
        color(for: colorIndex).setStroke()
        path.stroke()
    }

    private func draw(_ segment: GitGraphSegment) {
        guard let row, let column else { return }
        let start = point(for: segment.from)
        let end = point(for: segment.to)
        var points = [start]
        switch segment.kind {
        case .incoming:
            points.append(NSPoint(x: start.x, y: max(start.y, end.y - 12)))
        case .parent:
            // Complete the lane change near the node, then continue vertically.
            points.append(NSPoint(x: end.x, y: min(end.y, start.y + 16)))
        case .passthrough:
            let x = column.middleX(lane: segment.from.lane, row: row)
            points.append(NSPoint(x: x, y: min(GitHistoryRowMetrics.contentAxisY, bounds.midY)))
            points.append(NSPoint(x: x, y: max(bounds.midY, bounds.height - 12)))
        }
        points.append(end)
        stroke(points, colorIndex: segment.colorIndex)
    }

    private func drawNode(_ row: GitGraphRow) {
        let center = point(for: .node(lane: row.nodeLane))
        let diameter = Self.nodeDiameter
        let radius = diameter / 2
        let rect = NSRect(
            x: center.x - radius,
            y: center.y - radius,
            width: diameter,
            height: diameter
        )

        if row.isRemoteOnly {
            // Fetched to a remote-tracking ref but not yet reachable from any
            // local branch (git rev-list --remotes --not --branches): hollow.
            NSColor.controlBackgroundColor.setFill()
            NSBezierPath(ovalIn: rect).fill()
            color(for: row.nodeColorIndex).setStroke()
            let ring = NSBezierPath(ovalIn: rect)
            ring.lineWidth = Self.lineWidth
            ring.stroke()
        } else {
            color(for: row.nodeColorIndex).setFill()
            NSBezierPath(ovalIn: rect).fill()
        }

        NSColor.controlBackgroundColor.withAlphaComponent(0.85).setStroke()
        let outline = NSBezierPath(ovalIn: rect.insetBy(dx: -0.5, dy: -0.5))
        outline.lineWidth = 1
        outline.stroke()
        if isHead {
            // A bright ring makes the checked-out commit findable at a glance.
            // It borrows the lane colour so the HEAD marker never disagrees
            // with the line running through it.
            color(for: row.nodeColorIndex).setStroke()
            let ring = NSBezierPath(ovalIn: rect.insetBy(dx: -2.5, dy: -2.5))
            ring.lineWidth = 1.6
            ring.stroke()
            NSColor.controlBackgroundColor.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 2, dy: 2)).fill()
        }
    }

    private func point(for graphPoint: GitGraphPoint) -> NSPoint {
        guard let row, let column else { return .zero }
        let x: CGFloat
        switch graphPoint {
        case .node(let lane): x = column.middleX(lane: lane, row: row)
        case .top(let lane):
            x = section == .continuation || section == .expansionEnd
                ? column.middleX(lane: lane, row: row)
                : column.edgeX(lane: lane, count: row.topLanes.count)
        case .bottom(let lane):
            x = section == .expandedCommit || section == .continuation
                ? column.middleX(lane: lane, row: row)
                : column.edgeX(lane: lane, count: row.bottomLanes.count)
        }
        let y: CGFloat
        switch graphPoint {
        case .top:
            y = bounds.minY
        case .node:
            y = min(GitHistoryRowMetrics.contentAxisY, bounds.midY)
        case .bottom:
            y = bounds.maxY
        }
        return NSPoint(x: x, y: y)
    }

    private func color(for index: Int) -> NSColor {
        Self.palette[abs(index) % Self.palette.count]
    }
}
