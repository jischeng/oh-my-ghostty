import AppKit
import Foundation

// MARK: - Block Lifecycle Events (Section 5.5 & 12)

enum OMGBlockEvent: Equatable, Sendable {
    case created(descriptor: OMGControlBlockDescriptor)
    case closed(blockID: String, flavor: OMGBlockFlavor, container: OMGControlBlockContainer)
    case moved(blockID: String, flavor: OMGBlockFlavor, from: OMGControlBlockContainer, to: OMGControlBlockContainer)
}

// MARK: - BlockCoordinator

/// Unified Phase 5 coordinator for Base terminal Blocks, Base `PaneContentDeck`
/// overlay Blocks, and floating Layer Blocks (Section 12).
///
/// Key invariant for `block.float` and `block.dock`:
/// Terminal `Ghostty.SurfaceView` instances are reparented in-place between Base
/// (`SplitTree<Ghostty.SurfaceView>`) and Layer (`TabLayerStack`) WITHOUT recreating
/// the `SurfaceView` or its PTY, preserving `ObjectIdentifier(surface)`, `surface.id`,
/// Metal rendering layer, and `SurfacePresentationLease`.
@MainActor
final class BlockCoordinator {
    let deckStore: PaneContentDeckStore
    /// Dedicated presentation lease authorizing Metal presentation while a
    /// floated terminal surface is hosted inside `TabLayerHostView`.
    let layerPresentationLease = SurfacePresentationLease()

    var onEvent: ((OMGBlockEvent) -> Void)?

    init(deckStore: PaneContentDeckStore = .shared) {
        self.deckStore = deckStore
        self.deckStore.onBlockCreated = { [weak self] item, paneID, tabID in
            guard let self else { return }
            let descriptor = self.makeBaseOverlayDescriptor(
                item: item,
                paneID: paneID.uuidString,
                tabID: tabID?.uuidString ?? "default",
                isFocused: self.deckStore.activeOverlay(for: paneID)?.id == item.id
            )
            self.onEvent?(.created(descriptor: descriptor))
        }
        self.deckStore.onBlockClosed = { [weak self] item, paneID, tabID in
            guard let self else { return }
            self.onEvent?(.closed(
                blockID: item.id.uuidString,
                flavor: item.flavor,
                container: .base(tabID: tabID?.uuidString ?? "default", paneID: paneID.uuidString)
            ))
        }
    }

    // MARK: - block.list

    func listBlocks(
        params: OMGControlBlockListParams,
        backend: OMGControlHostBackend,
        controllers: [TerminalController],
        fallbackLayerStacks: [String: TabLayerStack] = [:]
    ) -> [OMGControlBlockDescriptor] {
        var descriptors: [OMGControlBlockDescriptor] = []
        var seenIDs: Set<String> = []

        // 1. Live TerminalControllers (Base terminal leaves + Layer blocks)
        for controller in controllers {
            let tabID = controller.tabSessionID.uuidString
            let focusedBaseID = controller.tabLayerStack.focusedLayerID == nil
                ? controller.focusedSurface?.id
                : nil

            for surface in controller.surfaceTree {
                let blockID = surface.id.uuidString
                guard seenIDs.insert(blockID).inserted else { continue }
                descriptors.append(makeBaseTerminalDescriptor(
                    surface: surface,
                    tabID: tabID,
                    isFocused: focusedBaseID == surface.id
                ))
            }

            for layer in controller.tabLayerStack.layers {
                let isLayerFocused = controller.tabLayerStack.focusedLayerID == layer.id
                for leaf in layer.layout.leaves {
                    let blockID = leaf.id.uuidString
                    guard seenIDs.insert(blockID).inserted else { continue }
                    let surface = controller.tabLayerStack.terminalSurfaces[leaf.id]
                    descriptors.append(makeLayerBlockDescriptor(
                        leaf: leaf,
                        layer: layer,
                        tabID: tabID,
                        isFocused: isLayerFocused && layer.activeBlock?.id == leaf.id,
                        surface: surface
                    ))
                }
            }
        }

        // 2. Backend-only Base terminal panes (used in headless unit tests with MockHostBackend)
        if controllers.isEmpty {
            let panes = backend.listPanes(tab: params.tabID, window: nil, workspace: nil, allWorkspaces: true)
            for pane in panes {
                guard seenIDs.insert(pane.id).inserted else { continue }
                descriptors.append(OMGControlBlockDescriptor(
                    id: pane.id,
                    flavor: .terminal,
                    container: .base(tabID: pane.tabID, paneID: pane.id),
                    label: pane.title,
                    isFocused: pane.isFocused,
                    content: OMGControlBlockContentInfo(
                        paneID: pane.id,
                        title: pane.title,
                        cwd: pane.cwd
                    )
                ))
            }
        }

        // 3. Fallback LayerStacks (used in headless unit tests without live TerminalControllers)
        for (tabKey, stack) in fallbackLayerStacks {
            let tabID = stack.tabID.uuidString
            let effectiveTabID = tabKey == "default" ? tabID : tabKey
            for layer in stack.layers {
                let isLayerFocused = stack.focusedLayerID == layer.id
                for leaf in layer.layout.leaves {
                    let blockID = leaf.id.uuidString
                    guard seenIDs.insert(blockID).inserted else { continue }
                    let surface = stack.terminalSurfaces[leaf.id]
                    descriptors.append(makeLayerBlockDescriptor(
                        leaf: leaf,
                        layer: layer,
                        tabID: effectiveTabID,
                        isFocused: isLayerFocused && layer.activeBlock?.id == leaf.id,
                        surface: surface
                    ))
                }
            }
        }

        // 4. Base PaneContentDeck overlays (.editor, .viewer, .widget)
        let tabByPaneID = Dictionary(
            uniqueKeysWithValues: descriptors.compactMap { desc -> (String, String)? in
                guard case .base(let tabID, let paneID) = desc.container, let paneID else { return nil }
                return (paneID, tabID)
            }
        )
        for overlay in deckStore.allOverlays() {
            let blockID = overlay.item.id.uuidString
            guard seenIDs.insert(blockID).inserted else { continue }
            let paneIDStr = overlay.paneID.uuidString
            let tabIDStr = overlay.tabID?.uuidString ?? tabByPaneID[paneIDStr] ?? "default"
            descriptors.append(makeBaseOverlayDescriptor(
                item: overlay.item,
                paneID: paneIDStr,
                tabID: tabIDStr,
                isFocused: overlay.isActive
            ))
        }

        return descriptors.filter { desc in
            if let tabID = params.tabID, !tabID.isEmpty, desc.container.tabID != tabID {
                return false
            }
            if let containerKind = params.containerKind, !containerKind.isEmpty,
               desc.container.kindString != containerKind {
                return false
            }
            if let layerID = params.layerID, !layerID.isEmpty, desc.container.layerID != layerID {
                return false
            }
            if let flavor = params.flavor, desc.flavor != flavor {
                return false
            }
            return true
        }
    }

