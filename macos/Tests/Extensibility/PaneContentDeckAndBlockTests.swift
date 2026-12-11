import AppKit
import SwiftUI
import Testing

@testable import Ghostty

@MainActor
struct PaneContentDeckAndBlockTests {
    // MARK: - 1. PaneContentDeck Attach / Uncover / Reveal / Native Hiding

    @Test func paneContentDeckAttachUncoverEditorViewerWidget() throws {
        let store = PaneContentDeckStore()
        let paneID = UUID()
        let tabID = UUID()

        var createdIDs: [UUID] = []
        var closedIDs: [UUID] = []
        store.onBlockCreated = { item, _, _ in createdIDs.append(item.id) }
        store.onBlockClosed = { item, _, _ in closedIDs.append(item.id) }

        let editorOverlay = PaneOverlayItem(
            label: "main.swift",
            owner: "user",
            content: .editor(path: "/tmp/main.swift", line: 42)
        )
        let viewerOverlay = PaneOverlayItem(
            label: "README.md",
            owner: "user",
            content: .viewer(path: "/tmp/README.md")
        )
        let widgetOverlay = PaneOverlayItem(
            label: "Metrics",
            owner: "plugin:metrics",
            content: .widget(
                node: .text(text: "CPU 12%", style: .body, tone: nil),
                onAction: "metrics.action"
            )
        )

        try store.attach(editorOverlay, to: paneID, tabID: tabID, activate: true)
        #expect(store.isCovered(paneID: paneID))
        #expect(store.activeOverlay(for: paneID)?.id == editorOverlay.id)

        try store.attach(viewerOverlay, to: paneID, tabID: tabID, activate: true)
        #expect(store.activeOverlay(for: paneID)?.id == viewerOverlay.id)

        try store.attach(widgetOverlay, to: paneID, tabID: tabID, activate: true)
        #expect(store.activeOverlay(for: paneID)?.id == widgetOverlay.id)
        #expect(store.overlays(for: paneID).count == 3)
        #expect(createdIDs == [editorOverlay.id, viewerOverlay.id, widgetOverlay.id])

        // User can always uncover back to the underlying terminal.
        store.uncover(paneID: paneID)
        #expect(!store.isCovered(paneID: paneID))
        #expect(store.activeOverlay(for: paneID) == nil)
        #expect(store.overlays(for: paneID).count == 3)

        // User can reveal a previously attached overlay again.
        store.reveal(overlayID: viewerOverlay.id, for: paneID)
        #expect(store.isCovered(paneID: paneID))
        #expect(store.activeOverlay(for: paneID)?.id == viewerOverlay.id)

        // Updating a widget overlay mutates its InspectorNode in place.
        let updated = try store.updateWidget(
            blockID: widgetOverlay.id,
            node: .text(text: "CPU 48%", style: .headline, tone: nil),
            label: "Metrics (Live)"
        )
        #expect(updated.label == "Metrics (Live)")
        #expect(updated.content.widgetNode == .text(text: "CPU 48%", style: .headline, tone: nil))

        // Removing overlays emits closed callbacks and cleans up the deck entry.
        _ = store.remove(overlayID: viewerOverlay.id, from: paneID)
        #expect(closedIDs == [viewerOverlay.id])
        store.removeAll(for: paneID)
        #expect(store.overlays(for: paneID).isEmpty)
        #expect(closedIDs.count == 3)
    }

    @Test func paneContentDeckControllerKeepsTerminalMountedWhileOverlayVisible() throws {
        let controller = PaneContentDeckController()
        let overlayID = UUID()
        let items: [PaneContentDeckItem] = [
            PaneContentDeckItem(id: .terminal, content: AnyView(Text("terminal"))),
            PaneContentDeckItem(id: .overlay(overlayID), content: AnyView(Text("widget"))),
        ]

        controller.update(items: items, selectedID: .overlay(overlayID))
        let terminalHost = try #require(controller.hosts[.terminal])
        let overlayHost = try #require(controller.hosts[.overlay(overlayID)])
        #expect(terminalHost.isHidden)
        #expect(!overlayHost.isHidden)

        // Uncovering back to terminal preserves exact NSView hierarchy.
        controller.update(items: items, selectedID: .terminal)
        #expect(!terminalHost.isHidden)
        #expect(overlayHost.isHidden)
        #expect(controller.hosts[.terminal] === terminalHost)
        #expect(controller.hosts[.overlay(overlayID)] === overlayHost)
    }

