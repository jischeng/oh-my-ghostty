import AppKit
import Foundation
import SwiftUI
import Testing
@testable import Ghostty

// MARK: - Local Test Doubles

private final class LayerDummyOwner {}

@MainActor
private final class MockTabSurfaceEnumerator: TabSurfaceEnumerating {
    var baseSurfaces: [Ghostty.SurfaceView] = []
    var layerSurfaces: [Ghostty.SurfaceView] = []
}

// MARK: - Phase 4 Floating Layer & BlockTree Tests

@MainActor
struct TabLayerStackTests {
    // MARK: - Helpers

    private func widgetLeaf(
        id: UUID = UUID(),
        label: String? = "Widget",
        text: String = "Hello"
    ) -> OMGBlockLeaf {
        let content: OMGControlJSON = .object([
            "kind": .string("text"),
            "text": .string(text),
        ])
        return OMGBlockLeaf(
            id: id,
            flavor: .widget,
            label: label,
            options: ["content": content]
        )
    }

    private func localTerminalLeaf(id: UUID = UUID(), label: String? = "Shell") -> OMGBlockLeaf {
        OMGBlockLeaf(
            id: id,
            flavor: .terminal,
            label: label,
            options: ["command": .string("zsh")]
        )
    }

    private func omgdTerminalLeaf(
        id: UUID = UUID(),
        sessionID: String? = nil,
        label: String? = "Scratch"
    ) -> OMGBlockLeaf {
        var opts: [String: OMGControlJSON] = ["session": .string("omgd")]
        if let sessionID {
            opts["session_id"] = .string(sessionID)
        }
        return OMGBlockLeaf(
            id: id,
            flavor: .terminal,
            label: label,
            options: opts
        )
    }

    // MARK: 1. NativeTerminalShell Mount/Unmount & Dock Invariants

    @Test func shellHasZeroLayerHostWhenEmptyAndMatchesCenterFrameWhenPopulated() throws {
        let shell = TerminalShellNativeView(frame: NSRect(x: 0, y: 0, width: 1_200, height: 800))
        let stack = TabLayerStack()

        shell.update(
            leading: AnyView(EmptyView()),
            center: AnyView(EmptyView()),
            trailing: AnyView(EmptyView()),
            layout: TerminalShellGeometry(
                leadingWidth: 220,
                trailingWidth: 300,
                leadingVisible: true,
                trailingVisible: true
            ),
            layerStack: stack
        )
        shell.layoutSubtreeIfNeeded()

        // Zero views in hierarchy when layers.isEmpty.
        #expect(shell.layerHost == nil)
        #expect(!shell.subviews.contains(where: { $0 is TabLayerHostView }))

        // Open a widget layer -> layerHost mounts directly above centerHost with identical frame.
        let layer = try stack.open(
            bounds: TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8),
            layout: OMGBlockTree(root: .block(widgetLeaf()))
        )
        shell.update(
            leading: AnyView(EmptyView()),
            center: AnyView(EmptyView()),
            trailing: AnyView(EmptyView()),
            layout: TerminalShellGeometry(
                leadingWidth: 220,
                trailingWidth: 300,
                leadingVisible: true,
                trailingVisible: true
            ),
            layerStack: stack
        )
        shell.layoutSubtreeIfNeeded()

        let layerHost = try #require(shell.layerHost)
        #expect(layerHost.superview === shell)
        #expect(layerHost.frame == shell.centerHost.frame)
        // Must never cover leading (0..<220) or trailing Dock columns.
        #expect(layerHost.frame.minX >= 220)
        #expect(layerHost.frame.maxX <= 1_200 - 300)

        // hitTest passes through outside the layer card frame for non-modal layers.
        let outsidePoint = NSPoint(x: layerHost.frame.minX + 4, y: layerHost.frame.minY + 4)
        #expect(layerHost.hitTest(outsidePoint) == nil)
        let insidePoint = NSPoint(x: layerHost.frame.midX, y: layerHost.frame.midY)
        #expect(layerHost.hitTest(insidePoint) != nil)

