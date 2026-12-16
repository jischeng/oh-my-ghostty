import CoreGraphics
import Foundation

// MARK: - Layer Bounds & Policies (aligned with control-protocol Phase 4)

/// Normalized `[x, y, w, h]` bounds relative to `centerHost.bounds` (`[0, 1]`).
/// Encodes and decodes as a 4-element JSON array matching `control-protocol::LayerBounds`.
struct TabLayerBounds: Codable, Equatable, Hashable, Sendable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double

    init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    init(array: [Double]) throws {
        guard array.count == 4 else {
            throw OMGControlError.invalidParams("Layer bounds must be a 4-element array [x, y, w, h]")
        }
        self.x = array[0]
        self.y = array[1]
        self.width = array[2]
        self.height = array[3]
        try validate()
    }

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var values: [Double] = []
        values.reserveCapacity(4)
        while !container.isAtEnd {
            values.append(try container.decode(Double.self))
        }
        guard values.count == 4 else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Layer bounds must have 4 numbers [x, y, w, h]")
            )
        }
        self.x = values[0]
        self.y = values[1]
        self.width = values[2]
        self.height = values[3]
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.unkeyedContainer()
        try container.encode(x)
        try container.encode(y)
        try container.encode(width)
        try container.encode(height)
    }

    var asArray: [Double] { [x, y, width, height] }

    func validate() throws {
        let epsilon = 1e-9
        guard x.isFinite, y.isFinite, width.isFinite, height.isFinite else {
            throw OMGControlError.invalidParams("Layer bounds must contain finite numbers")
        }
        guard x >= 0, y >= 0, width > 0, height > 0 else {
            throw OMGControlError.invalidParams("Layer bounds require x >= 0, y >= 0, w > 0, h > 0")
        }
        guard x + width <= 1.0 + epsilon, y + height <= 1.0 + epsilon else {
            throw OMGControlError.invalidParams("Layer bounds must fit inside [0, 1] (x + w <= 1, y + h <= 1)")
        }
    }

    /// Projects normalized `[x, y, w, h]` onto a flipped container rect (`centerHost.bounds`).
    func rect(in containerBounds: CGRect) -> CGRect {
        let originX = containerBounds.minX + containerBounds.width * CGFloat(x)
        let originY = containerBounds.minY + containerBounds.height * CGFloat(y)
        let rectWidth = containerBounds.width * CGFloat(width)
        let rectHeight = containerBounds.height * CGFloat(height)
        return CGRect(x: originX, y: originY, width: rectWidth, height: rectHeight).integral
    }
}

enum TabLayerEscapePolicy: String, Codable, Equatable, Hashable, Sendable {
    case `default`
    case close
    case ignore
}

enum TabLayerOutsideClickPolicy: String, Codable, Equatable, Hashable, Sendable {
    case `default`
    case close
    case ignore
}

enum TabLayerCloseBehavior: String, Codable, Equatable, Hashable, Sendable {
    case terminate
    case detach
}

struct TabLayerOptions: Codable, Equatable, Sendable {
    var modal: Bool
    var escape: TabLayerEscapePolicy
    var outsideClick: TabLayerOutsideClickPolicy
    var onClose: TabLayerCloseBehavior
    var persist: Bool
    var focus: Bool
    var key: String?
    var idempotencyKey: String?

    init(
        modal: Bool = false,
        escape: TabLayerEscapePolicy = .default,
        outsideClick: TabLayerOutsideClickPolicy = .default,
        onClose: TabLayerCloseBehavior = .terminate,
        persist: Bool = false,
        focus: Bool = true,
        key: String? = nil,
        idempotencyKey: String? = nil
    ) {
        self.modal = modal
        self.escape = escape
        self.outsideClick = outsideClick
        self.onClose = onClose
        self.persist = persist
        self.focus = focus
        self.key = key
        self.idempotencyKey = idempotencyKey
    }

    enum CodingKeys: String, CodingKey {
        case modal
        case escape
        case outsideClick = "outside_click"
        case onClose = "on_close"
        case persist
        case focus
        case key
        case idempotencyKey = "idempotency_key"
    }
}

// MARK: - Layer Model & Focus Records