    // MARK: - 2. Sidecar Persistence & paneID Remapping

    @Test func paneContentDeckSidecarEncodeDecodeAndRemapping() throws {
        let store = PaneContentDeckStore()
        let basePaneID = UUID()
        let tabID = UUID()

        let widget = PaneOverlayItem(
            label: "Status",
            owner: "user",
            content: .widget(node: .text(text: "OK", style: .body, tone: nil), onAction: nil)
        )
        let viewer = PaneOverlayItem(
            label: "Doc",
            owner: "user",
            content: .viewer(path: "/tmp/doc.md")
        )
        try store.attach(widget, to: basePaneID, tabID: tabID, activate: false)
        try store.attach(viewer, to: basePaneID, tabID: tabID, activate: true)

        let baseJSON = """
        {"focusedSurface":"\(basePaneID.uuidString)","surfaceTree":{"version":1,"root":{"view":{"pwd":"/tmp","uuid":"\(basePaneID.uuidString)"}}}}
        """
        var sessionState = try JSONDecoder().decode(
            TerminalWorkspaceSessionState.self,
            from: Data(baseJSON.utf8)
        )
        sessionState.paneContentDecks = store.persistedDescriptors(forPaneIDs: [basePaneID])

        // Encode/decode round-trip preserves SplitTree version == 1 and sidecar overlays.
        let encoded = try JSONEncoder().encode(sessionState)
        let decoded = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: encoded)
        #expect(decoded.surfaceTree.version == 1)
        #expect(decoded.paneContentDecks?.count == 1)
        #expect(decoded.paneContentDecks?.first?.paneID == basePaneID.uuidString)
        #expect(decoded.paneContentDecks?.first?.activeOverlayID == viewer.id.uuidString)
        #expect(decoded.paneContentDecks?.first?.overlays.count == 2)

        // prepareRuntimeQuit remaps paneID in paneContentDecks.
        let quitPaneID = UUID()
        let quitReplacement = SessionRuntimeQuitReplacement(
            pane: quitPaneID,
            descriptor: SessionRuntimeDescriptor(connection: nil, revision: "rev-2", policy: .init()),
            create: false
        )
        sessionState.prepareRuntimeQuit([basePaneID: quitReplacement])
        #expect(sessionState.paneContentDecks?.first?.paneID == quitPaneID.uuidString)

        // remapPaneIDsForRestoreTabs remaps paneID to match the restored Base SplitTree leaf.
        sessionState.remapPaneIDsForRestoreTabs()
        let restoredBasePaneID = try #require(sessionState.surfaceTree.root?.panes.first?.uuid)
        #expect(restoredBasePaneID != quitPaneID.uuidString)
        #expect(sessionState.paneContentDecks?.first?.paneID == restoredBasePaneID)