    // MARK: - block.describe

    func describeBlock(
        blockID: String,
        backend: OMGControlHostBackend,
        controllers: [TerminalController],
        fallbackLayerStacks: [String: TabLayerStack] = [:]
    ) throws -> OMGControlBlockDescriptor {
        let all = listBlocks(
            params: OMGControlBlockListParams(),
            backend: backend,
            controllers: controllers,
            fallbackLayerStacks: fallbackLayerStacks
        )
        guard let descriptor = all.first(where: { $0.id == blockID }) else {
            throw OMGControlError.notFound("Block `\(blockID)` not found")
        }
        return descriptor
    }

    // MARK: - block.call

    func callBlock(
        params: OMGControlBlockCallParams,
        backend: OMGControlHostBackend,
        controllers: [TerminalController],
        fallbackLayerStacks: [String: TabLayerStack] = [:],
        checkCapability: (OMGControlCapability) throws -> Void
    ) throws -> OMGControlBlockCallResult {
        let descriptor = try describeBlock(
            blockID: params.blockID,
            backend: backend,
            controllers: controllers,
            fallbackLayerStacks: fallbackLayerStacks
        )
        let method = params.method.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !method.isEmpty else {
            throw OMGControlError.invalidParams("`method` must not be empty")
        }

        switch descriptor.flavor {
        case .terminal:
            let result = try callTerminalBlock(
                descriptor: descriptor,
                method: method,
                callParams: params.params,
                backend: backend,
                controllers: controllers,
                checkCapability: checkCapability
            )
            return OMGControlBlockCallResult(blockID: descriptor.id, method: method, result: result)

        case .widget:
            let result = try callWidgetBlock(
                descriptor: descriptor,
                method: method,
                callParams: params.params,
                controllers: controllers,
                fallbackLayerStacks: fallbackLayerStacks
            )
            return OMGControlBlockCallResult(blockID: descriptor.id, method: method, result: result)

        case .editor, .viewer:
            throw OMGControlError.unsupported(
                "Method `\(method)` is not supported for `\(descriptor.flavor.rawValue)` blocks"
            )
        }
    }