struct TabLayer: Equatable, Identifiable, Sendable {
    let id: UUID
    let tabID: UUID
    var key: String?
    var idempotencyKey: String?
    var owner: String?
    var ownerConnectionID: ObjectIdentifier?
    var bounds: TabLayerBounds
    var layout: OMGBlockTree
    var options: TabLayerOptions
    var focusedBlockID: UUID?

    init(
        id: UUID = UUID(),
        tabID: UUID,
        key: String? = nil,
        idempotencyKey: String? = nil,
        owner: String? = nil,
        ownerConnectionID: ObjectIdentifier? = nil,
        bounds: TabLayerBounds,
        layout: OMGBlockTree,
        options: TabLayerOptions = TabLayerOptions(),
        focusedBlockID: UUID? = nil
    ) {
        self.id = id
        self.tabID = tabID
        self.key = key ?? options.key
        self.idempotencyKey = idempotencyKey ?? options.idempotencyKey
        self.owner = owner
        self.ownerConnectionID = ownerConnectionID
        self.bounds = bounds
        self.layout = layout
        self.options = options
        self.focusedBlockID = focusedBlockID ?? layout.leaves.first?.id
    }

    /// True if any block in this layer is a terminal block.
    var hasTerminalBlock: Bool { layout.hasTerminalBlock }

    /// Resolves the currently focused leaf block in this layer (falling back to first leaf).
    var activeBlock: OMGBlockLeaf? {
        if let focusedBlockID, let leaf = layout.leaf(id: focusedBlockID) {
            return leaf
        }
        return layout.leaves.first
    }
}

/// Focus target recorded on `TabLayerStack.focusStack` when a Layer takes focus.
enum TabLayerFocusTarget: Equatable, Sendable {
    case base(surfaceID: UUID?)
    case layer(layerID: UUID, blockID: UUID?)
}

struct TabLayerFocusRecord: Equatable, Sendable {
    let target: TabLayerFocusTarget
}

/// Result of closing a layer.
struct TabLayerCloseResult: Equatable, Sendable {
    let layerID: UUID
    let key: String?
    let detached: Bool
    let restoredFocus: TabLayerFocusTarget?
}

/// Result of toggling a keyed layer.
enum TabLayerToggleResult: Equatable, Sendable {
    case opened(TabLayer)
    case focused(TabLayer)
    case closed(TabLayerCloseResult)
}

/// Events emitted by `TabLayerStack` for Control Plane v2 (`layer.*` topics).
enum TabLayerEvent: Equatable, Sendable {
    case opened(layer: TabLayer)
    case closed(layerID: UUID, tabID: UUID, key: String?, detached: Bool)
    case focused(layerID: UUID, tabID: UUID, blockID: UUID?)
    case boundsChanged(layerID: UUID, tabID: UUID, bounds: TabLayerBounds)
}

// MARK: - Sidecar Persistence Model (for TerminalWorkspaceSessionState)

/// Value-only sidecar descriptor written to `TerminalWorkspaceSessionState` for
/// `persist == true` layers. Does not alter `SplitTree` encoding version.
struct TabLayerPersistedDescriptor: Codable, Equatable, Sendable {
    var id: UUID
    var key: String?
    var owner: String?
    var bounds: TabLayerBounds
    var layout: OMGBlockTree
    var options: TabLayerOptions
    var focusedBlockID: UUID?

    init(from layer: TabLayer) {
        self.id = layer.id
        self.key = layer.key
        self.owner = layer.owner
        self.bounds = layer.bounds
        self.layout = layer.layout
        self.options = layer.options
        self.focusedBlockID = layer.focusedBlockID
    }

    init(
        id: UUID = UUID(),
        key: String? = nil,
        owner: String? = nil,
        bounds: TabLayerBounds,
        layout: OMGBlockTree,
        options: TabLayerOptions,
        focusedBlockID: UUID? = nil
    ) {
        self.id = id
        self.key = key
        self.owner = owner
        self.bounds = bounds
        self.layout = layout
        self.options = options
        self.focusedBlockID = focusedBlockID
    }

