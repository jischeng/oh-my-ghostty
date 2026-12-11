import AppKit
import Foundation
import Testing
@testable import Ghostty

@MainActor
struct OMGKeyDispatcherTests {
    private final class DummyConnectionOwner {}

    @MainActor
    private final class StubExternalProbe: OMGExternalBindingProbing {
        var ghosttyBindings: Set<String> = []
        var menuBindings: [String: String] = [:]

        func ghosttyBindingLabel(for chord: OMGKeyChord) -> String? {
            ghosttyBindings.contains(chord.canonical) ? "ghostty config" : nil
        }

        func menuBindingTitle(for chord: OMGKeyChord, excluding action: Selector?) -> String? {
            menuBindings[chord.canonical]
        }
    }

    private func makeKeyEvent(
        chars: String,
        modifiers: NSEvent.ModifierFlags = [],
        keyCode: UInt16 = 0
    ) throws -> NSEvent {
        try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modifiers,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: chars,
            charactersIgnoringModifiers: chars,
            isARepeat: false,
            keyCode: keyCode
        ))
    }

    private func defaultSnapshot(
        focusContext: OMGKeyFocusContext = .terminal
    ) -> OMGKeyDispatchSnapshot {
        OMGKeyDispatchSnapshot(
            isTerminalWindow: true,
            hasAttachedSheet: false,
            hasMarkedText: false,
            isTabOverviewVisible: false,
            isShortcutRecorderFocused: false,
            hasActiveUIPrompt: false,
            hasActiveGhosttySequenceOrTable: false,
            focusContext: focusContext,
            windowID: "win-1",
            tabID: "tab-1",
            paneID: "pane-1",
            workspaceID: "ws-1"
        )
    }

    // MARK: - Stage 1: Guard

    @Test func stage1GuardPassesThroughMarkedTextSheetAndNonTerminalWindow() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "cmd+k", action: "pane.zoom", when: "any", source: "init.lua:1"),
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        var actionCount = 0
        dispatcher.actionInvoker = { _, _, _ in actionCount += 1 }
        let event = try makeKeyEvent(chars: "k", modifiers: [.command], keyCode: 40)

        // IME marked text
        var marked = defaultSnapshot()
        marked.hasMarkedText = true
        dispatcher.snapshotProvider = { _ in marked }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 1))
        #expect(actionCount == 0)

        // Attached sheet
        var sheet = defaultSnapshot()
        sheet.hasAttachedSheet = true
        dispatcher.snapshotProvider = { _ in sheet }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 1))

        // Non-OMG terminal window
        var nonTerminal = defaultSnapshot()
        nonTerminal.isTerminalWindow = false
        dispatcher.snapshotProvider = { _ in nonTerminal }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 1))
        #expect(actionCount == 0)
    }

    @Test func stage1TabOverviewPreservesEscapeAndPassesOtherKeys() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        var overview = defaultSnapshot()
        overview.isTabOverviewVisible = true
        dispatcher.snapshotProvider = { _ in overview }

        var closedOverview = false
        dispatcher.tabOverviewCloser = { _ in
            closedOverview = true
            return true
        }

        let esc = try makeKeyEvent(chars: "\u{1b}", keyCode: 53)
        #expect(dispatcher.dispatch(esc) == .consumed(stage: 1))
        #expect(closedOverview)

        let other = try makeKeyEvent(chars: "k", modifiers: [.command], keyCode: 40)
        #expect(dispatcher.dispatch(other) == .passedThrough(stage: 1))
    }

    // MARK: - Stage 2: Capturers

    @Test func stage2CapturersHandleRecorderPromptAndDeclarativeLayer() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        let event = try makeKeyEvent(chars: "k", modifiers: [.command], keyCode: 40)

        var recorder = defaultSnapshot()
        recorder.isShortcutRecorderFocused = true
        dispatcher.snapshotProvider = { _ in recorder }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 2))

        var prompt = defaultSnapshot()
        prompt.hasActiveUIPrompt = true
        dispatcher.snapshotProvider = { _ in prompt }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 2))

        dispatcher.snapshotProvider = { _ in defaultSnapshot(focusContext: .layer) }
        dispatcher.layerKeyCapturer = { _ in true }
        #expect(dispatcher.dispatch(event) == .consumed(stage: 2))
    }

    // MARK: - Stage 3 & Stage 4

    @Test func stage3EditorRouterAndStage4GhosttySequencePassThrough() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "cmd+c", action: "pane.zoom", when: "any", source: "init.lua:1"),
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        var invoked = false
        dispatcher.actionInvoker = { _, _, _ in invoked = true }
        let event = try makeKeyEvent(chars: "c", modifiers: [.command], keyCode: 8)

        // Stage 3: EditorCommandRouter handles before Stage 4/5/6
        dispatcher.snapshotProvider = { _ in defaultSnapshot(focusContext: .editor) }
        dispatcher.editorRouterHandler = { _ in true }
        #expect(dispatcher.dispatch(event) == .consumed(stage: 3))
        #expect(!invoked)

        // Stage 4: Ghostty core keySequence / keyTables non-empty passes through to Zig core
        dispatcher.editorRouterHandler = { _ in false }
        var ghosttySeq = defaultSnapshot()
        ghosttySeq.hasActiveGhosttySequenceOrTable = true
        dispatcher.snapshotProvider = { _ in ghosttySeq }
        #expect(dispatcher.dispatch(event) == .passedThrough(stage: 4))
        #expect(!invoked)
    }

    // MARK: - Stage 5: Sequences & Modes

    @Test func stage5SequencesAndEscapeCancellation() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "ctrl+b>c", action: "tab.new", source: "init.lua:10"),
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        dispatcher.snapshotProvider = { _ in defaultSnapshot() }
        dispatcher.editorRouterHandler = { _ in false }
        var invokedActions: [String] = []
        dispatcher.actionInvoker = { name, _, _ in invokedActions.append(name) }

        let ctrlB = try makeKeyEvent(chars: "b", modifiers: [.control], keyCode: 11)
        let keyC = try makeKeyEvent(chars: "c", modifiers: [], keyCode: 8)
        let esc = try makeKeyEvent(chars: "\u{1b}", modifiers: [], keyCode: 53)

        // Start sequence and cancel with Esc
        #expect(dispatcher.dispatch(ctrlB) == .consumed(stage: 5))
        #expect(store.pendingChords.count == 1)
        #expect(dispatcher.dispatch(esc) == .consumed(stage: 5))
        #expect(store.pendingChords.isEmpty)
        #expect(invokedActions.isEmpty)

        // Complete sequence ctrl+b>c
        #expect(dispatcher.dispatch(ctrlB) == .consumed(stage: 5))
        #expect(dispatcher.dispatch(keyC) == .matchedBinding(stage: 5, key: "ctrl+b>c", passthrough: false))
        #expect(invokedActions == ["tab.new"])
        #expect(store.pendingChords.isEmpty)
    }

    @Test func stage5ModesExclusiveOnceEscapeAndCustomEscapeBinding() throws {
        var emittedTopics: [OMGControlEventTopic] = []
        let store = OMGKeymapStore(
            hostSnapshotProvider: { .defaults },
            externalProbe: StubExternalProbe(),
            eventEmitter: { topic, _ in emittedTopics.append(topic) }
        )
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(
                bindings: [
                    .init(key: "resize/left", action: "pane.resize", source: "init.lua:5"),
                    .init(key: "custom_esc/esc", action: "pane.zoom", source: "init.lua:6"),
                ],
                modes: [
                    .init(name: "resize", exclusive: true, source: "init.lua:3"),
                    .init(name: "custom_esc", exclusive: false, source: "init.lua:4"),
                ]
            ),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        dispatcher.snapshotProvider = { _ in defaultSnapshot() }
        dispatcher.editorRouterHandler = { _ in false }
        var invokedActions: [String] = []
        dispatcher.actionInvoker = { name, _, _ in invokedActions.append(name) }

        // Enter exclusive mode
        try store.enterMode(name: "resize", once: false)
        #expect(emittedTopics.contains(.keymapModeChanged))

        // Unbound key (including cmd+1 which is extracted out of EditorCommandRouter!) is swallowed
        let cmd1 = try makeKeyEvent(chars: "1", modifiers: [.command], keyCode: 18)
        #expect(dispatcher.dispatch(cmd1) == .consumed(stage: 5))
        #expect(invokedActions.isEmpty)

        // Bound key in mode executes
        let left = try makeKeyEvent(chars: "\u{f702}", keyCode: 123)
        #expect(dispatcher.dispatch(left) == .matchedBinding(stage: 5, key: "resize/left", passthrough: false))
        #expect(invokedActions == ["pane.resize"])
        #expect(store.modeStack.last?.name == "resize")

        // Esc exits exclusive mode
        let esc = try makeKeyEvent(chars: "\u{1b}", keyCode: 53)
        #expect(dispatcher.dispatch(esc) == .consumed(stage: 5))
        #expect(store.modeStack.isEmpty)

        // Enter `once` mode -> exits automatically after 1 match
        try store.enterMode(name: "resize", once: true)
        #expect(dispatcher.dispatch(left) == .matchedBinding(stage: 5, key: "resize/left", passthrough: false))
        #expect(store.modeStack.isEmpty)

        // Mode that explicitly binds Esc runs its binding instead of exiting
        try store.enterMode(name: "custom_esc", once: false)
        #expect(dispatcher.dispatch(esc) == .matchedBinding(stage: 5, key: "custom_esc/esc", passthrough: false))
        #expect(invokedActions.last == "pane.zoom")
        #expect(store.modeStack.last?.name == "custom_esc")
    }

    // MARK: - Stage 6: 4-Tier Precedence, `when`, `omg.unbind`, `passthrough`

    @Test func stage6FourTierPrecedenceAndOMGUnbind() throws {
        // Customize quickInputShortcut to cmd+shift+j (Tier 1 Settings explicit),
        // while cmd+1 remains OMG default (Tier 3).
        var hostSnapshot = OMGHostShortcutSnapshot.defaults
        hostSnapshot.quickInputShortcut = OMGKeyboardShortcut(key: "j", modifiers: [.command, .shift]).storageValue

        let store = OMGKeymapStore(hostSnapshotProvider: { hostSnapshot }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(
                bindings: [
                    // Attempts to override Tier 1 Settings explicit shortcut -> Tier 1 MUST win!
                    .init(key: "cmd+shift+j", action: "lua_loses", source: "init.lua:1"),
                    // Overrides Tier 3 OMG default `cmd+1` -> Tier 2 Lua MUST win!
                    .init(key: "cmd+1", action: "lua_wins_over_default", source: "init.lua:2"),
                ],
                unbinds: [
                    // Unbinds Tier 3 OMG default `cmd+2`
                    .init(key: "cmd+2", source: "init.lua:3"),
                ]
            ),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        dispatcher.snapshotProvider = { _ in defaultSnapshot() }
        dispatcher.editorRouterHandler = { _ in false }

        var hostBuiltins: [OMGHostBuiltinShortcut] = []
        var actions: [String] = []
        dispatcher.hostBuiltinExecutor = { builtin, _ in
            hostBuiltins.append(builtin)
            return true
        }
        dispatcher.actionInvoker = { name, _, _ in actions.append(name) }

        // Tier 1 beats Tier 2
        let cmdShiftJ = try makeKeyEvent(chars: "j", modifiers: [.command, .shift], keyCode: 38)
        #expect(dispatcher.dispatch(cmdShiftJ) == .matchedBinding(stage: 6, key: "cmd+shift+j", passthrough: false))
        #expect(hostBuiltins == [.quickInputToggle])
        #expect(actions.isEmpty)

        // Tier 2 beats Tier 3 (OMG default cmd+1)
        let cmd1 = try makeKeyEvent(chars: "1", modifiers: [.command], keyCode: 18)
        #expect(dispatcher.dispatch(cmd1) == .matchedBinding(stage: 6, key: "cmd+1", passthrough: false))
        #expect(actions == ["lua_wins_over_default"])

        // `omg.unbind` removes Tier 3 default cmd+2 -> falls through to Stage 7
        let cmd2 = try makeKeyEvent(chars: "2", modifiers: [.command], keyCode: 19)
        #expect(dispatcher.dispatch(cmd2) == .passedThrough(stage: 7))

        // Unmodified Tier 3 default cmd+3 still works
        let cmd3 = try makeKeyEvent(chars: "3", modifiers: [.command], keyCode: 20)
        #expect(dispatcher.dispatch(cmd3) == .matchedBinding(stage: 6, key: "cmd+3", passthrough: false))
        #expect(hostBuiltins.last == .tabGoto(digit: 3))
    }

    @Test func stage6WhenContextGuardSkipsMonacoAndQuickInputUnlessAny() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "cmd+k", action: "default_when_action", source: "init.lua:10"),
                .init(key: "cmd+l", action: "any_when_action", when: "any", source: "init.lua:11"),
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        dispatcher.editorRouterHandler = { _ in false }
        var actions: [String] = []
        dispatcher.actionInvoker = { name, _, _ in actions.append(name) }

        let cmdK = try makeKeyEvent(chars: "k", modifiers: [.command], keyCode: 40)
        let cmdL = try makeKeyEvent(chars: "l", modifiers: [.command], keyCode: 37)

        // Default `when` (`terminal_or_layer`) skips Monaco (.editor) and QuickInput Composer
        for blockedContext in [OMGKeyFocusContext.editor, .quickInputComposer, .settingsTextInput] {
            dispatcher.snapshotProvider = { _ in defaultSnapshot(focusContext: blockedContext) }
            #expect(dispatcher.dispatch(cmdK) == .passedThrough(stage: 7))
            #expect(dispatcher.dispatch(cmdL) == .matchedBinding(stage: 6, key: "cmd+l", passthrough: false))
        }
        #expect(actions == ["any_when_action", "any_when_action", "any_when_action"])

        // Allowed in terminal and layer
        dispatcher.snapshotProvider = { _ in defaultSnapshot(focusContext: .terminal) }
        #expect(dispatcher.dispatch(cmdK) == .matchedBinding(stage: 6, key: "cmd+k", passthrough: false))
        dispatcher.snapshotProvider = { _ in defaultSnapshot(focusContext: .layer) }
        #expect(dispatcher.dispatch(cmdK) == .matchedBinding(stage: 6, key: "cmd+k", passthrough: false))
    }

    @Test func stage6LuaCallbackConsumesOrPassesThroughBasedOnFlag() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner = DummyConnectionOwner()
        store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "cmd+j", callbackID: "cb-consume", passthrough: false, source: "init.lua:1"),
                .init(key: "cmd+u", callbackID: "cb-pass", passthrough: true, source: "init.lua:2"),
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        let dispatcher = OMGKeyDispatcher(keymapStore: store)
        dispatcher.snapshotProvider = { _ in defaultSnapshot() }
        dispatcher.editorRouterHandler = { _ in false }
        var invokedCallbacks: [String] = []
        dispatcher.luaCallbackInvoker = { callbackID, _, _, _ in
            invokedCallbacks.append(callbackID)
        }

        let cmdJ = try makeKeyEvent(chars: "j", modifiers: [.command], keyCode: 38)
        #expect(dispatcher.handle(cmdJ) == true) // consumed immediately

        let cmdU = try makeKeyEvent(chars: "u", modifiers: [.command], keyCode: 32)
        #expect(dispatcher.handle(cmdU) == false) // passthrough = true lets event continue
        #expect(invokedCallbacks == ["cb-consume", "cb-pass"])
    }

    // MARK: - Conflict Report, Sequence Conflict, Staging & Revocation

    @Test func keymapCheckReportsAllFourSourcesSequenceConflictsAndUnknownActions() throws {
        var hostSnapshot = OMGHostShortcutSnapshot.defaults
        hostSnapshot.quickInputShortcut = OMGKeyboardShortcut(key: "j", modifiers: [.command, .shift]).storageValue

        let probe = StubExternalProbe()
        probe.ghosttyBindings.insert("cmd+shift+p")
        probe.menuBindings["cmd+shift+m"] = "Minimize"

        let store = OMGKeymapStore(
            hostSnapshotProvider: { hostSnapshot },
            externalProbe: probe,
            actionExistsChecker: { $0 == "pane.zoom" || $0 == "tab.new" }
        )
        let owner = DummyConnectionOwner()
        let applyResult = store.apply(
            params: OMGControlKeymapApplyParams(bindings: [
                .init(key: "cmd+shift+j", action: "pane.zoom", source: "init.lua:10"), // shadowed by Settings
                .init(key: "cmd+1", action: "pane.zoom", source: "init.lua:11"), // shadows OMG default
                .init(key: "cmd+shift+p", action: "pane.zoom", source: "init.lua:12"), // shadows ghostty config
                .init(key: "cmd+shift+m", action: "nonexistent_action", source: "init.lua:13"), // shadows menu + unknown action
                .init(key: "ctrl+b", action: "pane.zoom", source: "init.lua:14"), // overwritten by ctrl+b>c below
                .init(key: "ctrl+b>c", action: "tab.new", source: "init.lua:15"), // later wins
            ]),
            ownerConnectionID: ObjectIdentifier(owner)
        )

        #expect(applyResult.warnings.contains(where: { $0.kind == "sequence_prefix" }))

        let check = store.check()
        #expect(!check.ok)
        #expect(check.unknownActions.contains(where: { $0.action == "nonexistent_action" && $0.source == "init.lua:13" }))
        #expect(check.conflicts.contains(where: { $0.winnerSource == "Settings" && $0.loserSource == "init.lua:10" }))
        #expect(check.conflicts.contains(where: { $0.winnerSource == "init.lua:11" && $0.loserSource == "OMG default" }))
        #expect(check.conflicts.contains(where: { $0.winnerSource == "init.lua:12" && $0.loserSource == "ghostty config" }))
        #expect(check.conflicts.contains(where: { $0.winnerSource == "init.lua:13" && $0.loserSource == "menu: Minimize" }))
        #expect(check.conflicts.contains(where: { $0.kind == "sequence_prefix" && $0.winnerSource == "init.lua:15" }))

        // Settings shortcut conflict helper sees Lua binding
        let conflictLabel = store.luaConflictDescription(
            for: OMGKeyboardShortcut(key: "p", modifiers: [.command, .shift])
        )
        #expect(conflictLabel?.contains("init.lua:12") == true)
    }

    @Test func atomicGenerationStagingCommitAndDisconnectRevocation() throws {
        let store = OMGKeymapStore(hostSnapshotProvider: { .defaults }, externalProbe: StubExternalProbe())
        let owner1 = DummyConnectionOwner()
        let owner2 = DummyConnectionOwner()

        // Stage generation 1 -> not active until commitGeneration
        store.apply(
            params: OMGControlKeymapApplyParams(
                generation: 1,
                bindings: [.init(key: "cmd+k", action: "pane.zoom", source: "init.lua:1")],
                modes: [.init(name: "nav", exclusive: true)]
            ),
            ownerConnectionID: ObjectIdentifier(owner1),
            staged: true
        )
        let cmdK = try OMGKeyChord(parsing: "cmd+k")
        #expect(store.resolveRootBinding(candidates: [cmdK], focusContext: .terminal) == nil)

        store.commitGeneration(newOwnerConnectionID: ObjectIdentifier(owner1), previousOwnerConnectionID: nil)
        #expect(store.resolveRootBinding(candidates: [cmdK], focusContext: .terminal)?.actionDisplayName == "pane.zoom")
        try store.enterMode(name: "nav")
        #expect(store.modeStack.map(\.name) == ["nav"])

        // Stage generation 2 and discard -> generation 1 remains intact
        store.apply(
            params: OMGControlKeymapApplyParams(
                generation: 2,
                bindings: [.init(key: "cmd+k", action: "tab.new", source: "init.lua:2")]
            ),
            ownerConnectionID: ObjectIdentifier(owner2),
            staged: true
        )
        store.discardStaged(for: ObjectIdentifier(owner2))
        #expect(store.resolveRootBinding(candidates: [cmdK], focusContext: .terminal)?.actionDisplayName == "pane.zoom")

        // Disconnect revokes active bindings and exits owned modes
        store.revoke(for: ObjectIdentifier(owner1))
        #expect(store.resolveRootBinding(candidates: [cmdK], focusContext: .terminal) == nil)
        #expect(store.modeStack.isEmpty)
    }
}