    private func callTerminalBlock(
        descriptor: OMGControlBlockDescriptor,
        method: String,
        callParams: OMGControlJSON?,
        backend: OMGControlHostBackend,
        controllers: [TerminalController],
        checkCapability: (OMGControlCapability) throws -> Void
    ) throws -> OMGControlJSON {
        let paneID = descriptor.content.paneID ?? descriptor.id
        let surface = findSurface(id: paneID, in: controllers)
        let paneInfo = backend.paneInfo(id: paneID, callerPane: nil, callerTab: nil)

        switch method {
        case "read":
            try checkCapability(.paneRead)
            let readParams = try decodeSubParams(OMGControlPaneReadParams.self, from: callParams, paneID: paneID)
            let readResult = try backend.readPane(readParams)
            return try OMGControlJSON.from(readResult)

        case "send":
            try checkCapability(.paneWrite)
            let sendParams = try decodeSubParams(OMGControlPaneSendParams.self, from: callParams, paneID: paneID)
            let sent = try backend.sendToPane(sendParams)
            return .object([
                "pane_id": .string(sent.paneID),
                "sent_bytes": .int(sent.sentBytes),
            ])

        case "title":
            let title = surface?.title ?? paneInfo?.title ?? descriptor.content.title
            return .object(["title": title.map(OMGControlJSON.string) ?? .null])

        case "pwd":
            let pwd = surface?.pwd ?? paneInfo?.cwd ?? descriptor.content.cwd
            return .object(["pwd": pwd.map(OMGControlJSON.string) ?? .null])

        case "process":
            let processExited = surface?.processExited ?? paneInfo?.processExited ?? false
            let title = surface?.title ?? paneInfo?.title
            return .object([
                "process": title.map(OMGControlJSON.string) ?? .null,
                "process_exited": .bool(processExited),
            ])

        case "size":
            let cols = surface?.surfaceSize.map { Int($0.columns) } ?? paneInfo?.cols
            let rows = surface?.surfaceSize.map { Int($0.rows) } ?? paneInfo?.rows
            return .object([
                "cols": cols.map(OMGControlJSON.int) ?? .null,
                "rows": rows.map(OMGControlJSON.int) ?? .null,
            ])

        default:
            throw OMGControlError.invalidParams("Unsupported omg.terminal block method `\(method)`")
        }
    }

    private func callWidgetBlock(
        descriptor: OMGControlBlockDescriptor,
        method: String,
        callParams: OMGControlJSON?,
        controllers: [TerminalController],
        fallbackLayerStacks: [String: TabLayerStack]
    ) throws -> OMGControlJSON {
        guard method == "update" else {
            throw OMGControlError.invalidParams("Unsupported omg.widget block method `\(method)`")
        }
        guard let blockUUID = UUID(uuidString: descriptor.id) else {
            throw OMGControlError.invalidParams("Invalid block UUID `\(descriptor.id)`")
        }

        // Accept either `{"content": <InspectorNode>, "label"?: ...}` or a direct `<InspectorNode>`.
        let contentJSON: OMGControlJSON
        var updatedLabel: String?
        if case .object(let dict) = callParams, let nested = dict["content"] {
            contentJSON = nested
            if case .string(let label) = dict["label"] {
                updatedLabel = label
            }
        } else if let callParams {
            contentJSON = callParams
        } else {
            throw OMGControlError.invalidParams("Widget `update` requires a declarative `content` payload")
        }

        let nodeData = try JSONEncoder().encode(contentJSON)
        let node: InspectorNode
        do {
            node = try JSONDecoder().decode(InspectorNode.self, from: nodeData)
            try node.validate()
        } catch {
            throw OMGControlError.invalidParams("Invalid omg.widget content: \(error.localizedDescription)")
        }

        switch descriptor.container {
        case .base:
            _ = try deckStore.updateWidget(blockID: blockUUID, node: node, label: updatedLabel)
            return .object([
                "updated": .bool(true),
                "block_id": .string(descriptor.id),
            ])

        case .layer(_, let layerIDStr, _):
            guard let layerUUID = UUID(uuidString: layerIDStr) else {
                throw OMGControlError.notFound("Layer `\(layerIDStr)` not found")
            }
            let allStacks = controllers.map(\.tabLayerStack) + Array(fallbackLayerStacks.values)
            for stack in allStacks {
                guard let layer = stack.layer(id: layerUUID) else { continue }
                let updatedRoot = replaceWidgetLeaf(
                    in: layer.layout.root,
                    blockID: blockUUID,
                    contentJSON: contentJSON,
                    label: updatedLabel
                )
                _ = try stack.update(id: layerUUID, layout: OMGBlockTree(root: updatedRoot))
                return .object([
                    "updated": .bool(true),
                    "block_id": .string(descriptor.id),
                ])
            }
            throw OMGControlError.notFound("Layer `\(layerIDStr)` not found")
        }
    }

    // MARK: - block.move