    mutating func prepareRuntimeQuit(_ replacements: [UUID: SessionRuntimeQuitReplacement]) {
        layout.applyRuntimeQuitReplacements(replacements)
        if let focusedBlockID, let replacement = replacements[focusedBlockID] {
            self.focusedBlockID = replacement.pane
        }
    }

    mutating func remapPaneIDs(using mapping: inout [String: String]) {
        layout.remapBlockIDs(using: &mapping)
        if let focusedBlockID,
           let remapped = mapping[focusedBlockID.uuidString],
           let parsed = UUID(uuidString: remapped) {
            self.focusedBlockID = parsed
        }
    }
}

// MARK: - TabLayerStack

/// Per-Tab Z-ordered floating Layer stack (Section 11).
///
/// - `layers` is ordered bottom-to-top (`layers.last` is topmost).
/// - Enforces at most 8 layers per tab and 8 blocks per layer.
/// - Manages focus stack push/pop/fallback, `⌥⌘` arrow focus trap inside a
///   Layer's `OMGBlockTree`, `layer.focus_next` cycling, Esc/outside-click close
///   rules, `persist = true` validation, and disconnect revocation.
@MainActor
final class TabLayerStack: ObservableObject {
    static let maximumLayersPerTab = 8

    let tabID: UUID

    @Published private(set) var layers: [TabLayer] = []
    @Published private(set) var focusedLayerID: UUID?
    private(set) var focusStack: [TabLayerFocusRecord] = []

    /// Live `Ghostty.SurfaceView` instances attached to `omg.terminal` blocks in this stack.
    private(set) var terminalSurfaces: [UUID: Ghostty.SurfaceView] = [:]

    /// Optional host hooks for event delivery, focus restoration, and surface lifecycle.
    var onEvent: ((TabLayerEvent) -> Void)?
    var onSurfaceRelease: ((Ghostty.SurfaceView, Bool) -> Void)?
    var onFocusRestored: ((TabLayerFocusTarget) -> Void)?
    var baseSurfaceExists: ((UUID) -> Bool)?
    var currentBaseFocusedSurfaceID: (() -> UUID?)?
    var baseFallbackSurfaceID: (() -> UUID?)?

    init(tabID: UUID = UUID()) {
        self.tabID = tabID
    }

    var isEmpty: Bool { layers.isEmpty }
    var topLayer: TabLayer? { layers.last }

    var focusedLayer: TabLayer? {
        guard let focusedLayerID else { return nil }
        return layers.first { $0.id == focusedLayerID }
    }

    /// The currently focused terminal `SurfaceView` inside a Layer, if any.
    var focusedTerminalSurface: Ghostty.SurfaceView? {
        guard let layer = focusedLayer,
              let block = layer.activeBlock,
              block.flavor == .terminal else {
            return nil
        }
        return terminalSurfaces[block.id]
    }

    /// All terminal surfaces across all layers in Z-order.
    var allTerminalSurfaces: [Ghostty.SurfaceView] {
        var result: [Ghostty.SurfaceView] = []
        for layer in layers {
            for leaf in layer.layout.leaves where leaf.flavor == .terminal {
                if let surface = terminalSurfaces[leaf.id] {
                    result.append(surface)
                }
            }
        }
        return result
    }

    // MARK: - Surface Attachment

    func attachTerminalSurface(_ surface: Ghostty.SurfaceView, forBlockID blockID: UUID) {
        terminalSurfaces[blockID] = surface
    }

    @discardableResult
    func detachTerminalSurface(forBlockID blockID: UUID) -> Ghostty.SurfaceView? {
        terminalSurfaces.removeValue(forKey: blockID)
    }

    func layer(containingSurface surface: Ghostty.SurfaceView) -> TabLayer? {
        layer(containingBlockID: surface.id)
    }

    func layer(containingBlockID blockID: UUID) -> TabLayer? {
        layers.first { $0.layout.contains(blockID: blockID) }
    }

    func layer(id: UUID) -> TabLayer? {
        layers.first { $0.id == id }
    }

    func layer(key: String) -> TabLayer? {
        layers.first { $0.key == key }
    }

    func zIndex(of layerID: UUID) -> Int? {
        layers.firstIndex { $0.id == layerID }
    }