        // Restoring into a fresh PaneContentDeckStore repopulates overlays and active selection.
        let restoredStore = PaneContentDeckStore()
        restoredStore.restorePersistedDescriptors(sessionState.paneContentDecks ?? [], tabID: tabID)
        let restoredUUID = try #require(UUID(uuidString: restoredBasePaneID))
        #expect(restoredStore.overlays(for: restoredUUID).count == 2)
        #expect(restoredStore.activeOverlay(for: restoredUUID)?.id == viewer.id)
    }

    // MARK: - 3. block.list, block.describe, block.call, block.move

    @Test func blockListDescribeCallAndMoveAcrossBaseAndLayers() throws {
        let tabID = UUID()
        let paneA = UUID()
        let paneB = UUID()
        let backend = BlockTestMockBackend(tabID: tabID, paneIDs: [paneA, paneB])
        let deckStore = PaneContentDeckStore()
        let coordinator = BlockCoordinator(deckStore: deckStore)

        var events: [OMGBlockEvent] = []
        coordinator.onEvent = { events.append($0) }

        // Attach a Base widget overlay on paneA.
        let baseWidget = PaneOverlayItem(
            label: "Build",
            owner: "user",
            content: .widget(node: .text(text: "Idle", style: .body, tone: nil), onAction: nil)
        )
        try deckStore.attach(baseWidget, to: paneA, tabID: tabID, activate: true)

        // Open two Layers in a fallback TabLayerStack.
        let stack = TabLayerStack(tabID: tabID)
        let layerWidgetLeaf = OMGBlockLeaf(
            flavor: .widget,
            label: "Inspector",
            options: ["content": .object(["kind": .string("text"), "text": .string("Hello")])]
        )
        let layer1 = try stack.open(
            bounds: TabLayerBounds(x: 0.1, y: 0.1, width: 0.5, height: 0.5),
            layout: OMGBlockTree(root: .block(layerWidgetLeaf))
        )
        let layer2Leaf = OMGBlockLeaf(
            flavor: .widget,
            label: "Target",
            options: ["content": .object(["kind": .string("text"), "text": .string("Target")])]
        )
        let layer2 = try stack.open(
            bounds: TabLayerBounds(x: 0.2, y: 0.2, width: 0.5, height: 0.5),
            layout: OMGBlockTree(root: .block(layer2Leaf))
        )
        let fallbackStacks = [tabID.uuidString: stack]

        // block.list returns 2 Base terminals + 1 Base widget + 2 Layer widgets = 5 blocks.
        let allBlocks = coordinator.listBlocks(
            params: OMGControlBlockListParams(),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(allBlocks.count == 5)

        let widgetBlocks = coordinator.listBlocks(
            params: OMGControlBlockListParams(flavor: .widget),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(widgetBlocks.count == 3)

        let layerBlocks = coordinator.listBlocks(
            params: OMGControlBlockListParams(containerKind: "layer", layerID: layer1.id.uuidString),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(layerBlocks.count == 1)
        #expect(layerBlocks.first?.id == layerWidgetLeaf.id.uuidString)

        // block.describe finds any block and throws notFound for unknown IDs.
        let described = try coordinator.describeBlock(
            blockID: paneA.uuidString,
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(described.flavor == .terminal)
        #expect(described.container == .base(tabID: tabID.uuidString, paneID: paneA.uuidString))

        #expect(throws: OMGControlError.self) {
            _ = try coordinator.describeBlock(
                blockID: UUID().uuidString,
                backend: backend,
                controllers: [],
                fallbackLayerStacks: fallbackStacks
            )
        }

        // block.call on terminal: title, pwd, process, size, read (capability checked), send (capability checked).
        var checkedCapabilities: [OMGControlCapability] = []
        let titleRes = try coordinator.callBlock(
            params: OMGControlBlockCallParams(blockID: paneA.uuidString, method: "title", params: nil),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { checkedCapabilities.append($0) }
        )
        #expect(titleRes.result == .object(["title": .string("shell-\(paneA.uuidString.prefix(4))")]))

        let pwdRes = try coordinator.callBlock(
            params: OMGControlBlockCallParams(blockID: paneA.uuidString, method: "pwd", params: nil),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { checkedCapabilities.append($0) }
        )
        #expect(pwdRes.result == .object(["pwd": .string("/tmp")]))

        let sizeRes = try coordinator.callBlock(
            params: OMGControlBlockCallParams(blockID: paneA.uuidString, method: "size", params: nil),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { checkedCapabilities.append($0) }
        )
        #expect(sizeRes.result == .object(["cols": .int(120), "rows": .int(40)]))

        let readRes = try coordinator.callBlock(
            params: OMGControlBlockCallParams(blockID: paneA.uuidString, method: "read", params: nil),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { checkedCapabilities.append($0) }
        )
        #expect(checkedCapabilities == [.paneRead])
        if case .object(let dict) = readRes.result {
            #expect(dict["text"] == .string("mock-screen-output"))
        } else {
            Issue.record("Expected object result from terminal block.call read")
        }

        let sendRes = try coordinator.callBlock(
            params: OMGControlBlockCallParams(
                blockID: paneA.uuidString,
                method: "send",
                params: .object(["text": .string("ls\n")])
            ),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { checkedCapabilities.append($0) }
        )
        #expect(checkedCapabilities == [.paneRead, .paneWrite])
        #expect(sendRes.result == .object(["pane_id": .string(paneA.uuidString), "sent_bytes": .int(3)]))

        // Capability denial is enforced on block.call read/send.
        #expect(throws: OMGControlError.self) {
            _ = try coordinator.callBlock(
                params: OMGControlBlockCallParams(blockID: paneA.uuidString, method: "read", params: nil),
                backend: backend,
                controllers: [],
                fallbackLayerStacks: fallbackStacks,
                checkCapability: { _ in throw OMGControlError.capabilityDenied("denied") }
            )
        }

        // block.call widget `update` on both Base overlay widget and Layer widget.
        let baseUpdate = try coordinator.callBlock(
            params: OMGControlBlockCallParams(
                blockID: baseWidget.id.uuidString,
                method: "update",
                params: .object([
                    "content": .object(["kind": .string("text"), "text": .string("Running")]),
                    "label": .string("Build (Active)"),
                ])
            ),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { _ in }
        )
        #expect(baseUpdate.result == .object(["updated": .bool(true), "block_id": .string(baseWidget.id.uuidString)]))
        #expect(deckStore.activeOverlay(for: paneA)?.label == "Build (Active)")

        let layerUpdate = try coordinator.callBlock(
            params: OMGControlBlockCallParams(
                blockID: layerWidgetLeaf.id.uuidString,
                method: "update",
                params: .object([
                    "content": .object(["kind": .string("text"), "text": .string("Updated Layer Widget")]),
                ])
            ),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks,
            checkCapability: { _ in }
        )
        #expect(layerUpdate.result == .object(["updated": .bool(true), "block_id": .string(layerWidgetLeaf.id.uuidString)]))

        // block.move: move Base overlay block from paneA -> paneB.
        let movedBaseOverlay = try coordinator.moveBlock(
            params: OMGControlBlockMoveParams(
                blockID: baseWidget.id.uuidString,
                targetTabID: tabID.uuidString,
                targetPaneID: paneB.uuidString,
                targetLayerID: nil,
                direction: nil,
                focus: true
            ),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(movedBaseOverlay.container == .base(tabID: tabID.uuidString, paneID: paneB.uuidString))
        #expect(deckStore.overlays(for: paneA).isEmpty)
        #expect(deckStore.activeOverlay(for: paneB)?.id == baseWidget.id)

        // block.move: move Layer widget from layer1 -> layer2.
        let movedLayerBlock = try coordinator.moveBlock(
            params: OMGControlBlockMoveParams(
                blockID: layerWidgetLeaf.id.uuidString,
                targetTabID: nil,
                targetPaneID: nil,
                targetLayerID: layer2.id.uuidString,
                direction: "right",
                focus: true
            ),
            backend: backend,
            controllers: [],
            fallbackLayerStacks: fallbackStacks
        )
        #expect(movedLayerBlock.container == .layer(tabID: tabID.uuidString, layerID: layer2.id.uuidString, layerKey: nil))
        #expect(stack.layer(id: layer1.id) == nil)
        #expect(stack.layer(id: layer2.id)?.layout.blockCount == 2)

        let movedEvents = events.filter {
            if case .moved = $0 { return true }
            return false
        }
        #expect(movedEvents.count == 2)
    }

    // MARK: - 4. block.float & block.dock Preserving SurfaceView Identity (Zero PTY Recreation)

    @Test func blockFloatAndDockPreserveSurfaceViewIdentityAndEmitMovedEvents() throws {
        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        guard let coreApp = app.app else {
            Issue.record("Ghostty core app unavailable in test harness")
            return
        }

        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config)
        let window = try #require(controller.window)
        let secondSurface = Ghostty.SurfaceView(coreApp, baseConfig: config)
        defer {
            window.delegate = nil
            window.close()
        }

        let primarySurface = try #require(controller.surfaceTree.first)
        let coordinator = BlockCoordinator(deckStore: PaneContentDeckStore())
        var movedEvents: [(blockID: String, from: OMGControlBlockContainer, to: OMGControlBlockContainer)] = []
        coordinator.onEvent = { event in
            if case .moved(let blockID, _, let from, let to) = event {
                movedEvents.append((blockID, from, to))
            }
        }

        // Cannot float the sole remaining Base pane (would empty SplitTree and close window).
        #expect(throws: OMGControlError.self) {
            _ = try coordinator.floatBlock(
                params: OMGControlBlockFloatParams(blockID: primarySurface.id.uuidString),
                controllers: [controller]
            )
        }

        // Split Base so we have 2 panes, then float `secondSurface`.
        controller.surfaceTree = try controller.surfaceTree.inserting(
            view: secondSurface,
            at: primarySurface,
            direction: .right
        )
        let originalObjectID = ObjectIdentifier(secondSurface)
        let originalUUID = secondSurface.id

        let floatResult = try coordinator.floatBlock(
            params: OMGControlBlockFloatParams(
                blockID: originalUUID.uuidString,
                bounds: TabLayerBounds(x: 0.15, y: 0.15, width: 0.7, height: 0.7),
                focus: true,
                key: "floated-term"
            ),
            controllers: [controller],
            owner: "user"
        )

        // Verify SurfaceView moved from Base -> Layer with ZERO recreation.
        #expect(!controller.surfaceTree.contains(secondSurface))
        let layerSurface = try #require(controller.tabLayerStack.terminalSurfaces[originalUUID])
        #expect(ObjectIdentifier(layerSurface) == originalObjectID)
        #expect(layerSurface === secondSurface)
        #expect(layerSurface.id == originalUUID)
        #expect(layerSurface.presentation.lease === coordinator.layerPresentationLease)
        #expect(floatResult.layer.key == "floated-term")
        #expect(floatResult.block.container == .layer(
            tabID: controller.tabSessionID.uuidString,
            layerID: floatResult.layer.id,
            layerKey: "floated-term"
        ))

        // Verify `block.moved` event emitted for Base -> Layer.
        #expect(movedEvents.count == 1)
        #expect(movedEvents[0].blockID == originalUUID.uuidString)
        #expect(movedEvents[0].from == .base(tabID: controller.tabSessionID.uuidString, paneID: originalUUID.uuidString))
        #expect(movedEvents[0].to == floatResult.block.container)

        // Now dock the floated terminal back into Base SplitTree.
        let dockedDescriptor = try coordinator.dockBlock(
            params: OMGControlBlockDockParams(
                blockID: originalUUID.uuidString,
                tabID: controller.tabSessionID.uuidString,
                targetPaneID: primarySurface.id.uuidString,
                direction: "down",
                focus: true
            ),
            controllers: [controller]
        )

        // Verify SurfaceView moved from Layer -> Base with ZERO recreation and Base lease restored.
        #expect(controller.tabLayerStack.isEmpty)
        #expect(controller.tabLayerStack.terminalSurfaces[originalUUID] == nil)
        let restoredBaseSurface = try #require(controller.surfaceTree.first(where: { $0.id == originalUUID }))
        #expect(ObjectIdentifier(restoredBaseSurface) == originalObjectID)
        #expect(restoredBaseSurface === secondSurface)
        #expect(restoredBaseSurface.presentation.lease === controller.surfacePresentationLease)
        #expect(dockedDescriptor.container == .base(
            tabID: controller.tabSessionID.uuidString,
            paneID: originalUUID.uuidString
        ))

        // Verify `block.moved` event emitted for Layer -> Base.
        #expect(movedEvents.count == 2)
        #expect(movedEvents[1].from == floatResult.block.container)
        #expect(movedEvents[1].to == dockedDescriptor.container)
    }

    // MARK: - 5. Wire DTO Contract Alignment (#62)

    @Test func phase5WireDTOsMatchControlProtocolContract() throws {
        // BlockFloatParams with flattened LayerOptions + array bounds
        let floatJSON = """
        {
          "block_id": "11111111-1111-1111-1111-111111111111",
          "bounds": [0.1, 0.2, 0.6, 0.5],
          "modal": true,
          "escape": "close",
          "outside_click": "ignore",
          "on_close": "detach",
          "persist": true,
          "focus": false,
          "key": "scratch"
        }
        """
        let decodedFloat = try JSONDecoder().decode(OMGControlBlockFloatParams.self, from: Data(floatJSON.utf8))
        #expect(decodedFloat.blockID == "11111111-1111-1111-1111-111111111111")
        #expect(decodedFloat.bounds == TabLayerBounds(x: 0.1, y: 0.2, width: 0.6, height: 0.5))
        #expect(decodedFloat.layerOptions.modal == true)
        #expect(decodedFloat.layerOptions.escape == .close)
        #expect(decodedFloat.layerOptions.outsideClick == .ignore)
        #expect(decodedFloat.layerOptions.onClose == .detach)
        #expect(decodedFloat.layerOptions.persist == true)
        #expect(decodedFloat.layerOptions.focus == false)
        #expect(decodedFloat.layerOptions.key == "scratch")

        // BlockContainer tagged by "kind"
        let baseContainer = OMGControlBlockContainer.base(tabID: "tab-1", paneID: "pane-1")
        let encodedBase = try OMGControlJSON.from(baseContainer)
        #expect(encodedBase == .object([
            "kind": .string("base"),
            "tab_id": .string("tab-1"),
            "pane_id": .string("pane-1"),
        ]))

        let layerContainer = OMGControlBlockContainer.layer(tabID: "tab-1", layerID: "layer-1", layerKey: "k1")
        let encodedLayer = try OMGControlJSON.from(layerContainer)
        #expect(encodedLayer == .object([
            "kind": .string("layer"),
            "tab_id": .string("tab-1"),
            "layer_id": .string("layer-1"),
            "layer_key": .string("k1"),
        ]))

        // API Catalog includes all Phase 5 methods with expected capabilities.
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockList) == nil)
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockDescribe) == nil)
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockCall) == nil)
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockMove) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockFloat) == .layer)
        #expect(OMGControlAPICatalog.requiredCapability(for: .blockDock) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .tabMove) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .paneMove) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .paneSwap) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .paneResize) == .topologyWrite)
    }
}