    func moveBlock(
        params: OMGControlBlockMoveParams,
        backend: OMGControlHostBackend,
        controllers: [TerminalController],
        fallbackLayerStacks: [String: TabLayerStack] = [:]
    ) throws -> OMGControlBlockDescriptor {
        guard let blockUUID = UUID(uuidString: params.blockID) else {
            throw OMGControlError.invalidParams("Invalid block UUID `\(params.blockID)`")
        }
        let shouldFocus = params.focus ?? true

        // Case 1: Base PaneContentDeck overlay block -> move to another Base paneID
        if let overlayLookup = deckStore.lookup(blockID: blockUUID) {
            guard let targetPaneIDStr = params.targetPaneID,
                  let targetPaneUUID = UUID(uuidString: targetPaneIDStr) else {
                throw OMGControlError.invalidParams("Moving an overlay block requires `target_pane_id`")
            }
            let fromTab = overlayLookup.tabID?.uuidString ?? "default"
            let fromContainer = OMGControlBlockContainer.base(
                tabID: fromTab,
                paneID: overlayLookup.paneID.uuidString
            )
            let removed = deckStore.remove(overlayID: blockUUID, from: overlayLookup.paneID) ?? overlayLookup.item
            let targetTabUUID = params.targetTabID.flatMap(UUID.init(uuidString:)) ?? overlayLookup.tabID
            try deckStore.attach(removed, to: targetPaneUUID, tabID: targetTabUUID, activate: shouldFocus)
            let toContainer = OMGControlBlockContainer.base(
                tabID: targetTabUUID?.uuidString ?? fromTab,
                paneID: targetPaneUUID.uuidString
            )
            onEvent?(.moved(blockID: params.blockID, flavor: removed.flavor, from: fromContainer, to: toContainer))
            return makeBaseOverlayDescriptor(
                item: removed,
                paneID: targetPaneUUID.uuidString,
                tabID: toContainer.tabID,
                isFocused: shouldFocus
            )
        }

        // Case 2: Base terminal block -> move within Base (same tab or across tabs)
        if let (sourceController, sourceSurface) = findBaseSurface(id: blockUUID, in: controllers) {
            let targetController: TerminalController
            if let targetTabID = params.targetTabID, !targetTabID.isEmpty {
                guard let found = controllers.first(where: { $0.tabSessionID.uuidString == targetTabID }) else {
                    throw OMGControlError.notFound("Target tab `\(targetTabID)` not found")
                }
                targetController = found
            } else {
                targetController = sourceController
            }

            let direction = try parseSplitDirection(params.direction ?? "right")
            let fromContainer = OMGControlBlockContainer.base(
                tabID: sourceController.tabSessionID.uuidString,
                paneID: sourceSurface.id.uuidString
            )

            try reparentBaseSurface(
                sourceSurface,
                from: sourceController,
                to: targetController,
                targetPaneID: params.targetPaneID,
                direction: direction,
                focus: shouldFocus
            )

            let toContainer = OMGControlBlockContainer.base(
                tabID: targetController.tabSessionID.uuidString,
                paneID: sourceSurface.id.uuidString
            )
            onEvent?(.moved(blockID: sourceSurface.id.uuidString, flavor: .terminal, from: fromContainer, to: toContainer))
            return makeBaseTerminalDescriptor(
                surface: sourceSurface,
                tabID: targetController.tabSessionID.uuidString,
                isFocused: targetController.focusedSurface === sourceSurface
            )
        }

        // Case 3: Layer block -> move to another Layer (`target_layer_id`)
        let allStacks = controllers.map(\.tabLayerStack) + Array(fallbackLayerStacks.values)
        for sourceStack in allStacks {
            guard let sourceLayer = sourceStack.layer(containingBlockID: blockUUID),
                  let leaf = sourceLayer.layout.leaf(id: blockUUID) else {
                continue
            }
            guard let targetLayerIDStr = params.targetLayerID,
                  let targetLayerUUID = UUID(uuidString: targetLayerIDStr) else {
                throw OMGControlError.invalidParams("Moving a layer block requires `target_layer_id` (or use `block.dock` to move to Base)")
            }
            guard let targetStack = allStacks.first(where: { $0.layer(id: targetLayerUUID) != nil }),
                  let targetLayer = targetStack.layer(id: targetLayerUUID) else {
                throw OMGControlError.notFound("Target layer `\(targetLayerIDStr)` not found")
            }
            guard sourceLayer.id != targetLayer.id else {
                return makeLayerBlockDescriptor(
                    leaf: leaf,
                    layer: sourceLayer,
                    tabID: sourceStack.tabID.uuidString,
                    isFocused: sourceStack.focusedLayerID == sourceLayer.id && sourceLayer.activeBlock?.id == leaf.id,
                    surface: sourceStack.terminalSurfaces[leaf.id]
                )
            }

            let fromContainer = OMGControlBlockContainer.layer(
                tabID: sourceStack.tabID.uuidString,
                layerID: sourceLayer.id.uuidString,
                layerKey: sourceLayer.key
            )

            // Detach live terminal surface first so closing/updating source layer never releases its PTY.
            let detachedSurface = sourceStack.detachTerminalSurface(forBlockID: blockUUID)
            if let remaining = sourceLayer.layout.removing(blockID: blockUUID) {
                _ = try sourceStack.update(id: sourceLayer.id, layout: remaining)
            } else {
                _ = try sourceStack.close(id: sourceLayer.id)
            }

            let direction = try parseSplitDirection(params.direction ?? "right")
            let combinedRoot: OMGBlockTreeNode = switch direction {
            case .left:
                .horizontal(ratio: 0.5, first: .block(leaf), second: targetLayer.layout.root)
            case .right:
                .horizontal(ratio: 0.5, first: targetLayer.layout.root, second: .block(leaf))
            case .up:
                .vertical(ratio: 0.5, first: .block(leaf), second: targetLayer.layout.root)
            case .down:
                .vertical(ratio: 0.5, first: targetLayer.layout.root, second: .block(leaf))
            }

            if let detachedSurface {
                targetStack.attachTerminalSurface(detachedSurface, forBlockID: leaf.id)
            }
            let updatedTarget = try targetStack.update(id: targetLayer.id, layout: OMGBlockTree(root: combinedRoot))
            if shouldFocus {
                _ = try? targetStack.focus(id: updatedTarget.id, blockID: leaf.id)
            }

            let toContainer = OMGControlBlockContainer.layer(
                tabID: targetStack.tabID.uuidString,
                layerID: updatedTarget.id.uuidString,
                layerKey: updatedTarget.key
            )
            onEvent?(.moved(blockID: leaf.id.uuidString, flavor: leaf.flavor, from: fromContainer, to: toContainer))
            return makeLayerBlockDescriptor(
                leaf: leaf,
                layer: updatedTarget,
                tabID: targetStack.tabID.uuidString,
                isFocused: targetStack.focusedLayerID == updatedTarget.id && updatedTarget.activeBlock?.id == leaf.id,
                surface: detachedSurface
            )
        }

        throw OMGControlError.notFound("Block `\(params.blockID)` not found")
    }