    // MARK: - Validation

    static func validateLayerConfiguration(
        bounds: TabLayerBounds,
        layout: OMGBlockTree,
        options: TabLayerOptions
    ) throws {
        try bounds.validate()
        do {
            try layout.validate()
        } catch let error as OMGBlockTreeValidationError {
            switch error {
            case .blockLimitExceeded:
                throw OMGControlError.rateLimitExceeded(error.localizedDescription)
            case .invalidRatio, .duplicateBlockID, .invalidWidgetContent:
                throw OMGControlError.invalidParams(error.localizedDescription)
            }
        }

        if options.persist && layout.hasNonOmgdTerminalBlock {
            throw OMGControlError.invalidParams(
                "Layer with persist=true cannot contain non-omgd local exec terminal blocks"
            )
        }

        if options.onClose == .detach && layout.hasNonOmgdTerminalBlock {
            throw OMGControlError.invalidParams(
                "Layer with on_close=\"detach\" is only supported for omgd-backed terminal sessions"
            )
        }
    }

    // MARK: - CRUD & Z-Order Operations

    /// Opens a new floating Layer (or returns an existing Layer for idempotent `idempotencyKey` / `key`).
    @discardableResult
    func open(
        id: UUID = UUID(),
        bounds: TabLayerBounds,
        layout: OMGBlockTree,
        options: TabLayerOptions = TabLayerOptions(),
        owner: String? = nil,
        ownerConnectionID: ObjectIdentifier? = nil
    ) throws -> TabLayer {
        try Self.validateLayerConfiguration(bounds: bounds, layout: layout, options: options)

        // Idempotency by idempotency_key: return existing layer untouched.
        if let idempotencyKey = normalizedNonEmpty(options.idempotencyKey),
           let existing = layers.first(where: { $0.idempotencyKey == idempotencyKey }) {
            return existing
        }

        // Per-Tab idempotency by `key`: if already present, update/raise/focus instead of duplicating.
        if let key = normalizedNonEmpty(options.key),
           let existingIndex = layers.firstIndex(where: { $0.key == key }) {
            let existingID = layers[existingIndex].id
            let updated = try update(
                id: existingID,
                bounds: bounds,
                layout: layout,
                options: options
            )
            if options.focus {
                return try focus(id: existingID)
            }
            return updated
        }

        guard layers.count < Self.maximumLayersPerTab else {
            throw OMGControlError.rateLimitExceeded(
                "Exceeded maximum of \(Self.maximumLayersPerTab) layers per tab"
            )
        }

        var normalizedOptions = options
        normalizedOptions.key = normalizedNonEmpty(options.key)
        normalizedOptions.idempotencyKey = normalizedNonEmpty(options.idempotencyKey)

        let layer = TabLayer(
            id: id,
            tabID: tabID,
            key: normalizedOptions.key,
            idempotencyKey: normalizedOptions.idempotencyKey,
            owner: owner,
            ownerConnectionID: ownerConnectionID,
            bounds: bounds,
            layout: layout,
            options: normalizedOptions,
            focusedBlockID: layout.leaves.first?.id
        )

        layers.append(layer)
        onEvent?(.opened(layer: layer))

        if normalizedOptions.focus {
            pushCurrentFocusOntoStack()
            focusedLayerID = layer.id
            onEvent?(.focused(layerID: layer.id, tabID: tabID, blockID: layer.focusedBlockID))
            onFocusRestored?(.layer(layerID: layer.id, blockID: layer.focusedBlockID))
        }

        return layer
    }

    /// Toggles a keyed Layer: if present and currently focused (or top when `closeIfExists`),
    /// closes it; if present and buried/unfocused, raises & focuses it; if absent, opens it.
    @discardableResult
    func toggle(
        key: String,
        bounds: TabLayerBounds,
        layout: OMGBlockTree,
        options: TabLayerOptions = TabLayerOptions(),
        owner: String? = nil,
        ownerConnectionID: ObjectIdentifier? = nil
    ) throws -> TabLayerToggleResult {
        guard let normalizedKey = normalizedNonEmpty(key) else {
            throw OMGControlError.invalidParams("Layer toggle requires a non-empty `key`")
        }

        if let existing = layer(key: normalizedKey) {
            if focusedLayerID == existing.id {
                let result = try close(id: existing.id)
                return .closed(result)
            } else {
                let focused = try focus(id: existing.id)
                return .focused(focused)
            }
        }

        var openOptions = options
        openOptions.key = normalizedKey
        let opened = try open(
            bounds: bounds,
            layout: layout,
            options: openOptions,
            owner: owner,
            ownerConnectionID: ownerConnectionID
        )
        return .opened(opened)
    }