// MARK: - Minimal Mock Host Backend for Headless Block Tests

@MainActor
private final class BlockTestMockBackend: OMGControlHostBackend {
    let tabID: UUID
    let paneIDs: [UUID]

    init(tabID: UUID, paneIDs: [UUID]) {
        self.tabID = tabID
        self.paneIDs = paneIDs
    }

    func listWorkspaces() -> [OMGControlWorkspaceInfo] { [] }
    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo {
        throw OMGControlError.unavailable("unused")
    }
    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo {
        throw OMGControlError.unavailable("unused")
    }
    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] { [] }
    func newWindow(_ params: OMGControlWindowNewParams) throws -> (
        window: OMGControlWindowInfo,
        tab: OMGControlTabInfo,
        pane: OMGControlPaneInfo
    ) {
        throw OMGControlError.unavailable("unused")
    }
    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo {
        throw OMGControlError.unavailable("unused")
    }
    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String {
        throw OMGControlError.unavailable("unused")
    }
    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] { [] }
    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        throw OMGControlError.unavailable("unused")
    }
    func focusTab(id: String) throws -> OMGControlTabInfo {
        throw OMGControlError.unavailable("unused")
    }
    func closeTab(_ params: OMGControlTabTargetParams) throws -> String {
        throw OMGControlError.unavailable("unused")
    }

    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] {
        paneIDs.enumerated().map { idx, id in
            OMGControlPaneInfo(
                id: id.uuidString,
                tabID: tabID.uuidString,
                windowID: "win-1",
                workspaceID: "ws-1",
                title: "shell-\(id.uuidString.prefix(4))",
                cwd: "/tmp",
                isFocused: idx == 0,
                isZoomed: false,
                isReadonly: false,
                isParked: false,
                processExited: false,
                blocksProgrammaticInput: false,
                cols: 120,
                rows: 40
            )
        }
    }

    func splitPane(_ params: OMGControlPaneSplitParams, waitAfterCommand: Bool) throws -> (
        pane: OMGControlPaneInfo,
        tabID: String,
        windowID: String?
    ) {
        throw OMGControlError.unavailable("unused")
    }
    func focusPane(id: String) throws -> OMGControlPaneInfo {
        throw OMGControlError.unavailable("unused")
    }
    func closePane(_ params: OMGControlPaneTargetParams) throws -> String {
        throw OMGControlError.unavailable("unused")
    }
    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) {
        throw OMGControlError.unavailable("unused")
    }

    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        let paneID = params.pane ?? paneIDs[0].uuidString
        return (paneID, (params.text ?? "").utf8.count)
    }

    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        OMGControlPaneReadResult(
            paneID: params.pane ?? paneIDs[0].uuidString,
            scope: params.scope ?? "screen",
            text: "mock-screen-output",
            truncated: false,
            cols: 120,
            rows: 40
        )
    }

    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? {
        guard let id else { return nil }
        return listPanes(tab: nil, window: nil, workspace: nil, allWorkspaces: true)
            .first(where: { $0.id == id })
    }

    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? {
        ("mock-screen-output", false)
    }

    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool { false }
    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        ("0.30.0", "1.0.0", "test")
    }
}