    // MARK: - block.float (Base Terminal -> Floating Layer, Zero Surface/PTY Recreation)

    func floatBlock(
        params: OMGControlBlockFloatParams,
        controllers: [TerminalController],
        owner: String? = nil,
        ownerConnectionID: ObjectIdentifier? = nil
    ) throws -> OMGControlBlockFloatResult {
        guard let blockUUID = UUID(uuidString: params.blockID) else {
            throw OMGControlError.invalidParams("Invalid block UUID `\(params.blockID)`")
        }
        guard let (controller, surface) = findBaseSurface(id: blockUUID, in: controllers) else {
            throw OMGControlError.notFound("Base terminal block `\(params.blockID)` not found")
        }
        guard controller.surfaceTree.isSplit,
              let leafNode = controller.surfaceTree.find(id: surface.id) else {
            throw OMGControlError.invalidParams(
                "Cannot float the sole remaining Base pane in a tab"
            )
        }

        let bounds = params.bounds ?? TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)
        let options = params.layerOptions
        var leafOptions: [String: OMGControlJSON] = [:]
        if let descriptor = surface.runtimeDescriptor {
            leafOptions["session"] = .string("omgd")
            leafOptions["session_id"] = .string(surface.id.uuidString)
            leafOptions["runtime_identity"] = .string(descriptor.identity)
        }
        let leaf = OMGBlockLeaf(
            id: surface.id,
            flavor: .terminal,
            label: surface.title,
            options: leafOptions.isEmpty ? nil : leafOptions
        )
        let layout = OMGBlockTree(root: .block(leaf))

        // Validate BEFORE mutating `surfaceTree` so invalid params leave Base untouched.
        try TabLayerStack.validateLayerConfiguration(bounds: bounds, layout: layout, options: options)

        let tabID = controller.tabSessionID.uuidString
        let fromContainer = OMGControlBlockContainer.base(tabID: tabID, paneID: surface.id.uuidString)

        // 1. Remove leaf from Base SplitTree WITHOUT closing or recreating `surface` / PTY.
        let nextBaseTree = controller.surfaceTree.removing(leafNode)
        controller.surfaceTree = nextBaseTree

        // 2. Keep Metal rendering & presentation lease alive while hosted in TabLayerHostView.
        surface.presentation.authorize(layerPresentationLease)
        surface.updateSurfaceOcclusion(visible: true, hibernationEligible: false)

        // 3. Attach the exact same `Ghostty.SurfaceView` instance to TabLayerStack before opening.
        controller.tabLayerStack.attachTerminalSurface(surface, forBlockID: surface.id)
        let layer = try controller.tabLayerStack.open(
            bounds: bounds,
            layout: layout,
            options: options,
            owner: owner,
            ownerConnectionID: ownerConnectionID
        )

        if options.focus {
            controller.focusedSurface = surface
        }

        let toContainer = OMGControlBlockContainer.layer(
            tabID: tabID,
            layerID: layer.id.uuidString,
            layerKey: layer.key
        )
        onEvent?(.moved(blockID: surface.id.uuidString, flavor: .terminal, from: fromContainer, to: toContainer))