    /// Closes a layer by `id`, `key`, or topmost layer if both are nil.
    @discardableResult
    func close(
        id: UUID? = nil,
        key: String? = nil,
        onCloseOverride: TabLayerCloseBehavior? = nil
    ) throws -> TabLayerCloseResult {
        let index = try resolveLayerIndex(id: id, key: key, defaultToTop: true)
        let layer = layers[index]
        let effectiveCloseBehavior = onCloseOverride ?? layer.options.onClose

        if effectiveCloseBehavior == .detach && layer.layout.hasNonOmgdTerminalBlock {
            throw OMGControlError.invalidParams(
                "Cannot detach non-omgd local exec terminal block"
            )
        }

        let detached = (effectiveCloseBehavior == .detach)
        layers.remove(at: index)

        // Release attached terminal surfaces for this layer.
        for leaf in layer.layout.leaves where leaf.flavor == .terminal {
            if let surface = terminalSurfaces.removeValue(forKey: leaf.id) {
                onSurfaceRelease?(surface, detached)
            }
        }

        // Purge any focusStack entries referencing the closed layer.
        focusStack.removeAll { record in
            if case .layer(let targetLayerID, _) = record.target {
                return targetLayerID == layer.id
            }
            return false
        }

        var restoredFocus: TabLayerFocusTarget?
        if focusedLayerID == layer.id {
            focusedLayerID = nil
            restoredFocus = popValidFocusTargetOrFallback()
            if case .layer(let nextLayerID, let nextBlockID) = restoredFocus,
               let nextIndex = layers.firstIndex(where: { $0.id == nextLayerID }) {
                focusedLayerID = nextLayerID
                if let nextBlockID, layers[nextIndex].layout.contains(blockID: nextBlockID) {
                    layers[nextIndex].focusedBlockID = nextBlockID
                }
                onEvent?(.focused(layerID: nextLayerID, tabID: tabID, blockID: layers[nextIndex].focusedBlockID))
            }
            if let restoredFocus {
                onFocusRestored?(restoredFocus)
            }
        }

        onEvent?(.closed(layerID: layer.id, tabID: tabID, key: layer.key, detached: detached))
        return TabLayerCloseResult(
            layerID: layer.id,
            key: layer.key,
            detached: detached,
            restoredFocus: restoredFocus
        )
    }

    @discardableResult
    func update(
        id: UUID? = nil,
        key: String? = nil,
        bounds: TabLayerBounds? = nil,
        layout: OMGBlockTree? = nil,
        options: TabLayerOptions? = nil
    ) throws -> TabLayer {
        let index = try resolveLayerIndex(id: id, key: key, defaultToTop: false)
        var layer = layers[index]

        let nextBounds = bounds ?? layer.bounds
        let nextLayout = layout ?? layer.layout
        let nextOptions = options ?? layer.options

        try Self.validateLayerConfiguration(bounds: nextBounds, layout: nextLayout, options: nextOptions)

        let boundsDidChange = nextBounds != layer.bounds
        layer.bounds = nextBounds
        layer.layout = nextLayout
        layer.options = nextOptions
        if let newKey = normalizedNonEmpty(nextOptions.key) {
            layer.key = newKey
        }
        if let currentFocus = layer.focusedBlockID, !nextLayout.contains(blockID: currentFocus) {
            layer.focusedBlockID = nextLayout.leaves.first?.id
        } else if layer.focusedBlockID == nil {
            layer.focusedBlockID = nextLayout.leaves.first?.id
        }

        layers[index] = layer
        if boundsDidChange {
            onEvent?(.boundsChanged(layerID: layer.id, tabID: tabID, bounds: nextBounds))
        }
        return layer
    }