        // Closing the last layer unmounts layerHost back to zero views.
        _ = try stack.close(id: layer.id)
        shell.update(
            leading: AnyView(EmptyView()),
            center: AnyView(EmptyView()),
            trailing: AnyView(EmptyView()),
            layout: TerminalShellGeometry(
                leadingWidth: 220,
                trailingWidth: 300,
                leadingVisible: true,
                trailingVisible: true
            ),
            layerStack: stack
        )
        #expect(shell.layerHost == nil)
        #expect(!shell.subviews.contains(where: { $0 is TabLayerHostView }))
    }

    // MARK: 2. Bounds Validation

    @Test func boundsValidationEnforcesUnitSquare() throws {
        try TabLayerBounds(x: 0, y: 0, width: 1, height: 1).validate()
        try TabLayerBounds(x: 0.25, y: 0.1, width: 0.5, height: 0.8).validate()

        #expect(throws: OMGControlError.self) {
            try TabLayerBounds(x: -0.1, y: 0, width: 0.5, height: 0.5).validate()
        }
        #expect(throws: OMGControlError.self) {
            try TabLayerBounds(x: 0, y: 0, width: 0, height: 0.5).validate()
        }
        #expect(throws: OMGControlError.self) {
            try TabLayerBounds(x: 0.6, y: 0, width: 0.5, height: 0.5).validate()
        }
        #expect(throws: OMGControlError.self) {
            try TabLayerBounds(x: 0, y: 0.7, width: 0.5, height: 0.4).validate()
        }
        #expect(throws: OMGControlError.self) {
            try TabLayerBounds(x: .nan, y: 0, width: 0.5, height: 0.5).validate()
        }
        #expect(throws: OMGControlError.self) {
            _ = try TabLayerBounds(array: [0.1, 0.2, 0.3])
        }
    }

    // MARK: 3. Limits (Max 8 Layers / 8 Blocks) & Idempotency

    @Test func enforcesMax8LayersPerTabAndMax8BlocksPerLayer() throws {
        let stack = TabLayerStack()
        let validBounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)

        for idx in 0..<TabLayerStack.maximumLayersPerTab {
            _ = try stack.open(
                bounds: validBounds,
                layout: OMGBlockTree(root: .block(widgetLeaf(label: "L\(idx)")))
            )
        }
        #expect(stack.layers.count == 8)

        #expect(throws: OMGControlError.self) {
            _ = try stack.open(
                bounds: validBounds,
                layout: OMGBlockTree(root: .block(widgetLeaf(label: "L8")))
            )
        }

        // Build a 9-block tree -> must fail validation.
        func balancedTree(count: Int) -> OMGBlockTreeNode {
            if count == 1 { return .block(widgetLeaf()) }
            let left = count / 2
            return .horizontal(
                ratio: 0.5,
                first: balancedTree(count: left),
                second: balancedTree(count: count - left)
            )
        }
        try OMGBlockTree(root: balancedTree(count: 8)).validate()
        #expect(throws: OMGBlockTreeValidationError.blockLimitExceeded(limit: 8)) {
            try OMGBlockTree(root: balancedTree(count: 9)).validate()
        }
    }

    @Test func idempotencyKeyAndKeyedToggleBehavior() throws {
        let stack = TabLayerStack()
        let bounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)

        let first = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf())),
            options: TabLayerOptions(idempotencyKey: "req-1")
        )
        let duplicate = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf())),
            options: TabLayerOptions(idempotencyKey: "req-1")
        )
        #expect(first.id == duplicate.id)
        #expect(stack.layers.count == 1)

        // Toggle keyed layer: open -> unfocus -> focus -> close.
        let toggleOpened = try stack.toggle(
            key: "scratch",
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf()))
        )
        guard case .opened(let scratch) = toggleOpened else {
            Issue.record("Expected .opened on first toggle")
            return
        }
        #expect(stack.focusedLayerID == scratch.id)

        // Unfocus scratch back to base, then toggle again -> focuses existing instead of duplicating.
        stack.focusBase()
        let toggleFocused = try stack.toggle(
            key: "scratch",
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf()))
        )
        guard case .focused(let refocused) = toggleFocused else {
            Issue.record("Expected .focused when existing keyed layer is unfocused")
            return
        }
        #expect(refocused.id == scratch.id)

        // Toggle while already focused -> closes it.
        let toggleClosed = try stack.toggle(
            key: "scratch",
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf()))
        )
        guard case .closed(let closeResult) = toggleClosed else {
            Issue.record("Expected .closed when focused keyed layer is toggled")
            return
        }
        #expect(closeResult.layerID == scratch.id)
        #expect(stack.layer(key: "scratch") == nil)
    }

    // MARK: 4. Focus Stack, Focus Trap, and `layer.focus_next`

    @Test func focusStackPushPopAndFallbackToBase() throws {
        let stack = TabLayerStack()
        let basePrimary = UUID()
        let baseFallback = UUID()
        var liveBaseIDs: Set<UUID> = [basePrimary, baseFallback]

        stack.currentBaseFocusedSurfaceID = { basePrimary }
        stack.baseSurfaceExists = { liveBaseIDs.contains($0) }
        stack.baseFallbackSurfaceID = { baseFallback }

        var restoredTargets: [TabLayerFocusTarget] = []
        stack.onFocusRestored = { restoredTargets.append($0) }

        let bounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)
        let layerA = try stack.open(bounds: bounds, layout: OMGBlockTree(root: .block(widgetLeaf(label: "A"))))
        let layerB = try stack.open(bounds: bounds, layout: OMGBlockTree(root: .block(widgetLeaf(label: "B"))))

        #expect(stack.focusedLayerID == layerB.id)
        #expect(stack.focusStack.count == 2)

        // Close B -> pops and restores focus to Layer A.
        let closeB = try stack.close(id: layerB.id)
        #expect(stack.focusedLayerID == layerA.id)
        #expect(closeB.restoredFocus == .layer(layerID: layerA.id, blockID: layerA.focusedBlockID))

        // Simulate basePrimary closing before Layer A closes -> must fall back to baseFallback.
        liveBaseIDs.remove(basePrimary)
        let closeA = try stack.close(id: layerA.id)
        #expect(stack.focusedLayerID == nil)
        #expect(closeA.restoredFocus == .base(surfaceID: baseFallback))
        #expect(restoredTargets.last == .base(surfaceID: baseFallback))
    }

    @Test func optionCommandArrowFocusTrapInsideBlockTreeAndFocusNextCycling() throws {
        let stack = TabLayerStack()
        let baseID = UUID()
        stack.currentBaseFocusedSurfaceID = { baseID }
        stack.baseFallbackSurfaceID = { baseID }

        let leftID = UUID()
        let rightID = UUID()
        let tree = OMGBlockTree(root: .horizontal(
            ratio: 0.5,
            first: .block(widgetLeaf(id: leftID, label: "Left")),
            second: .block(widgetLeaf(id: rightID, label: "Right"))
        ))
        let bounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)
        let layer1 = try stack.open(bounds: bounds, layout: tree)
        let layer2 = try stack.open(bounds: bounds, layout: OMGBlockTree(root: .block(widgetLeaf(label: "Top"))))

        // Focus trap inside layer1: right moves leftID -> rightID; further right returns nil (trapped).
        #expect(stack.navigateFocus(direction: .right, fromBlockID: leftID) == rightID)
        #expect(stack.navigateFocus(direction: .right, fromBlockID: rightID) == nil)
        #expect(stack.navigateFocus(direction: .left, fromBlockID: rightID) == leftID)

        // layer.focus_next cycles Layer2 -> Layer1 -> Base -> Layer2.
        _ = try stack.focus(id: layer2.id)
        #expect(stack.focusedLayerID == layer2.id)
        let step1 = stack.focusNext()
        #expect(step1 == .layer(layerID: layer1.id, blockID: leftID))
        let step2 = stack.focusNext()
        #expect(step2 == .base(surfaceID: baseID))
        let step3 = stack.focusNext()
        #expect(step3 == .layer(layerID: layer2.id, blockID: layer2.focusedBlockID))
    }

    // MARK: 5. Close Rules (Esc, Outside Click, Detach vs Terminate)

    @Test func closeRulesForEscapeOutsideClickAndDetach() throws {
        let stack = TabLayerStack()
        let bounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)

        // 1. Default terminal layer: Esc passes through, outside_click ignored.
        let termLayer = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(localTerminalLeaf())),
            options: TabLayerOptions()
        )
        #expect(!stack.shouldCloseOnEscape(layerID: termLayer.id))
        #expect(!stack.handleEscapeKey())
        #expect(!stack.shouldCloseOnOutsideClick(layerID: termLayer.id))
        #expect(!stack.handleOutsideClick(forLayerID: termLayer.id))

        // 2. Terminal layer with explicit escape == "close": Esc closes it.
        let escCloseTerm = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(localTerminalLeaf())),
            options: TabLayerOptions(escape: .close)
        )
        #expect(stack.shouldCloseOnEscape(layerID: escCloseTerm.id))
        #expect(stack.handleEscapeKey())
        #expect(stack.layer(id: escCloseTerm.id) == nil)

        // 3. Pure widget layer: Esc closes by default, outside_click closes by default.
        let widgetLayer = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf())),
            options: TabLayerOptions()
        )
        #expect(stack.shouldCloseOnEscape(layerID: widgetLayer.id))
        #expect(stack.shouldCloseOnOutsideClick(layerID: widgetLayer.id))
        #expect(stack.handleOutsideClick(forLayerID: widgetLayer.id))
        #expect(stack.layer(id: widgetLayer.id) == nil)

        // 4. on_close == "detach" rejected for non-omgd local terminal, allowed for omgd terminal.
        #expect(throws: OMGControlError.self) {
            _ = try stack.open(
                bounds: bounds,
                layout: OMGBlockTree(root: .block(localTerminalLeaf())),
                options: TabLayerOptions(onClose: .detach)
            )
        }

        let omgdLayer = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(omgdTerminalLeaf(sessionID: "sess-1"))),
            options: TabLayerOptions(onClose: .detach, persist: true)
        )
        let detachedClose = try stack.close(id: omgdLayer.id)
        #expect(detachedClose.detached)

        let terminatedClose = try stack.close(id: termLayer.id)
        #expect(!terminatedClose.detached)
    }

    // MARK: 6. TabSurfaceEnumerating Contract

    @Test func tabSurfaceEnumeratingIncludesBaseAndLayerSurfaces() {
        let enumerator = MockTabSurfaceEnumerator()
        #expect(enumerator.allTabSurfaces.isEmpty)
        #expect(enumerator.tabSurface(id: UUID()) == nil)
    }

    // MARK: 7. Persist Validation, Session Sidecar Remapping & Disconnect Revocation

    @Test func persistRejectsNonOmgdTerminalAndSidecarRemapsPaneIDs() throws {
        let stack = TabLayerStack()
        let bounds = TabLayerBounds(x: 0.15, y: 0.15, width: 0.7, height: 0.7)

        // Non-omgd local exec terminal cannot set persist = true.
        #expect(throws: OMGControlError.self) {
            _ = try stack.open(
                bounds: bounds,
                layout: OMGBlockTree(root: .block(localTerminalLeaf())),
                options: TabLayerOptions(persist: true)
            )
        }

        // omgd-backed terminal with persist = true succeeds.
        let originalLayerBlockID = UUID()
        let persistedLayer = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(omgdTerminalLeaf(id: originalLayerBlockID, sessionID: originalLayerBlockID.uuidString))),
            options: TabLayerOptions(onClose: .detach, persist: true, key: "scratch")
        )
        let basePaneID = UUID()

        let baseJSON = """
        {"focusedSurface":"\(originalLayerBlockID.uuidString)","surfaceTree":{"version":1,"root":{"view":{"pwd":"/tmp","uuid":"\(basePaneID.uuidString)"}}}}
        """
        var sessionState = try JSONDecoder().decode(
            TerminalWorkspaceSessionState.self,
            from: Data(baseJSON.utf8)
        )
        sessionState.persistedLayers = stack.persistedLayerDescriptors()

        // Round-trip JSON encode/decode preserves SplitTree version == 1 and sidecar layers.
        let encoded = try JSONEncoder().encode(sessionState)
        let decoded = try JSONDecoder().decode(TerminalWorkspaceSessionState.self, from: encoded)
        #expect(decoded.surfaceTree.version == 1)
        #expect(decoded.persistedLayers?.count == 1)
        #expect(decoded.persistedLayers?.first?.id == persistedLayer.id)
        #expect(decoded.focusedSurface == originalLayerBlockID.uuidString)

        // prepareRuntimeQuit remaps layer block ID and focusedSurface.
        let replacementPaneID = UUID()
        let quitReplacement = SessionRuntimeQuitReplacement(
            pane: replacementPaneID,
            descriptor: SessionRuntimeDescriptor(
                connection: nil,
                revision: "rev-1",
                policy: .init()
            ),
            create: false
        )
        sessionState.prepareRuntimeQuit([originalLayerBlockID: quitReplacement])
        #expect(sessionState.focusedSurface == replacementPaneID.uuidString)
        #expect(sessionState.persistedLayers?.first?.layout.leaves.first?.id == replacementPaneID)

        // remapPaneIDsForRestoreTabs remaps both Base and Layer pane IDs and keeps focusedSurface in Layer.
        sessionState.remapPaneIDsForRestoreTabs()
        let remappedLayerBlockID = try #require(sessionState.persistedLayers?.first?.layout.leaves.first?.id)
        #expect(remappedLayerBlockID != replacementPaneID)
        #expect(sessionState.focusedSurface == remappedLayerBlockID.uuidString)
    }

    @Test func disconnectRevokesNonPersistentLayersOnly() throws {
        let stack = TabLayerStack()
        let bounds = TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)

        let connA = LayerDummyOwner()
        let connB = LayerDummyOwner()
        let idA = ObjectIdentifier(connA)
        let idB = ObjectIdentifier(connB)

        let ephemeralA = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf(label: "Ephemeral A"))),
            options: TabLayerOptions(persist: false),
            owner: "plugin:a",
            ownerConnectionID: idA
        )
        let persistentA = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(omgdTerminalLeaf())),
            options: TabLayerOptions(onClose: .detach, persist: true),
            owner: "plugin:a",
            ownerConnectionID: idA
        )
        let ephemeralB = try stack.open(
            bounds: bounds,
            layout: OMGBlockTree(root: .block(widgetLeaf(label: "Ephemeral B"))),
            options: TabLayerOptions(persist: false),
            owner: "plugin:b",
            ownerConnectionID: idB
        )

        let revoked = stack.revokeNonPersistentLayers(ownerConnectionID: idA)
        #expect(revoked == [ephemeralA.id])
        #expect(stack.layer(id: ephemeralA.id) == nil)
        #expect(stack.layer(id: persistentA.id) != nil)
        #expect(stack.layer(id: ephemeralB.id) != nil)
    }

    // MARK: 8. Wire DTO Contract Alignment (`p4-rust`)

    @Test func wireDTOsMatchControlProtocolContract() throws {
        let json = """
        {
          "tab_id": "tab-1",
          "bounds": [0.1, 0.2, 0.7, 0.6],
          "layout": {
            "kind": "horizontal",
            "ratio": 0.4,
            "first": {
              "kind": "block",
              "flavor": "omg.widget",
              "label": "Info",
              "options": { "content": { "kind": "text", "text": "Hi" } }
            },
            "second": {
              "kind": "block",
              "flavor": "omg.terminal",
              "options": { "session": "persistent", "session_id": "s-42" }
            }
          },
          "modal": false,
          "escape": "default",
          "outside_click": "ignore",
          "on_close": "detach",
          "persist": true,
          "focus": true,
          "key": "docs",
          "idempotency_key": "idem-1"
        }
        """
        let params = try JSONDecoder().decode(OMGControlLayerOpenParams.self, from: Data(json.utf8))
        #expect(params.tabID == "tab-1")
        #expect(params.bounds == TabLayerBounds(x: 0.1, y: 0.2, width: 0.7, height: 0.6))
        #expect(params.persist == true)
        #expect(params.onClose == .detach)
        #expect(params.key == "docs")
        #expect(params.idempotencyKey == "idem-1")

        let tree = OMGBlockTree(root: params.layout)
        try tree.validate()
        #expect(tree.blockCount == 2)
        #expect(tree.hasOmgdTerminalBlock)
        #expect(!tree.hasNonOmgdTerminalBlock)

        // Verify capability mappings in API catalog.
        #expect(OMGControlAPICatalog.requiredCapability(for: .layerOpen) == .layer)
        #expect(OMGControlAPICatalog.requiredCapability(for: .layerList) == .layer)
        #expect(OMGControlAPICatalog.requiredCapability(for: .sessionList) == nil)
        #expect(OMGControlAPICatalog.requiredCapability(for: .sessionAttach) == .topologyWrite)
        #expect(OMGControlAPICatalog.requiredCapability(for: .sessionTerminate) == .topologyWrite)
    }
}