        let zIndex = controller.tabLayerStack.zIndex(of: layer.id) ?? 0
        let layerInfo = OMGControlLayerInfo.from(
            layer: layer,
            zIndex: zIndex,
            isFocused: controller.tabLayerStack.focusedLayerID == layer.id
        )
        let blockDescriptor = makeLayerBlockDescriptor(
            leaf: leaf,
            layer: layer,
            tabID: tabID,
            isFocused: controller.tabLayerStack.focusedLayerID == layer.id && layer.activeBlock?.id == leaf.id,
            surface: surface
        )
        return OMGControlBlockFloatResult(block: blockDescriptor, layer: layerInfo)
    }

    // MARK: - block.dock (Floating Layer Terminal -> Base SplitTree, Zero Surface/PTY Recreation)

    func dockBlock(
        params: OMGControlBlockDockParams,
        controllers: [TerminalController]
    ) throws -> OMGControlBlockDescriptor {
        guard let blockUUID = UUID(uuidString: params.blockID) else {
            throw OMGControlError.invalidParams("Invalid block UUID `\(params.blockID)`")
        }

        guard let sourceController = controllers.first(where: {
            $0.tabLayerStack.layer(containingBlockID: blockUUID) != nil
        }),
            let sourceLayer = sourceController.tabLayerStack.layer(containingBlockID: blockUUID),
            let leaf = sourceLayer.layout.leaf(id: blockUUID) else {
            throw OMGControlError.notFound("Layer block `\(params.blockID)` not found")
        }

        guard leaf.flavor == .terminal else {
            throw OMGControlError.invalidParams("Only `omg.terminal` blocks can be docked into Base SplitTree")
        }

        let targetController: TerminalController
        if let targetTabID = params.tabID, !targetTabID.isEmpty {
            guard let found = controllers.first(where: { $0.tabSessionID.uuidString == targetTabID }) else {
                throw OMGControlError.notFound("Target tab `\(targetTabID)` not found")
            }
            targetController = found
        } else {
            targetController = sourceController
        }

        let anchorSurface = try resolveBaseAnchorSurface(
            targetPaneID: params.targetPaneID,
            in: targetController,
            excluding: blockUUID
        )
        let direction = try parseSplitDirection(params.direction ?? "right")
        let shouldFocus = params.focus ?? true

        guard let surface = sourceController.tabLayerStack.terminalSurfaces[blockUUID] else {
            throw OMGControlError.unavailable("Layer terminal block `\(params.blockID)` has no attached SurfaceView")
        }

        let fromContainer = OMGControlBlockContainer.layer(
            tabID: sourceController.tabSessionID.uuidString,
            layerID: sourceLayer.id.uuidString,
            layerKey: sourceLayer.key
        )

        // 1. Detach live SurfaceView BEFORE mutating/closing the layer so `onSurfaceRelease`
        //    never closes or destroys the PTY!
        _ = sourceController.tabLayerStack.detachTerminalSurface(forBlockID: blockUUID)
        if let remaining = sourceLayer.layout.removing(blockID: blockUUID) {
            _ = try sourceController.tabLayerStack.update(id: sourceLayer.id, layout: remaining)
        } else {
            _ = try sourceController.tabLayerStack.close(id: sourceLayer.id)
        }

        // 2. Revoke the temporary layer lease and insert the exact same `SurfaceView`
        //    back into Base SplitTree (`didSet` automatically renews & authorizes Base lease).
        surface.presentation.revoke(layerPresentationLease)
        if let anchorSurface {
            targetController.surfaceTree = try targetController.surfaceTree.inserting(
                view: surface,
                at: anchorSurface,
                direction: direction
            )
        } else {
            targetController.surfaceTree = SplitTree(view: surface)
        }

        if shouldFocus {
            targetController.tabLayerStack.focusBase(surfaceID: surface.id)
            targetController.focusedSurface = surface
        }

        let toContainer = OMGControlBlockContainer.base(
            tabID: targetController.tabSessionID.uuidString,
            paneID: surface.id.uuidString
        )
        onEvent?(.moved(blockID: surface.id.uuidString, flavor: .terminal, from: fromContainer, to: toContainer))

        return makeBaseTerminalDescriptor(
            surface: surface,
            tabID: targetController.tabSessionID.uuidString,
            isFocused: targetController.focusedSurface === surface
        )
    }

    // MARK: - Section 5.3 Base Topology Helpers (pane.move, pane.swap, pane.resize)

    func movePane(
        params: OMGControlPaneMoveParams,
        controllers: [TerminalController]
    ) throws -> (surface: Ghostty.SurfaceView, targetController: TerminalController) {
        guard let paneUUID = UUID(uuidString: params.paneID),
              let (sourceController, sourceSurface) = findBaseSurface(id: paneUUID, in: controllers) else {
            throw OMGControlError.notFound("Base pane `\(params.paneID)` not found")
        }
        let targetController: TerminalController
        if let targetTabID = params.targetTabID, !targetTabID.isEmpty {
            guard let found = controllers.first(where: { $0.tabSessionID.uuidString == targetTabID }) else {
                throw OMGControlError.notFound("Target tab `\(targetTabID)` not found")
            }
            targetController = found
        } else {
            targetController = sourceController
        }
        let direction = try parseSplitDirection(params.direction ?? "right")
        try reparentBaseSurface(
            sourceSurface,
            from: sourceController,
            to: targetController,
            targetPaneID: params.targetPaneID,
            direction: direction,
            focus: params.focus ?? true
        )
        return (sourceSurface, targetController)
    }

    func swapPanes(
        params: OMGControlPaneSwapParams,
        controllers: [TerminalController]
    ) throws -> (first: Ghostty.SurfaceView, second: Ghostty.SurfaceView) {
        guard let firstUUID = UUID(uuidString: params.paneID),
              let (firstController, firstSurface) = findBaseSurface(id: firstUUID, in: controllers) else {
            throw OMGControlError.notFound("Base pane `\(params.paneID)` not found")
        }
        guard let secondUUID = UUID(uuidString: params.targetPaneID),
              let (secondController, secondSurface) = findBaseSurface(id: secondUUID, in: controllers) else {
            throw OMGControlError.notFound("Target Base pane `\(params.targetPaneID)` not found")
        }
        guard firstSurface !== secondSurface else {
            return (firstSurface, secondSurface)
        }
        guard firstController === secondController else {
            throw OMGControlError.invalidParams("`pane.swap` requires both panes to be in the same tab")
        }
        guard let root = firstController.surfaceTree.root else {
            throw OMGControlError.notFound("SplitTree is empty")
        }
        let swappedRoot = swapLeaves(in: root, first: firstSurface, second: secondSurface)
        firstController.surfaceTree = SplitTree(root: swappedRoot, zoomed: firstController.surfaceTree.zoomed)
        return (firstSurface, secondSurface)
    }

    func resizePane(
        params: OMGControlPaneResizeParams,
        controllers: [TerminalController]
    ) throws -> Ghostty.SurfaceView {
        guard let paneUUID = UUID(uuidString: params.paneID),
              let (controller, surface) = findBaseSurface(id: paneUUID, in: controllers),
              let node = controller.surfaceTree.find(id: surface.id) else {
            throw OMGControlError.notFound("Base pane `\(params.paneID)` not found")
        }
        let spatialDirection = try parseSpatialDirection(params.direction)
        let pixels = UInt16(min(params.amount, UInt32(UInt16.max)))
        let bounds = controller.window?.contentView?.bounds ?? CGRect(x: 0, y: 0, width: 1_200, height: 800)
        do {
            controller.surfaceTree = try controller.surfaceTree.resizing(
                node: node,
                by: pixels,
                in: spatialDirection,
                with: bounds
            )
        } catch {
            throw OMGControlError.invalidParams("Cannot resize pane in direction `\(params.direction)`")
        }
        return surface
    }

    // MARK: - Private Helpers

    private func reparentBaseSurface(
        _ surface: Ghostty.SurfaceView,
        from sourceController: TerminalController,
        to targetController: TerminalController,
        targetPaneID: String?,
        direction: SplitTree<Ghostty.SurfaceView>.NewDirection,
        focus: Bool
    ) throws {
        guard let sourceNode = sourceController.surfaceTree.find(id: surface.id) else {
            throw OMGControlError.notFound("Source pane `\(surface.id.uuidString)` not found in Base SplitTree")
        }
        if sourceController === targetController {
            guard sourceController.surfaceTree.isSplit else {
                throw OMGControlError.invalidParams("Cannot move the sole pane within the same tab")
            }
            let anchor = try resolveBaseAnchorSurface(
                targetPaneID: targetPaneID,
                in: targetController,
                excluding: surface.id
            )
            guard let anchor else {
                throw OMGControlError.notFound("No target anchor pane found")
            }
            let withoutSource = sourceController.surfaceTree.removing(sourceNode)
            sourceController.surfaceTree = try withoutSource.inserting(view: surface, at: anchor, direction: direction)
        } else {
            guard sourceController.surfaceTree.isSplit else {
                throw OMGControlError.invalidParams("Cannot move the sole remaining Base pane out of its tab")
            }
            let anchor = try resolveBaseAnchorSurface(
                targetPaneID: targetPaneID,
                in: targetController,
                excluding: surface.id
            )
            sourceController.surfaceTree = sourceController.surfaceTree.removing(sourceNode)
            if let anchor {
                targetController.surfaceTree = try targetController.surfaceTree.inserting(
                    view: surface,
                    at: anchor,
                    direction: direction
                )
            } else {
                targetController.surfaceTree = SplitTree(view: surface)
            }
        }
        if focus {
            targetController.focusedSurface = surface
        }
    }

    private func resolveBaseAnchorSurface(
        targetPaneID: String?,
        in controller: TerminalController,
        excluding excludedID: UUID
    ) throws -> Ghostty.SurfaceView? {
        if let targetPaneID, !targetPaneID.isEmpty {
            guard let uuid = UUID(uuidString: targetPaneID),
                  let surface = controller.surfaceTree.first(where: { $0.id == uuid && $0.id != excludedID }) else {
                throw OMGControlError.notFound("Target Base pane `\(targetPaneID)` not found")
            }
            return surface
        }
        if let focused = controller.focusedSurface,
           focused.id != excludedID,
           controller.surfaceTree.contains(focused) {
            return focused
        }
        return controller.surfaceTree.first(where: { $0.id != excludedID })
    }

    private func findBaseSurface(
        id: UUID,
        in controllers: [TerminalController]
    ) -> (TerminalController, Ghostty.SurfaceView)? {
        for controller in controllers {
            if let surface = controller.surfaceTree.first(where: { $0.id == id }) {
                return (controller, surface)
            }
        }
        return nil
    }

    private func findSurface(id: String, in controllers: [TerminalController]) -> Ghostty.SurfaceView? {
        guard let uuid = UUID(uuidString: id) else { return nil }
        for controller in controllers {
            if let surface = controller.allTabSurfaces.first(where: { $0.id == uuid }) {
                return surface
            }
        }
        return nil
    }

    private func swapLeaves(
        in node: SplitTree<Ghostty.SurfaceView>.Node,
        first: Ghostty.SurfaceView,
        second: Ghostty.SurfaceView
    ) -> SplitTree<Ghostty.SurfaceView>.Node {
        switch node {
        case .leaf(let view):
            if view === first { return .leaf(view: second) }
            if view === second { return .leaf(view: first) }
            return node
        case .split(let split):
            return .split(.init(
                direction: split.direction,
                ratio: split.ratio,
                left: swapLeaves(in: split.left, first: first, second: second),
                right: swapLeaves(in: split.right, first: first, second: second)
            ))
        }
    }

    private func replaceWidgetLeaf(
        in node: OMGBlockTreeNode,
        blockID: UUID,
        contentJSON: OMGControlJSON,
        label: String?
    ) -> OMGBlockTreeNode {
        switch node {
        case .block(var leaf):
            if leaf.id == blockID {
                var opts = leaf.options ?? [:]
                opts["content"] = contentJSON
                leaf.options = opts
                if let label {
                    leaf.label = label
                }
            }
            return .block(leaf)
        case .horizontal(let ratio, let first, let second):
            return .horizontal(
                ratio: ratio,
                first: replaceWidgetLeaf(in: first, blockID: blockID, contentJSON: contentJSON, label: label),
                second: replaceWidgetLeaf(in: second, blockID: blockID, contentJSON: contentJSON, label: label)
            )
        case .vertical(let ratio, let first, let second):
            return .vertical(
                ratio: ratio,
                first: replaceWidgetLeaf(in: first, blockID: blockID, contentJSON: contentJSON, label: label),
                second: replaceWidgetLeaf(in: second, blockID: blockID, contentJSON: contentJSON, label: label)
            )
        }
    }

    private func decodeSubParams<T: Decodable>(
        _ type: T.Type,
        from params: OMGControlJSON?,
        paneID: String
    ) throws -> T {
        var dict: [String: OMGControlJSON]
        if case .object(let existing) = params {
            dict = existing
        } else {
            dict = [:]
        }
        dict["pane"] = .string(paneID)
        let data = try JSONEncoder().encode(OMGControlJSON.object(dict))
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func parseSplitDirection(_ raw: String) throws -> SplitTree<Ghostty.SurfaceView>.NewDirection {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "left": .left
        case "right": .right
        case "up": .up
        case "down": .down
        default:
            throw OMGControlError.invalidParams("Invalid direction `\(raw)`; expected left|right|up|down")
        }
    }

    private func parseSpatialDirection(_ raw: String) throws -> SplitTree<Ghostty.SurfaceView>.Spatial.Direction {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "left": .left
        case "right": .right
        case "up": .up
        case "down": .down
        default:
            throw OMGControlError.invalidParams("Invalid direction `\(raw)`; expected left|right|up|down")
        }
    }

    private func makeBaseTerminalDescriptor(
        surface: Ghostty.SurfaceView,
        tabID: String,
        isFocused: Bool
    ) -> OMGControlBlockDescriptor {
        OMGControlBlockDescriptor(
            id: surface.id.uuidString,
            flavor: .terminal,
            container: .base(tabID: tabID, paneID: surface.id.uuidString),
            label: surface.title,
            isFocused: isFocused,
            content: OMGControlBlockContentInfo(
                paneID: surface.id.uuidString,
                sessionID: surface.runtimeDescriptor != nil ? surface.id.uuidString : nil,
                title: surface.title,
                cwd: surface.pwd
            )
        )
    }

    private func makeBaseOverlayDescriptor(
        item: PaneOverlayItem,
        paneID: String,
        tabID: String,
        isFocused: Bool
    ) -> OMGControlBlockDescriptor {
        OMGControlBlockDescriptor(
            id: item.id.uuidString,
            flavor: item.flavor,
            container: .base(tabID: tabID, paneID: paneID),
            label: item.label,
            isFocused: isFocused,
            content: OMGControlBlockContentInfo(
                paneID: paneID,
                path: item.content.documentPath,
                line: item.content.documentLine.map { UInt32(max(0, $0)) },
                owner: item.owner
            )
        )
    }

    private func makeLayerBlockDescriptor(
        leaf: OMGBlockLeaf,
        layer: TabLayer,
        tabID: String,
        isFocused: Bool,
        surface: Ghostty.SurfaceView?
    ) -> OMGControlBlockDescriptor {
        OMGControlBlockDescriptor(
            id: leaf.id.uuidString,
            flavor: leaf.flavor,
            container: .layer(tabID: tabID, layerID: layer.id.uuidString, layerKey: layer.key),
            label: leaf.label ?? surface?.title,
            isFocused: isFocused,
            content: OMGControlBlockContentInfo(
                paneID: leaf.flavor == .terminal ? leaf.id.uuidString : nil,
                sessionID: leaf.sessionID ?? (surface?.runtimeDescriptor != nil ? surface?.id.uuidString : nil),
                path: leaf.documentPath,
                title: surface?.title,
                cwd: surface?.pwd,
                owner: layer.owner
            )
        )
    }
}
