import AppKit
import Foundation
import WebKit

/// Snapshot of window/responder state inspected by `OMGKeyDispatcher` during a single `keyDown`.
/// Extracted into a value type so all 7 dispatch stages can be unit tested deterministically.
struct OMGKeyDispatchSnapshot: Equatable, Sendable {
    var isTerminalWindow: Bool
    var hasAttachedSheet: Bool
    var hasMarkedText: Bool
    var isTabOverviewVisible: Bool
    var isShortcutRecorderFocused: Bool
    var hasActiveUIPrompt: Bool
    var hasActiveGhosttySequenceOrTable: Bool
    var focusContext: OMGKeyFocusContext
    var windowID: String?
    var tabID: String?
    var paneID: String?
    var layerID: String?
    var workspaceID: String?
}

/// Outcome returned by `OMGKeyDispatcher.dispatch(...)` for diagnostics and testing.
enum OMGKeyDispatchOutcome: Equatable, Sendable {
    case passedThrough(stage: Int)
    case consumed(stage: Int)
    case matchedBinding(stage: Int, key: String, passthrough: Bool)
}

/// Single `keyDown` dispatcher for OMG implementing the 7-stage pipeline (Section 10.1):
/// 1. Guard (marked text, attached sheet, native Tab Overview preserving Esc, non-OMG terminal window)
/// 2. Capturers (shortcut recorder, active `ui.*` prompt, focused declarative Layer widget)
/// 3. `EditorCommandRouter` (without hardcoded `tabNumberModifiers + 1..9`)
/// 4. Ghostty core `keySequence` or `keyTables` non-empty -> pass through to Zig core
/// 5. OMG pending `>` sequence & mode stack
/// 6. Binding table (4-tier precedence, `when` context, Lua `fn` async `keybinding.invoke`, migrated `TerminalController` monitor)
/// 7. Pass through to AppKit
@MainActor
final class OMGKeyDispatcher {
    typealias SnapshotProvider = @MainActor (_ event: NSEvent) -> OMGKeyDispatchSnapshot
    typealias TabOverviewCloser = @MainActor (_ event: NSEvent) -> Bool
    typealias LayerKeyCapturer = @MainActor (_ event: NSEvent) -> Bool
    typealias EditorRouterHandler = @MainActor (_ event: NSEvent) -> Bool
    typealias HostBuiltinExecutor = @MainActor (_ builtin: OMGHostBuiltinShortcut, _ event: NSEvent) -> Bool
    typealias ActionInvoker = @MainActor (_ name: String, _ args: OMGControlJSON?, _ ctx: OMGControlActionContext) -> Void
    typealias LuaCallbackInvoker = @MainActor (_ callbackID: String, _ ownerConnectionID: ObjectIdentifier, _ key: String, _ ctx: OMGControlActionContext) -> Void
    typealias QuickInputPostHandler = @MainActor (_ event: NSEvent) -> Bool

    static let shared = OMGKeyDispatcher()

    let keymapStore: OMGKeymapStore
    var snapshotProvider: SnapshotProvider?
    var tabOverviewCloser: TabOverviewCloser?
    var layerKeyCapturer: LayerKeyCapturer?
    var editorRouterHandler: EditorRouterHandler?
    var hostBuiltinExecutor: HostBuiltinExecutor?
    var actionInvoker: ActionInvoker?
    var luaCallbackInvoker: LuaCallbackInvoker?
    var quickInputPostHandler: QuickInputPostHandler?

    init(keymapStore: OMGKeymapStore = .shared) {
        self.keymapStore = keymapStore
    }

    /// Entry point wired from `AppDelegate.localEventKeyDown(_:)`.
    /// Returns `true` if the event was consumed (caller returns `nil` from local monitor).
    func handle(_ event: NSEvent) -> Bool {
        switch dispatch(event) {
        case .consumed:
            return true
        case .matchedBinding(_, _, let passthrough):
            return !passthrough
        case .passedThrough:
            return false
        }
    }