    @discardableResult
    func raise(id: UUID? = nil, key: String? = nil) throws -> TabLayer {
        let index = try resolveLayerIndex(id: id, key: key, defaultToTop: false)
        let layer = layers.remove(at: index)
        layers.append(layer)
        return layer
    }

    @discardableResult
    func lower(id: UUID? = nil, key: String? = nil) throws -> TabLayer {
        let index = try resolveLayerIndex(id: id, key: key, defaultToTop: false)
        let layer = layers.remove(at: index)
        layers.insert(layer, at: 0)
        return layer
    }

    @discardableResult
    func focus(id: UUID? = nil, key: String? = nil, blockID: UUID? = nil) throws -> TabLayer {
        let index = try resolveLayerIndex(id: id, key: key, defaultToTop: true)
        var layer = layers.remove(at: index)

        if let blockID {
            guard layer.layout.contains(blockID: blockID) else {
                layers.insert(layer, at: index)
                throw OMGControlError.notFound("Block `\(blockID.uuidString)` not found in layer `\(layer.id.uuidString)`")
            }
            layer.focusedBlockID = blockID
        } else if layer.focusedBlockID == nil {
            layer.focusedBlockID = layer.layout.leaves.first?.id
        }

        // Raise focused layer to top of Z-order.
        layers.append(layer)

        if focusedLayerID != layer.id {
            pushCurrentFocusOntoStack()
            focusedLayerID = layer.id
        }

        onEvent?(.focused(layerID: layer.id, tabID: tabID, blockID: layer.focusedBlockID))
        onFocusRestored?(.layer(layerID: layer.id, blockID: layer.focusedBlockID))
        return layer
    }

    /// Returns focus to Base (unfocusing any active Layer without closing it).
    func focusBase(surfaceID: UUID? = nil) {
        let targetSurfaceID = surfaceID ?? baseFallbackSurfaceID?() ?? currentBaseFocusedSurfaceID?()
        if focusedLayerID != nil {
            focusedLayerID = nil
        }
        onFocusRestored?(.base(surfaceID: targetSurfaceID))
    }

    func list() -> [TabLayer] {
        layers
    }

    // MARK: - Focus Trap & Cycling

    /// `⌥⌘` arrow focus trap inside a Layer's `OMGBlockTree` (Section 11.3).
    /// Returns the new focused block ID within the same layer, or `nil` if the
    /// block is not in any layer or there is no sibling in that direction.
    @discardableResult
    func navigateFocus(
        direction: OMGBlockFocusDirection,
        fromBlockID blockID: UUID,
        in bounds: CGRect = CGRect(x: 0, y: 0, width: 1_000, height: 1_000)
    ) -> UUID? {
        guard let index = layers.firstIndex(where: { $0.layout.contains(blockID: blockID) }) else {
            return nil
        }
        let layer = layers[index]
        guard let nextBlockID = layer.layout.focusTarget(for: direction, from: blockID, in: bounds) else {
            return nil
        }
        layers[index].focusedBlockID = nextBlockID
        focusedLayerID = layer.id
        onEvent?(.focused(layerID: layer.id, tabID: tabID, blockID: nextBlockID))
        onFocusRestored?(.layer(layerID: layer.id, blockID: nextBlockID))
        return nextBlockID
    }

