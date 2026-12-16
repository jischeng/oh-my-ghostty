import CoreGraphics
import Foundation

// MARK: - Block Flavor & Options

/// Supported block flavors in a floating Layer's `OMGBlockTree` (Section 12.1).
enum OMGBlockFlavor: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case terminal = "omg.terminal"
    case editor = "omg.editor"
    case viewer = "omg.viewer"
    case widget = "omg.widget"
}

/// Wire and runtime representation of a single leaf block inside `OMGBlockTree`.
struct OMGBlockLeaf: Codable, Equatable, Identifiable, Sendable {
    var id: UUID
    var flavor: OMGBlockFlavor
    var label: String?
    var options: [String: OMGControlJSON]?

    init(
        id: UUID = UUID(),
        flavor: OMGBlockFlavor,
        label: String? = nil,
        options: [String: OMGControlJSON]? = nil
    ) {
        self.id = id
        self.flavor = flavor
        self.label = label
        self.options = options
    }

    enum CodingKeys: String, CodingKey {
        case id
        case flavor
        case label
        case options
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
        self.flavor = try container.decode(OMGBlockFlavor.self, forKey: .flavor)
        self.label = try container.decodeIfPresent(String.self, forKey: .label)
        self.options = try container.decodeIfPresent([String: OMGControlJSON].self, forKey: .options)
    }

    /// True when this terminal block is backed by a persistent `omgd` session.
    /// Aligned with `control-protocol`: `options.session` is `"persistent"|"omgd"|"attach"`
    /// or `options.session_id` is a non-empty string.
    var isOmgdSession: Bool {
        guard flavor == .terminal else { return false }
        guard let options else { return false }
        if case .string(let mode) = options["session"] {
            let normalized = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalized == "persistent" || normalized == "omgd" || normalized == "attach" {
                return true
            }
        }
        if case .string(let sessionID) = options["session_id"],
           !sessionID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        return false
    }

    /// True when this block is a local non-`omgd` exec terminal.
    var isNonOmgdTerminal: Bool {
        flavor == .terminal && !isOmgdSession
    }