    /// Runs the 7-stage pipeline and returns the exact stage outcome.
    func dispatch(_ event: NSEvent) -> OMGKeyDispatchOutcome {
        guard event.type == .keyDown else {
            return .passedThrough(stage: 1)
        }

        let snapshot = snapshotProvider?(event) ?? liveSnapshot(for: event)

        // MARK: Stage 1 — Guard
        if snapshot.hasMarkedText || snapshot.hasAttachedSheet {
            return .passedThrough(stage: 1)
        }
        if snapshot.isTabOverviewVisible {
            if event.keyCode == 0x35 { // Escape closes native Tab Overview
                let closed = tabOverviewCloser?(event) ?? closeLiveTabOverview(for: event)
                return closed ? .consumed(stage: 1) : .passedThrough(stage: 1)
            }
            return .passedThrough(stage: 1)
        }
        guard snapshot.isTerminalWindow else {
            return .passedThrough(stage: 1)
        }

        // MARK: Stage 2 — Capturers
        if snapshot.isShortcutRecorderFocused || snapshot.hasActiveUIPrompt {
            return .passedThrough(stage: 2)
        }
        let layerCaptured = layerKeyCapturer?(event) ?? handleLiveLayerKeyCapture(event)
        if layerCaptured {
            return .consumed(stage: 2)
        }

        // MARK: Stage 3 — EditorCommandRouter
        let editorHandled = editorRouterHandler?(event) ?? EditorCommandRouter.shared.handle(event)
        if editorHandled {
            return .consumed(stage: 3)
        }

        // MARK: Stage 4 — Ghostty core keySequence / keyTables active
        if snapshot.hasActiveGhosttySequenceOrTable {
            return .passedThrough(stage: 4)
        }

        let candidates = OMGKeyChord.matchingChords(for: event)

        // MARK: Stage 5 — OMG pending `>` sequence & mode stack
        if !candidates.isEmpty {
            let seqResult = keymapStore.handleSequenceOrMode(
                candidates: candidates,
                focusContext: snapshot.focusContext
            )
            switch seqResult {
            case .notHandled:
                break
            case .consumedPendingSequence, .cancelledPendingSequence, .exitedMode, .swallowedByExclusiveMode:
                return .consumed(stage: 5)
            case .matched(let entry, _):
                let executed = executeBinding(entry, event: event, snapshot: snapshot)
                if executed {
                    return .matchedBinding(stage: 5, key: entry.spec.canonical, passthrough: entry.passthrough)
                }
            }
        }

        // MARK: Stage 6 — Binding table (4-tier priority + `when` context) + migrated TerminalController monitor
        noteEnterSubmissionIfNeeded(event)

        if !candidates.isEmpty,
           let entry = keymapStore.resolveRootBinding(
            candidates: candidates,
            focusContext: snapshot.focusContext
           ) {
            let executed = executeBinding(entry, event: event, snapshot: snapshot)
            if executed {
                return .matchedBinding(stage: 6, key: entry.spec.canonical, passthrough: entry.passthrough)
            }
        }

        let quickInputHandled = quickInputPostHandler?(event) ?? handleLiveQuickInputFocusNavigation(event)
        if quickInputHandled {
            return .consumed(stage: 6)
        }

        // MARK: Stage 7 — Pass through to AppKit
        return .passedThrough(stage: 7)
    }

    // MARK: - Binding Execution