    /// `layer.focus_next` cycling: Base -> topmost Layer -> ... -> bottommost Layer -> Base.
    @discardableResult
    func focusNext() -> TabLayerFocusTarget {
        guard !layers.isEmpty else {
            let baseTarget = TabLayerFocusTarget.base(surfaceID: baseFallbackSurfaceID?() ?? currentBaseFocusedSurfaceID?())
            focusedLayerID = nil
            onFocusRestored?(baseTarget)
            return baseTarget
        }

        if let currentID = focusedLayerID,
           let currentIndex = layers.firstIndex(where: { $0.id == currentID }) {
            if currentIndex > 0 {
                let nextLayer = layers[currentIndex - 1]
                focusedLayerID = nextLayer.id
                let target = TabLayerFocusTarget.layer(layerID: nextLayer.id, blockID: nextLayer.focusedBlockID)
                onEvent?(.focused(layerID: nextLayer.id, tabID: tabID, blockID: nextLayer.focusedBlockID))
                onFocusRestored?(target)
                return target
            } else {
                // Cycled past bottommost layer -> return to Base.
                let baseTarget = TabLayerFocusTarget.base(surfaceID: baseFallbackSurfaceID?() ?? currentBaseFocusedSurfaceID?())
                focusedLayerID = nil
                onFocusRestored?(baseTarget)
                return baseTarget
            }
        } else {
            // Currently in Base -> focus topmost Layer.
            let top = layers[layers.count - 1]
            pushCurrentFocusOntoStack()
            focusedLayerID = top.id
            let target = TabLayerFocusTarget.layer(layerID: top.id, blockID: top.focusedBlockID)
            onEvent?(.focused(layerID: top.id, tabID: tabID, blockID: top.focusedBlockID))
            onFocusRestored?(target)
            return target
        }
    }

    // MARK: - Close Rules (Section 11.4)

    /// Esc passes to terminal programs unless `escape == "close"`; closes non-terminal widget/editor/viewer layers.
    func shouldCloseOnEscape(layerID: UUID? = nil) -> Bool {
        let target: TabLayer?
        if let layerID {
            target = layer(id: layerID)
        } else {
            target = focusedLayer
        }
        guard let target else { return false }

        switch target.options.escape {
        case .ignore:
            return false
        case .close:
            return true
        case .default:
            // Terminal blocks must receive Esc (vim, fzf, lazygit); non-terminal layers close.
            guard let activeBlock = target.activeBlock else { return true }
            return activeBlock.flavor != .terminal
        }
    }

    /// Handles an Escape key press for the currently focused Layer.
    /// Returns `true` if the Esc key was consumed to close the Layer; `false` to pass through.
    @discardableResult
    func handleEscapeKey() -> Bool {
        guard let focusedLayerID, shouldCloseOnEscape(layerID: focusedLayerID) else {
            return false
        }
        _ = try? close(id: focusedLayerID)
        return true
    }

    /// `outside_click == "close"` is the default ONLY for non-terminal layers; terminal layers default to ignore.
    func shouldCloseOnOutsideClick(layerID: UUID? = nil) -> Bool {
        let target: TabLayer?
        if let layerID {
            target = layer(id: layerID)
        } else {
            target = focusedLayer ?? topLayer
        }
        guard let target else { return false }

        switch target.options.outsideClick {
        case .ignore:
            return false
        case .close:
            return true
        case .default:
            return !target.hasTerminalBlock
        }
    }

    /// Handles a click outside the target Layer's bounds.
    /// Returns `true` if the layer was closed.
    @discardableResult
    func handleOutsideClick(forLayerID layerID: UUID? = nil) -> Bool {
        let target = layerID.flatMap { layer(id: $0) } ?? focusedLayer ?? topLayer
        guard let target, shouldCloseOnOutsideClick(layerID: target.id) else {
            return false
        }
        _ = try? close(id: target.id)
        return true
    }

    /// Handles a terminal block process exit or surface close notification.
    /// Removes the block from its Layer; if that was the last block, closes the Layer.
    @discardableResult
    func handleTerminalBlockClosed(blockID: UUID, respectExitPolicy: Bool = false) -> Bool {
        guard let index = layers.firstIndex(where: { $0.layout.contains(blockID: blockID) }) else {
            return false
        }
        let layer = layers[index]
        if respectExitPolicy,
           let leaf = layer.layout.leaf(id: blockID),
           !leaf.closesOnProcessExit {
            return false
        }

        if let nextLayout = layer.layout.removing(blockID: blockID) {
            if let surface = terminalSurfaces.removeValue(forKey: blockID) {
                onSurfaceRelease?(surface, false)
            }
            var updated = layer
            updated.layout = nextLayout
            if updated.focusedBlockID == blockID {
                updated.focusedBlockID = nextLayout.leaves.first?.id
            }
            layers[index] = updated
            if focusedLayerID == updated.id {
                onEvent?(.focused(layerID: updated.id, tabID: tabID, blockID: updated.focusedBlockID))
            }
            return true
        } else {
            // Last block in the layer exited -> close the layer.
            _ = try? close(id: layer.id)
            return true
        }
    }