    /// Explicit `omgd` session identifier if present in `options.session_id`.
    var sessionID: String? {
        guard let options,
              case .string(let raw) = options["session_id"] else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Exit policy for terminal blocks (`"on_completion"` by default, or `"keep"`).
    var closesOnProcessExit: Bool {
        guard flavor == .terminal else { return false }
        if let options, case .string(let exitPolicy) = options["exit"] {
            let normalized = exitPolicy.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return normalized != "keep" && normalized != "stay" && normalized != "never"
        }
        return true
    }

    /// Decodes declarative `InspectorNode` content for `omg.widget` blocks when present.
    func widgetContentNode() throws -> InspectorNode? {
        guard flavor == .widget,
              let options,
              let contentJSON = options["content"] else {
            return nil
        }
        let data = try JSONEncoder().encode(contentJSON)
        return try JSONDecoder().decode(InspectorNode.self, from: data)
    }

    /// Action callback name for `omg.widget` blocks (`options.on_action`).
    var widgetOnAction: String? {
        guard flavor == .widget,
              let options,
              case .string(let action) = options["on_action"] else {
            return nil
        }
        let trimmed = action.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// File path for `omg.editor` / `omg.viewer` blocks (`options.path`).
    var documentPath: String? {
        guard let options,
              case .string(let path) = options["path"] else {
            return nil
        }
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

// MARK: - BlockTreeNode (internally tagged by `"kind"`)

/// Fork-owned layout tree node for floating Layers.
/// Does NOT use `SplitTree<Ghostty.SurfaceView>` so pure widget layers need zero PTY.
indirect enum OMGBlockTreeNode: Codable, Equatable, Sendable {
    case block(OMGBlockLeaf)
    case horizontal(ratio: Double, first: OMGBlockTreeNode, second: OMGBlockTreeNode)
    case vertical(ratio: Double, first: OMGBlockTreeNode, second: OMGBlockTreeNode)

    private enum CodingKeys: String, CodingKey {
        case kind
        case id
        case flavor
        case label
        case options
        case ratio
        case first
        case second
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "block":
            let id = try container.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
            let flavor = try container.decode(OMGBlockFlavor.self, forKey: .flavor)
            let label = try container.decodeIfPresent(String.self, forKey: .label)
            let options = try container.decodeIfPresent([String: OMGControlJSON].self, forKey: .options)
            self = .block(OMGBlockLeaf(id: id, flavor: flavor, label: label, options: options))
        case "horizontal":
            let ratio = try container.decode(Double.self, forKey: .ratio)
            let first = try container.decode(OMGBlockTreeNode.self, forKey: .first)
            let second = try container.decode(OMGBlockTreeNode.self, forKey: .second)
            self = .horizontal(ratio: ratio, first: first, second: second)
        case "vertical":
            let ratio = try container.decode(Double.self, forKey: .ratio)
            let first = try container.decode(OMGBlockTreeNode.self, forKey: .first)
            let second = try container.decode(OMGBlockTreeNode.self, forKey: .second)
            self = .vertical(ratio: ratio, first: first, second: second)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown BlockTreeNode kind `\(kind)`"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .block(let leaf):
            try container.encode("block", forKey: .kind)
            try container.encode(leaf.id, forKey: .id)
            try container.encode(leaf.flavor, forKey: .flavor)
            try container.encodeIfPresent(leaf.label, forKey: .label)
            try container.encodeIfPresent(leaf.options, forKey: .options)
        case .horizontal(let ratio, let first, let second):
            try container.encode("horizontal", forKey: .kind)
            try container.encode(ratio, forKey: .ratio)
            try container.encode(first, forKey: .first)
            try container.encode(second, forKey: .second)
        case .vertical(let ratio, let first, let second):
            try container.encode("vertical", forKey: .kind)
            try container.encode(ratio, forKey: .ratio)
            try container.encode(first, forKey: .first)
            try container.encode(second, forKey: .second)
        }
    }

    var leaves: [OMGBlockLeaf] {
        switch self {
        case .block(let leaf):
            return [leaf]
        case .horizontal(_, let first, let second), .vertical(_, let first, let second):
            return first.leaves + second.leaves
        }
    }

    func removing(blockID: UUID) -> OMGBlockTreeNode? {
        switch self {
        case .block(let leaf):
            return leaf.id == blockID ? nil : self
        case .horizontal(let ratio, let first, let second):
            let nextFirst = first.removing(blockID: blockID)
            let nextSecond = second.removing(blockID: blockID)
            switch (nextFirst, nextSecond) {
            case (nil, nil): return nil
            case (let remaining?, nil): return remaining
            case (nil, let remaining?): return remaining
            case (let lhs?, let rhs?): return .horizontal(ratio: ratio, first: lhs, second: rhs)
            }
        case .vertical(let ratio, let first, let second):
            let nextFirst = first.removing(blockID: blockID)
            let nextSecond = second.removing(blockID: blockID)
            switch (nextFirst, nextSecond) {
            case (nil, nil): return nil
            case (let remaining?, nil): return remaining
            case (nil, let remaining?): return remaining
            case (let lhs?, let rhs?): return .vertical(ratio: ratio, first: lhs, second: rhs)
            }
        }
    }

    func computeRects(in bounds: CGRect, into output: inout [UUID: CGRect]) {
        switch self {
        case .block(let leaf):
            output[leaf.id] = bounds
        case .horizontal(let ratio, let first, let second):
            let clamped = min(max(ratio, 0.05), 0.95)
            let firstWidth = bounds.width * clamped
            let firstRect = CGRect(x: bounds.minX, y: bounds.minY, width: firstWidth, height: bounds.height)
            let secondRect = CGRect(
                x: bounds.minX + firstWidth,
                y: bounds.minY,
                width: max(0, bounds.width - firstWidth),
                height: bounds.height
            )
            first.computeRects(in: firstRect, into: &output)
            second.computeRects(in: secondRect, into: &output)
        case .vertical(let ratio, let first, let second):
            let clamped = min(max(ratio, 0.05), 0.95)
            let firstHeight = bounds.height * clamped
            let firstRect = CGRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: firstHeight)
            let secondRect = CGRect(
                x: bounds.minX,
                y: bounds.minY + firstHeight,
                width: bounds.width,
                height: max(0, bounds.height - firstHeight)
            )
            first.computeRects(in: firstRect, into: &output)
            second.computeRects(in: secondRect, into: &output)
        }
    }

    mutating func remapBlockIDs(using mapping: inout [String: String]) {
        switch self {
        case .block(var leaf):
            let oldKey = leaf.id.uuidString
            let newIDString = mapping[oldKey] ?? UUID().uuidString
            mapping[oldKey] = newIDString
            if let parsed = UUID(uuidString: newIDString) {
                leaf.id = parsed
            }
            self = .block(leaf)
        case .horizontal(let ratio, var first, var second):
            first.remapBlockIDs(using: &mapping)
            second.remapBlockIDs(using: &mapping)
            self = .horizontal(ratio: ratio, first: first, second: second)
        case .vertical(let ratio, var first, var second):
            first.remapBlockIDs(using: &mapping)
            second.remapBlockIDs(using: &mapping)
            self = .vertical(ratio: ratio, first: first, second: second)
        }
    }

    mutating func applyRuntimeQuitReplacements(_ replacements: [UUID: SessionRuntimeQuitReplacement]) {
        switch self {
        case .block(var leaf):
            if let replacement = replacements[leaf.id] {
                leaf.id = replacement.pane
                var opts = leaf.options ?? [:]
                opts["session"] = .string("omgd")
                opts["session_id"] = .string(replacement.pane.uuidString)
                leaf.options = opts
            }
            self = .block(leaf)
        case .horizontal(let ratio, var first, var second):
            first.applyRuntimeQuitReplacements(replacements)
            second.applyRuntimeQuitReplacements(replacements)
            self = .horizontal(ratio: ratio, first: first, second: second)
        case .vertical(let ratio, var first, var second):
            first.applyRuntimeQuitReplacements(replacements)
            second.applyRuntimeQuitReplacements(replacements)
            self = .vertical(ratio: ratio, first: first, second: second)
        }
    }
}

// MARK: - BlockTree Validation & Navigation

enum OMGBlockTreeValidationError: Error, Equatable, LocalizedError, Sendable {
    case blockLimitExceeded(limit: Int)
    case invalidRatio(Double)
    case duplicateBlockID(UUID)
    case invalidWidgetContent(String)

    var errorDescription: String? {
        switch self {
        case .blockLimitExceeded(let limit):
            return "Layer layout exceeds maximum of \(limit) blocks"
        case .invalidRatio(let value):
            return "BlockTree split ratio \(value) must be finite and strictly inside (0, 1)"
        case .duplicateBlockID(let id):
            return "Duplicate block ID `\(id.uuidString)` in BlockTree"
        case .invalidWidgetContent(let reason):
            return "Invalid omg.widget content: \(reason)"
        }
    }
}

/// Focus navigation direction within a Layer's `OMGBlockTree`.
enum OMGBlockFocusDirection: Equatable, Sendable {
    case up
    case down
    case left
    case right
    case next
    case previous
}

/// Validated wrapper around `OMGBlockTreeNode` enforcing the 8-block limit
/// and providing spatial rect computation and focus-trap navigation.
struct OMGBlockTree: Codable, Equatable, Sendable {
    static let maximumBlocks = 8

    var root: OMGBlockTreeNode

    init(root: OMGBlockTreeNode) {
        self.root = root
    }

    var leaves: [OMGBlockLeaf] { root.leaves }
    var blockCount: Int { leaves.count }
    var hasTerminalBlock: Bool { leaves.contains { $0.flavor == .terminal } }
    var hasNonOmgdTerminalBlock: Bool { leaves.contains { $0.isNonOmgdTerminal } }
    var hasOmgdTerminalBlock: Bool { leaves.contains { $0.isOmgdSession } }

    func leaf(id: UUID) -> OMGBlockLeaf? {
        leaves.first { $0.id == id }
    }

    func contains(blockID: UUID) -> Bool {
        leaves.contains { $0.id == blockID }
    }

    /// Validates block count (1...8), split ratios (0 < ratio < 1), unique IDs,
    /// and declarative `InspectorNode` payloads for `omg.widget` leaves.
    func validate() throws {
        var count = 0
        var seenIDs: Set<UUID> = []
        try validateNode(root, count: &count, seenIDs: &seenIDs)
    }

    private func validateNode(
        _ node: OMGBlockTreeNode,
        count: inout Int,
        seenIDs: inout Set<UUID>
    ) throws {
        switch node {
        case .block(let leaf):
            count += 1
            if count > Self.maximumBlocks {
                throw OMGBlockTreeValidationError.blockLimitExceeded(limit: Self.maximumBlocks)
            }
            if !seenIDs.insert(leaf.id).inserted {
                throw OMGBlockTreeValidationError.duplicateBlockID(leaf.id)
            }
            if leaf.flavor == .widget {
                do {
                    if let widgetNode = try leaf.widgetContentNode() {
                        try widgetNode.validate()
                    }
                } catch {
                    throw OMGBlockTreeValidationError.invalidWidgetContent(error.localizedDescription)
                }
            }
        case .horizontal(let ratio, let first, let second),
             .vertical(let ratio, let first, let second):
            guard ratio.isFinite, ratio > 0.0, ratio < 1.0 else {
                throw OMGBlockTreeValidationError.invalidRatio(ratio)
            }
            try validateNode(first, count: &count, seenIDs: &seenIDs)
            try validateNode(second, count: &count, seenIDs: &seenIDs)
        }
    }

    func removing(blockID: UUID) -> OMGBlockTree? {
        guard let nextRoot = root.removing(blockID: blockID) else { return nil }
        return OMGBlockTree(root: nextRoot)
    }

    func rects(in bounds: CGRect) -> [UUID: CGRect] {
        var output: [UUID: CGRect] = [:]
        root.computeRects(in: bounds, into: &output)
        return output
    }

    /// Navigates focus strictly inside this `OMGBlockTree` (focus trap).
    /// Returns `nil` when no candidate exists in the requested direction so focus
    /// never leaks out to the Base `SplitTree`.
    func focusTarget(
        for direction: OMGBlockFocusDirection,
        from blockID: UUID,
        in bounds: CGRect = CGRect(x: 0, y: 0, width: 1_000, height: 1_000)
    ) -> UUID? {
        let allLeaves = leaves
        guard allLeaves.count > 1,
              let currentIndex = allLeaves.firstIndex(where: { $0.id == blockID }) else {
            return nil
        }

        switch direction {
        case .next:
            return allLeaves[(currentIndex + 1) % allLeaves.count].id
        case .previous:
            return allLeaves[(currentIndex - 1 + allLeaves.count) % allLeaves.count].id
        case .left, .right, .up, .down:
            let layoutRects = rects(in: bounds)
            guard let sourceRect = layoutRects[blockID] else { return nil }
            let sourceCenter = CGPoint(x: sourceRect.midX, y: sourceRect.midY)

            var bestCandidate: (id: UUID, distance: CGFloat)?
            let epsilon: CGFloat = 0.5

            for leaf in allLeaves where leaf.id != blockID {
                guard let candidateRect = layoutRects[leaf.id] else { continue }
                let candidateCenter = CGPoint(x: candidateRect.midX, y: candidateRect.midY)

                let inDirection: Bool = switch direction {
                case .left:
                    candidateRect.maxX <= sourceRect.minX + epsilon
                case .right:
                    candidateRect.minX >= sourceRect.maxX - epsilon
                case .up:
                    candidateRect.maxY <= sourceRect.minY + epsilon
                case .down:
                    candidateRect.minY >= sourceRect.maxY - epsilon
                case .next, .previous:
                    false
                }
                guard inDirection else { continue }

                // Prefer candidates that overlap along the perpendicular axis, then closest center.
                let dx = candidateCenter.x - sourceCenter.x
                let dy = candidateCenter.y - sourceCenter.y
                let perpendicularPenalty: CGFloat
                switch direction {
                case .left, .right:
                    let overlapsY = candidateRect.minY < sourceRect.maxY && candidateRect.maxY > sourceRect.minY
                    perpendicularPenalty = overlapsY ? 0 : 10_000
                case .up, .down:
                    let overlapsX = candidateRect.minX < sourceRect.maxX && candidateRect.maxX > sourceRect.minX
                    perpendicularPenalty = overlapsX ? 0 : 10_000
                case .next, .previous:
                    perpendicularPenalty = 0
                }
                let distance = perpendicularPenalty + hypot(dx, dy)
                if bestCandidate == nil || distance < bestCandidate!.distance {
                    bestCandidate = (leaf.id, distance)
                }
            }
            return bestCandidate?.id
        }
    }

    mutating func remapBlockIDs(using mapping: inout [String: String]) {
        root.remapBlockIDs(using: &mapping)
    }

    mutating func applyRuntimeQuitReplacements(_ replacements: [UUID: SessionRuntimeQuitReplacement]) {
        root.applyRuntimeQuitReplacements(replacements)
    }
}