    private func executeBinding(
        _ entry: OMGKeyBindingEntry,
        event: NSEvent,
        snapshot: OMGKeyDispatchSnapshot
    ) -> Bool {
        let ctx = OMGControlActionContext(
            workspaceID: snapshot.workspaceID,
            windowID: snapshot.windowID,
            tabID: snapshot.tabID,
            paneID: snapshot.paneID,
            blockID: snapshot.paneID,
            layerID: snapshot.layerID,
            origin: "key"
        )

        switch entry.target {
        case .hostBuiltin(let builtin):
            if let hostBuiltinExecutor {
                return hostBuiltinExecutor(builtin, event)
            }
            return executeLiveHostBuiltin(builtin, event: event)

        case .luaCallback(let callbackID, let ownerConnectionID):
            if let luaCallbackInvoker {
                luaCallbackInvoker(callbackID, ownerConnectionID, entry.spec.canonical, ctx)
            } else {
                OMGControlService.shared.sendKeybindingInvoke(
                    callbackID: callbackID,
                    ownerConnectionID: ownerConnectionID,
                    key: entry.spec.canonical,
                    ctx: ctx
                )
            }
            return true

        case .action(let name, let args):
            if handleSynchronousModeAction(name: name, args: args) {
                return true
            }
            if let actionInvoker {
                actionInvoker(name, args, ctx)
            } else {
                Task { @MainActor in
                    _ = try? await OMGControlService.shared.invokeAction(
                        named: name,
                        args: args,
                        ctx: ctx
                    )
                }
            }
            return true
        }
    }

    /// Executes `mode.enter`, `mode.exit`, and `mode.exit_all` synchronously during key dispatch
    /// so the very next keystroke observes the updated mode stack without Task scheduling lag.
    private func handleSynchronousModeAction(name: String, args: OMGControlJSON?) -> Bool {
        let argDict: [String: OMGControlJSON]
        if case .object(let dict) = args {
            argDict = dict
        } else {
            argDict = [:]
        }

        switch name {
        case "mode.enter":
            guard case .string(let modeName) = argDict["name"] else { return true }
            let once: Bool = if case .bool(let flag) = argDict["once"] { flag } else { false }
            _ = try? keymapStore.enterMode(name: modeName, once: once)
            return true
        case "mode.exit":
            let all: Bool = if case .bool(let flag) = argDict["all"] { flag } else { false }
            _ = keymapStore.exitMode(all: all)
            return true
        case "mode.exit_all":
            _ = keymapStore.exitMode(all: true)
            return true
        default:
            return false
        }
    }

    // MARK: - Live AppKit Environment

    private func targetWindow(for event: NSEvent) -> NSWindow? {
        event.window ?? NSApp.keyWindow
    }

    private func liveTerminalController(for event: NSEvent) -> TerminalController? {
        targetWindow(for: event)?.windowController as? TerminalController
    }

    private func liveSnapshot(for event: NSEvent) -> OMGKeyDispatchSnapshot {
        let window = targetWindow(for: event)
        let controller = window?.windowController as? TerminalController
        let firstResponder = window?.firstResponder

        let hasMarkedText: Bool = {
            if let textView = firstResponder as? NSTextView, textView.hasMarkedText() {
                return true
            }
            if let inputClient = firstResponder as? NSTextInputClient, inputClient.hasMarkedText() {
                return true
            }
            return false
        }()

        let isTabOverviewVisible = window?.tabGroup?.isOverviewVisible == true
        let isShortcutRecorderFocused = firstResponder is ShortcutRecorderButton
        let windowID = controller?.windowSessionID.uuidString
        let hasActiveUIPrompt: Bool = {
            if controller?.commandPaletteIsShowing == true {
                return true
            }
            if let windowID, OMGControlUIPromptCoordinator.shared.activePromptsByWindow[windowID] != nil {
                return true
            }
            return false
        }()

        let focusedSurface = controller?.focusedSurface
        let hasActiveGhosttySequenceOrTable: Bool = {
            guard let focusedSurface else { return false }
            return !focusedSurface.keySequence.isEmpty || !focusedSurface.keyTables.isEmpty
        }()

        let focusContext = Self.resolveFocusContext(firstResponder: firstResponder)

        return OMGKeyDispatchSnapshot(
            isTerminalWindow: controller != nil,
            hasAttachedSheet: window?.attachedSheet != nil,
            hasMarkedText: hasMarkedText,
            isTabOverviewVisible: isTabOverviewVisible,
            isShortcutRecorderFocused: isShortcutRecorderFocused,
            hasActiveUIPrompt: hasActiveUIPrompt,
            hasActiveGhosttySequenceOrTable: hasActiveGhosttySequenceOrTable,
            focusContext: focusContext,
            windowID: windowID,
            tabID: controller?.tabSessionID.uuidString,
            paneID: focusedSurface?.id.uuidString,
            layerID: controller?.tabLayerStack.focusedLayerID?.uuidString,
            workspaceID: controller?.workspaceID.uuidString
        )
    }