    // MARK: - Disconnect Revocation (Section 5.4)

    /// Closes all non-persistent layers owned by `ownerConnectionID` when that client disconnects.
    /// Layers with `persist == true` are preserved.
    @discardableResult
    func revokeNonPersistentLayers(ownerConnectionID: ObjectIdentifier) -> [UUID] {
        let targets = layers.filter { $0.ownerConnectionID == ownerConnectionID && !$0.options.persist }
        var closedIDs: [UUID] = []
        for layer in targets {
            if let result = try? close(id: layer.id) {
                closedIDs.append(result.layerID)
            }
        }
        return closedIDs
    }

    // MARK: - Persistence Sidecar Helpers (Section 11.6)

    func persistedLayerDescriptors() -> [TabLayerPersistedDescriptor] {
        layers
            .filter { $0.options.persist }
            .map(TabLayerPersistedDescriptor.init(from:))
    }

    func restorePersistedLayers(_ descriptors: [TabLayerPersistedDescriptor]) {
        for descriptor in descriptors where descriptor.options.persist {
            var restoredOptions = descriptor.options
            restoredOptions.focus = false
            _ = try? open(
                id: descriptor.id,
                bounds: descriptor.bounds,
                layout: descriptor.layout,
                options: restoredOptions,
                owner: descriptor.owner,
                ownerConnectionID: nil
            )
            if let idx = layers.firstIndex(where: { $0.id == descriptor.id }),
               let focusedBlockID = descriptor.focusedBlockID,
               layers[idx].layout.contains(blockID: focusedBlockID) {
                layers[idx].focusedBlockID = focusedBlockID
            }
        }
    }

    // MARK: - Private Helpers

    private func normalizedNonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func resolveLayerIndex(id: UUID?, key: String?, defaultToTop: Bool) throws -> Int {
        if let id {
            guard let index = layers.firstIndex(where: { $0.id == id }) else {
                throw OMGControlError.notFound("Layer `\(id.uuidString)` not found")
            }
            return index
        }
        if let key = normalizedNonEmpty(key) {
            guard let index = layers.firstIndex(where: { $0.key == key }) else {
                throw OMGControlError.notFound("Layer with key `\(key)` not found")
            }
            return index
        }
        if defaultToTop, !layers.isEmpty {
            if let focusedLayerID, let focusedIndex = layers.firstIndex(where: { $0.id == focusedLayerID }) {
                return focusedIndex
            }
            return layers.count - 1
        }
        throw OMGControlError.notFound("No target layer specified or open in tab")
    }

    private func pushCurrentFocusOntoStack() {
        let record: TabLayerFocusRecord
        if let currentLayerID = focusedLayerID, let currentLayer = layer(id: currentLayerID) {
            record = TabLayerFocusRecord(target: .layer(layerID: currentLayerID, blockID: currentLayer.focusedBlockID))
        } else {
            record = TabLayerFocusRecord(target: .base(surfaceID: currentBaseFocusedSurfaceID?()))
        }
        focusStack.append(record)
        if focusStack.count > 32 {
            focusStack.removeFirst(focusStack.count - 32)
        }
    }

    private func popValidFocusTargetOrFallback() -> TabLayerFocusTarget {
        while let record = focusStack.popLast() {
            switch record.target {
            case .layer(let layerID, let blockID):
                if let existing = layer(id: layerID) {
                    let resolvedBlock = (blockID.flatMap { existing.layout.contains(blockID: $0) ? $0 : nil })
                        ?? existing.focusedBlockID
                        ?? existing.layout.leaves.first?.id
                    return .layer(layerID: layerID, blockID: resolvedBlock)
                }
            case .base(let surfaceID):
                if let surfaceID {
                    if baseSurfaceExists?(surfaceID) ?? true {
                        return .base(surfaceID: surfaceID)
                    }
                } else {
                    return .base(surfaceID: baseFallbackSurfaceID?())
                }
            }
        }
        return .base(surfaceID: baseFallbackSurfaceID?())
    }
}