    private static func resolveFocusContext(firstResponder: NSResponder?) -> OMGKeyFocusContext {
        guard let firstResponder else { return .terminal }
        if firstResponder is Ghostty.SurfaceView {
            return .terminal
        }
        if firstResponder is ComposerTextView {
            return .quickInputComposer
        }
        if firstResponder is WKWebView {
            return .editor
        }
        if let view = firstResponder as? NSView {
            var current: NSView? = view
            while let candidate = current {
                if candidate is WKWebView {
                    return .editor
                }
                if candidate is ComposerTextView {
                    return .quickInputComposer
                }
                current = candidate.superview
            }
        }
        if firstResponder is NSTextView || firstResponder is NSTextField {
            return .settingsTextInput
        }
        return .terminal
    }

    private func handleLiveLayerKeyCapture(_ event: NSEvent) -> Bool {
        guard let controller = liveTerminalController(for: event),
              !controller.tabLayerStack.isEmpty else {
            return false
        }
        // Escape without modifiers closes widget layers or layers with escape == "close",
        // while passing through to terminal layers by default (Section 11.4).
        let significantModifiers: NSEvent.ModifierFlags = [.command, .control, .option]
        if event.keyCode == 0x35,
           event.modifierFlags.isDisjoint(with: significantModifiers) {
            return controller.tabLayerStack.handleEscapeKey()
        }
        return false
    }

    private func closeLiveTabOverview(for event: NSEvent) -> Bool {
        guard let window = targetWindow(for: event),
              window.tabGroup?.isOverviewVisible == true else {
            return false
        }
        window.toggleTabOverview(nil)
        return true
    }

    private func noteEnterSubmissionIfNeeded(_ event: NSEvent) {
        guard !event.isARepeat,
              event.keyCode == 36 || event.keyCode == 76,
              let controller = liveTerminalController(for: event),
              let surface = controller.window?.firstResponder as? Ghostty.SurfaceView,
              controller.surfaceTree.contains(where: { $0 === surface }) else {
            return
        }
        controller.noteRemoteAgentDiscoveryAfterUserSubmit(on: surface)
    }

    private func handleLiveQuickInputFocusNavigation(_ event: NSEvent) -> Bool {
        guard let controller = liveTerminalController(for: event) else { return false }
        return controller.handleQuickInputFocusNavigation(event)
    }

    private func executeLiveHostBuiltin(_ builtin: OMGHostBuiltinShortcut, event: NSEvent) -> Bool {
        guard let controller = liveTerminalController(for: event) else { return false }
        switch builtin {
        case .tabGoto(let digit):
            return TerminalController.selectTab(digit: digit, in: event.window ?? controller.window)
        case .workspaceSwitcher:
            controller.workspaceSwitcherIsPresented.toggle()
            return true
        case .workspaceSlot(let slot):
            return controller.workspaceCoordinator.switchToWorkspaceSlot(slot, from: controller)
        case .workspaceStep(let delta):
            return controller.workspaceCoordinator.stepWorkspace(delta: delta, from: controller)
        case .quickInputToggle:
            controller.toggleQuickInput()
            return true
        case .quickInputHistory:
            controller.toggleQuickInputHistory()
            return true
        case .inspectorPanel(let slot):
            controller.toggleInspectorPane(atSlot: slot)
            return true
        case .sidebarToggle:
            controller.toggleSidebar(nil)
            return true
        case .inboxToggle:
            (NSApp.delegate as? AppDelegate)?.toggleInbox(nil)
            return true
        case .inspectorToggle:
            controller.toggleInspectorPane()
            return true
        }
    }
}
