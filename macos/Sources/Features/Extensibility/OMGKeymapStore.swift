import AppKit
import Foundation
import GhosttyKit

// MARK: - Context & Tier Models

/// Context guard for a key binding (Section 10.3).
/// Default is `.terminalOrLayer`, which skips text inputs (Monaco, QuickInput Composer, Settings).
enum OMGKeyWhen: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case terminal
    case editor
    case layer
    case terminalOrLayer = "terminal_or_layer"
    case any

    func matches(_ context: OMGKeyFocusContext) -> Bool {
        switch self {
        case .any:
            return true
        case .terminal:
            return context == .terminal
        case .editor:
            return context == .editor
        case .layer:
            return context == .layer
        case .terminalOrLayer:
            return context == .terminal || context == .layer
        }
    }
}

/// Active keyboard focus context evaluated by `OMGKeyDispatcher` (Stage 6).
enum OMGKeyFocusContext: String, Equatable, Hashable, Sendable {
    case terminal
    case editor
    case quickInputComposer = "quick_input_composer"
    case settingsTextInput = "settings_text_input"
    case layer
}

/// 4-tier precedence for key bindings (Section 10.2). Lower rawValue = higher priority.
enum OMGKeyBindingTier: Int, Codable, Equatable, Hashable, Comparable, Sendable {
    case settingsExplicit = 1
    case luaUser = 2
    case omgDefault = 3
    case ghosttyAndMenu = 4

    static func < (lhs: OMGKeyBindingTier, rhs: OMGKeyBindingTier) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    var wireValue: String {
        switch self {
        case .settingsExplicit: "settings"
        case .luaUser: "lua"
        case .omgDefault: "omg_default"
        case .ghosttyAndMenu: "ghostty_or_menu"
        }
    }
}

/// Built-in host shortcut actions dispatched directly by `OMGKeyDispatcher` on a `TerminalController`.
enum OMGHostBuiltinShortcut: Equatable, Hashable, Sendable {
    case tabGoto(digit: Int)
    case workspaceSwitcher
    case workspaceSlot(Int)
    case workspaceStep(delta: Int)
    case quickInputToggle
    case quickInputHistory
    case inspectorPanel(slot: Int)
    case sidebarToggle
    case inboxToggle
    case inspectorToggle

    var actionName: String {
        switch self {
        case .tabGoto(let digit): "tab.goto(\(digit))"
        case .workspaceSwitcher: "workspace.switcher"
        case .workspaceSlot(let slot): "workspace.switch(\(slot))"
        case .workspaceStep(let delta): delta < 0 ? "workspace.previous" : "workspace.next"
        case .quickInputToggle: "quick_input.toggle"
        case .quickInputHistory: "quick_input.history"
        case .inspectorPanel(let slot): "inspector.panel(\(slot))"
        case .sidebarToggle: "sidebar.toggle"
        case .inboxToggle: "inbox.toggle"
        case .inspectorToggle: "inspector.toggle"
        }
    }

    /// Menu action selector belonging to this built-in shortcut itself (excluded from self-conflict).
    var ownMenuSelector: Selector? {
        switch self {
        case .sidebarToggle: #selector(AppDelegate.toggleSidebar(_:))
        case .inboxToggle: #selector(AppDelegate.toggleInbox(_:))
        case .inspectorToggle: #selector(AppDelegate.toggleInspector(_:))
        default: nil
        }
    }

    /// Whether this built-in shortcut is backed by a menu key equivalent (not directly consumed in Stage 6
    /// unless overridden, or handled via AppKit menu if not overridden by Lua/Settings).
    var isMenuBacked: Bool {
        switch self {
        case .sidebarToggle, .inboxToggle, .inspectorToggle: true
        default: false
        }
    }
}

/// Target invoked when a binding matches.
enum OMGKeyBindingTarget: Equatable, Sendable {
    case action(name: String, args: OMGControlJSON?)
    case hostBuiltin(OMGHostBuiltinShortcut)
    case luaCallback(callbackID: String, ownerConnectionID: ObjectIdentifier)
}

/// One resolved binding entry in the keymap table.
struct OMGKeyBindingEntry: Equatable, Sendable {
    let spec: OMGKeyBindingSpec
    let target: OMGKeyBindingTarget
    let when: OMGKeyWhen
    let passthrough: Bool
    let tier: OMGKeyBindingTier
    let source: String
    let ownerConnectionID: ObjectIdentifier?

    var actionDisplayName: String? {
        switch target {
        case .action(let name, _): name
        case .hostBuiltin(let builtin): builtin.actionName
        case .luaCallback: nil
        }
    }

    var callbackID: String? {
        if case .luaCallback(let id, _) = target { return id }
        return nil
    }
}

/// Definition of a key mode (Section 10.1 & 10.2).
struct OMGKeyModeDefinition: Equatable, Sendable {
    let name: String
    let exclusive: Bool
    let onEnter: String?
    let onExit: String?
    let source: String?
    let ownerConnectionID: ObjectIdentifier?
}

/// One active entry on the mode stack.
struct OMGActiveKeyMode: Equatable, Sendable {
    let name: String
    let exclusive: Bool
    let once: Bool
    let ownerConnectionID: ObjectIdentifier?
}

// MARK: - Wire DTOs (Control Plane v2)

struct OMGControlKeymapBindingInput: Codable, Equatable, Sendable {
    var key: String
    var action: String?
    var args: OMGControlJSON?
    var callbackID: String?
    var when: String?
    var passthrough: Bool?
    var source: String?

    enum CodingKeys: String, CodingKey {
        case key, action, args, when, passthrough, source
        case callbackID = "callback_id"
    }
}

/// Accepts either a plain string `"cmd+1"` or an object `{"key": "cmd+1", "source": "init.lua:5"}`.
struct OMGControlKeymapUnbindInput: Codable, Equatable, Sendable {
    var key: String
    var source: String?

    init(key: String, source: String? = nil) {
        self.key = key
        self.source = source
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let raw = try? single.decode(String.self) {
            self.key = raw
            self.source = nil
            return
        }
        enum CodingKeys: String, CodingKey { case key, source }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.key = try container.decode(String.self, forKey: .key)
        self.source = try container.decodeIfPresent(String.self, forKey: .source)
    }

    func encode(to encoder: Encoder) throws {
        enum CodingKeys: String, CodingKey { case key, source }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(key, forKey: .key)
        try container.encodeIfPresent(source, forKey: .source)
    }
}

struct OMGControlKeymapModeInput: Codable, Equatable, Sendable {
    var name: String
    var exclusive: Bool?
    var onEnter: String?
    var onExit: String?
    var onEnterCallbackID: String?
    var onExitCallbackID: String?
    var source: String?

    enum CodingKeys: String, CodingKey {
        case name, exclusive, source
        case onEnter = "on_enter"
        case onExit = "on_exit"
        case onEnterCallbackID = "on_enter_callback_id"
        case onExitCallbackID = "on_exit_callback_id"
    }
}

struct OMGControlKeymapApplyParams: Codable, Equatable, Sendable {
    var generation: UInt64?
    var bindings: [OMGControlKeymapBindingInput]?
    var unbinds: [OMGControlKeymapUnbindInput]?
    var modes: [OMGControlKeymapModeInput]?
}

struct OMGControlKeymapWarning: Codable, Equatable, Sendable {
    var kind: String
    var key: String?
    var action: String?
    var source: String?
    var message: String

    init(
        kind: String,
        key: String? = nil,
        action: String? = nil,
        source: String? = nil,
        message: String
    ) {
        self.kind = kind
        self.key = key
        self.action = action
        self.source = source
        self.message = message
    }
}

struct OMGControlKeymapApplyResult: Codable, Equatable, Sendable {
    var ok: Bool
    var staged: Bool
    var generation: UInt64?
    var bindingCount: Int
    var modeCount: Int
    var warnings: [OMGControlKeymapWarning]

    enum CodingKeys: String, CodingKey {
        case ok, staged, generation, warnings
        case bindingCount = "binding_count"
        case modeCount = "mode_count"
    }
}

struct OMGControlKeymapListParams: Codable, Equatable, Sendable {
    var mode: String?
    var includeDefaults: Bool?

    enum CodingKeys: String, CodingKey {
        case mode
        case includeDefaults = "include_defaults"
    }
}

struct OMGControlKeymapListEntry: Codable, Equatable, Sendable {
    var key: String
    var mode: String?
    var action: String?
    var callbackID: String?
    var when: String
    var passthrough: Bool
    var tier: String
    var sourceKind: String
    var source: String
    var active: Bool
    var shadowed: Bool
    var shadowedBy: String?

    enum CodingKeys: String, CodingKey {
        case key, mode, action, when, passthrough, tier, source, active, shadowed
        case callbackID = "callback_id"
        case sourceKind = "source_kind"
        case shadowedBy = "shadowed_by"
    }
}

struct OMGControlKeymapModeInfo: Codable, Equatable, Sendable {
    var name: String
    var exclusive: Bool
    var active: Bool
    var source: String?
}

struct OMGControlKeymapListResult: Codable, Equatable, Sendable {
    var generation: UInt64?
    var bindings: [OMGControlKeymapListEntry]
    var modes: [OMGControlKeymapModeInfo]
    var activeModes: [String]

    enum CodingKeys: String, CodingKey {
        case generation, bindings, modes
        case activeModes = "active_modes"
    }
}

struct OMGControlKeymapCheckParams: Codable, Equatable, Sendable {
    var mode: String?
}

struct OMGControlKeymapConflict: Codable, Equatable, Sendable {
    var key: String
    var mode: String?
    var kind: String
    var winnerSource: String
    var winnerTier: String
    var loserSource: String
    var loserTier: String
    var message: String

    enum CodingKeys: String, CodingKey {
        case key, mode, kind, winner, shadowed, message
        case winnerSource = "winner_source"
        case winnerTier = "winner_tier"
        case loserSource = "loser_source"
        case loserTier = "loser_tier"
    }

    init(
        key: String,
        mode: String?,
        kind: String,
        winnerSource: String,
        winnerTier: String,
        loserSource: String,
        loserTier: String,
        message: String
    ) {
        self.key = key
        self.mode = mode
        self.kind = kind
        self.winnerSource = winnerSource
        self.winnerTier = winnerTier
        self.loserSource = loserSource
        self.loserTier = loserTier
        self.message = message
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = try container.decode(String.self, forKey: .key)
        mode = try container.decodeIfPresent(String.self, forKey: .mode)
        kind = try container.decode(String.self, forKey: .kind)
        winnerSource = try container.decodeIfPresent(String.self, forKey: .winnerSource)
            ?? container.decode(String.self, forKey: .winner)
        winnerTier = try container.decode(String.self, forKey: .winnerTier)
        loserSource = try container.decodeIfPresent(String.self, forKey: .loserSource)
            ?? container.decode(String.self, forKey: .shadowed)
        loserTier = try container.decode(String.self, forKey: .loserTier)
        message = try container.decode(String.self, forKey: .message)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(key, forKey: .key)
        try container.encodeIfPresent(mode, forKey: .mode)
        try container.encode(kind, forKey: .kind)
        try container.encode(winnerSource, forKey: .winner)
        try container.encode(winnerSource, forKey: .winnerSource)
        try container.encode(winnerTier, forKey: .winnerTier)
        try container.encode(loserSource, forKey: .shadowed)
        try container.encode(loserSource, forKey: .loserSource)
        try container.encode(loserTier, forKey: .loserTier)
        try container.encode(message, forKey: .message)
    }
}

struct OMGControlKeymapCheckResult: Codable, Equatable, Sendable {
    var ok: Bool
    var conflicts: [OMGControlKeymapConflict]
    var unknownActions: [OMGControlKeymapWarning]
    var warnings: [OMGControlKeymapWarning]

    enum CodingKeys: String, CodingKey {
        case ok, conflicts, warnings
        case unknownActions = "unknown_actions"
    }
}

struct OMGControlModeEnterParams: Codable, Equatable, Sendable {
    var name: String
    var once: Bool?
}

struct OMGControlModeExitParams: Codable, Equatable, Sendable {
    var all: Bool?
}

struct OMGControlModeResult: Codable, Equatable, Sendable {
    var ok: Bool
    var activeModes: [String]
    var currentMode: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case activeModes = "active_modes"
        case currentMode = "current_mode"
    }
}

struct OMGControlKeybindingInvokeParams: Codable, Equatable, Sendable {
    var callbackID: String
    var key: String
    var ctx: OMGControlActionContext

    enum CodingKeys: String, CodingKey {
        case key, ctx
        case callbackID = "callback_id"
    }
}

// MARK: - Host Snapshot & External Probe (Injectable for Tests)

/// Snapshot of OMG Settings > Shortcuts values used to classify Tier 1 (explicit) vs Tier 3 (default).
struct OMGHostShortcutSnapshot: Equatable, Sendable {
    var tabNumberModifiers: OMGNumberShortcutModifiers?
    var quickInputShortcut: String
    var inspectorPanelShortcuts: [Int: String]
    var toggleSidebarShortcut: String
    var toggleInboxShortcut: String
    var toggleInspectorShortcut: String
    var workspaceShortcuts: [Int: String]

    @MainActor
    static var defaults: OMGHostShortcutSnapshot {
        var inspector: [Int: String] = [:]
        for slot in 1...4 {
            inspector[slot] = OMGKeyboardShortcut.defaultInspectorPanel(slot: slot).storageValue
        }
        var workspaces: [Int: String] = [:]
        for slot in 0...9 {
            workspaces[slot] = TerminalWorkspaceStore.defaultShortcut(slot: slot)
        }
        return OMGHostShortcutSnapshot(
            tabNumberModifiers: nil,
            quickInputShortcut: OMGKeyboardShortcut.defaultQuickInput.storageValue,
            inspectorPanelShortcuts: inspector,
            toggleSidebarShortcut: OMGKeyboardShortcut.defaultToggleSidebar.storageValue,
            toggleInboxShortcut: OMGKeyboardShortcut.defaultToggleInbox.storageValue,
            toggleInspectorShortcut: OMGKeyboardShortcut.defaultToggleInspector.storageValue,
            workspaceShortcuts: workspaces
        )
    }

    @MainActor
    static func currentLive() -> OMGHostShortcutSnapshot {
        let settings = OhMyGhosttySettings.shared
        let workspaceStore = TerminalWorkspaceStore.shared
        var inspector: [Int: String] = [:]
        for slot in 1...4 {
            inspector[slot] = settings.inspectorPanelShortcut(slot: slot)
        }
        var workspaces: [Int: String] = [:]
        for slot in 0...9 {
            workspaces[slot] = workspaceStore.shortcut(slot: slot)
        }
        return OMGHostShortcutSnapshot(
            tabNumberModifiers: settings.tabNumberModifiers,
            quickInputShortcut: settings.quickInputShortcut,
            inspectorPanelShortcuts: inspector,
            toggleSidebarShortcut: settings.toggleSidebarShortcut,
            toggleInboxShortcut: settings.toggleInboxShortcut,
            toggleInspectorShortcut: settings.toggleInspectorShortcut,
            workspaceShortcuts: workspaces
        )
    }
}

/// Tier 4 probe for Ghostty keybinds (`ghostty_config_key_is_binding`) and macOS menu key equivalents.
@MainActor
protocol OMGExternalBindingProbing {
    func ghosttyBindingLabel(for chord: OMGKeyChord) -> String?
    func menuBindingTitle(for chord: OMGKeyChord, excluding action: Selector?) -> String?
}

@MainActor
struct LiveOMGExternalBindingProbe: OMGExternalBindingProbing {
    func ghosttyBindingLabel(for chord: OMGKeyChord) -> String? {
        guard let config = (NSApp.delegate as? AppDelegate)?.ghostty.config.config,
              let event = chord.makeSyntheticNSEvent() else {
            return nil
        }
        var ghosttyEvent = event.ghosttyKeyEvent(GHOSTTY_ACTION_PRESS)
        let bound = (event.characters ?? "").withCString { ptr in
            ghosttyEvent.text = ptr
            return ghostty_config_key_is_binding(config, ghosttyEvent)
        }
        return bound ? "ghostty config" : nil
    }

    func menuBindingTitle(for chord: OMGKeyChord, excluding action: Selector?) -> String? {
        guard let shortcut = chord.toOMGKeyboardShortcut() else { return nil }
        return shortcut.conflictingMenuItemTitle(excluding: action)
    }
}

// MARK: - Sequence / Mode Resolution Result

enum OMGSequenceOrModeResult: Equatable, Sendable {
    case notHandled
    case consumedPendingSequence(pending: [OMGKeyChord])
    case cancelledPendingSequence
    case exitedMode(name: String)
    case swallowedByExclusiveMode(name: String)
    case matched(OMGKeyBindingEntry, exitedOnceMode: String?)
}

// MARK: - Keymap Store

/// Central 4-tier keymap store, sequence/mode state machine, and conflict analyzer (Section 10.2).
@MainActor
final class OMGKeymapStore {
    typealias EventEmitter = @MainActor (_ topic: OMGControlEventTopic, _ data: OMGControlJSON) -> Void

    static let shared = OMGKeymapStore()

    private struct LuaKeymapBundle {
        let ownerConnectionID: ObjectIdentifier
        let generation: UInt64?
        let bindings: [OMGKeyBindingEntry]
        let unbinds: Set<OMGKeyBindingSpec>
        let modes: [String: OMGKeyModeDefinition]
        let warnings: [OMGControlKeymapWarning]
        let sequenceConflicts: [OMGControlKeymapConflict]
    }

    private let hostSnapshotProvider: @MainActor () -> OMGHostShortcutSnapshot
    private let externalProbe: any OMGExternalBindingProbing
    private let actionExistsChecker: @MainActor (String) -> Bool
    var eventEmitter: EventEmitter?

    private var activeLua: LuaKeymapBundle?
    private var stagedLuaByOwner: [ObjectIdentifier: LuaKeymapBundle] = [:]

    /// Active mode stack (last element is top / most recently entered).
    private(set) var modeStack: [OMGActiveKeyMode] = []
    /// In-progress `>` sequence chords (empty when no sequence is pending).
    private(set) var pendingChords: [OMGKeyChord] = []
    /// Mode context in which `pendingChords` was started (`nil` for root).
    private(set) var pendingMode: String?

    init(
        hostSnapshotProvider: @escaping @MainActor () -> OMGHostShortcutSnapshot = { .currentLive() },
        externalProbe: (any OMGExternalBindingProbing)? = nil,
        actionExistsChecker: @escaping @MainActor (String) -> Bool = {
            ExtensionActionRegistry.shared.action(named: $0) != nil
        },
        eventEmitter: EventEmitter? = nil
    ) {
        self.hostSnapshotProvider = hostSnapshotProvider
        self.externalProbe = externalProbe ?? LiveOMGExternalBindingProbe()
        self.actionExistsChecker = actionExistsChecker
        self.eventEmitter = eventEmitter
    }

    // MARK: - Apply / Commit / Revoke

    /// Applies `keymap.apply` from a v2 `user` connection.
    /// When `staged` is `true`, buffers the keymap until `commitGeneration` on `client.ready`.
    @discardableResult
    func apply(
        params: OMGControlKeymapApplyParams,
        ownerConnectionID: ObjectIdentifier,
        staged: Bool = false
    ) -> OMGControlKeymapApplyResult {
        var warnings: [OMGControlKeymapWarning] = []
        var sequenceConflicts: [OMGControlKeymapConflict] = []
        var modes: [String: OMGKeyModeDefinition] = [:]

        for modeInput in params.modes ?? [] {
            let normalized = modeInput.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard OMGKeyBindingSpec.isValidModeName(normalized) else {
                warnings.append(OMGControlKeymapWarning(
                    kind: "invalid_mode",
                    key: nil,
                    source: modeInput.source ?? "init.lua",
                    message: "Invalid mode name `\(modeInput.name)`"
                ))
                continue
            }
            modes[normalized] = OMGKeyModeDefinition(
                name: normalized,
                exclusive: modeInput.exclusive ?? false,
                onEnter: modeInput.onEnterCallbackID ?? modeInput.onEnter,
                onExit: modeInput.onExitCallbackID ?? modeInput.onExit,
                source: modeInput.source ?? "init.lua",
                ownerConnectionID: ownerConnectionID
            )
        }

        var unbinds = Set<OMGKeyBindingSpec>()
        for unbindInput in params.unbinds ?? [] {
            do {
                let spec = try OMGKeyBindingSpec(parsing: unbindInput.key)
                unbinds.insert(spec)
            } catch {
                warnings.append(OMGControlKeymapWarning(
                    kind: "invalid_unbind",
                    key: unbindInput.key,
                    source: unbindInput.source ?? "init.lua",
                    message: "Invalid unbind key `\(unbindInput.key)`: \(error.localizedDescription)"
                ))
            }
        }

        var acceptedBindings: [OMGKeyBindingEntry] = []
        for input in params.bindings ?? [] {
            let source = input.source ?? "init.lua"
            let spec: OMGKeyBindingSpec
            do {
                spec = try OMGKeyBindingSpec(parsing: input.key)
            } catch {
                warnings.append(OMGControlKeymapWarning(
                    kind: "invalid_key",
                    key: input.key,
                    source: source,
                    message: "Invalid key `\(input.key)`: \(error.localizedDescription)"
                ))
                continue
            }

            let when: OMGKeyWhen
            if let rawWhen = input.when {
                guard let parsedWhen = OMGKeyWhen(rawValue: rawWhen) else {
                    warnings.append(OMGControlKeymapWarning(
                        kind: "invalid_when",
                        key: spec.canonical,
                        source: source,
                        message: "Invalid `when` context `\(rawWhen)`"
                    ))
                    continue
                }
                when = parsedWhen
            } else {
                when = .terminalOrLayer
            }

            let target: OMGKeyBindingTarget
            if let action = input.action, !action.isEmpty {
                target = .action(name: action, args: input.args)
            } else if let callbackID = input.callbackID, !callbackID.isEmpty {
                // Section 10.4: Mode bindings can only bind action names, not Lua functions.
                if spec.mode != nil {
                    warnings.append(OMGControlKeymapWarning(
                        kind: "mode_callback_disallowed",
                        key: spec.canonical,
                        source: source,
                        message: "Mode binding `\(spec.canonical)` cannot bind a Lua function; bind an action name instead"
                    ))
                    continue
                }
                target = .luaCallback(callbackID: callbackID, ownerConnectionID: ownerConnectionID)
            } else {
                warnings.append(OMGControlKeymapWarning(
                    kind: "missing_target",
                    key: spec.canonical,
                    source: source,
                    message: "Binding `\(spec.canonical)` must specify `action` or `callback_id`"
                ))
                continue
            }

            // Ensure mode exists (auto-create non-exclusive mode if referenced without explicit omg.mode).
            if let modeName = spec.mode, modes[modeName] == nil {
                modes[modeName] = OMGKeyModeDefinition(
                    name: modeName,
                    exclusive: false,
                    onEnter: nil,
                    onExit: nil,
                    source: source,
                    ownerConnectionID: ownerConnectionID
                )
            }

            let entry = OMGKeyBindingEntry(
                spec: spec,
                target: target,
                when: when,
                passthrough: input.passthrough ?? false,
                tier: .luaUser,
                source: source,
                ownerConnectionID: ownerConnectionID
            )

            // Apply Rex / Section 10.2 rule: same key cannot both execute immediately and be a prefix;
            // later declaration wins and emits a warning.
            resolveLuaInsertConflict(
                newEntry: entry,
                existing: &acceptedBindings,
                warnings: &warnings,
                conflicts: &sequenceConflicts
            )
        }

        let bundle = LuaKeymapBundle(
            ownerConnectionID: ownerConnectionID,
            generation: params.generation,
            bindings: acceptedBindings,
            unbinds: unbinds,
            modes: modes,
            warnings: warnings,
            sequenceConflicts: sequenceConflicts
        )

        if staged {
            stagedLuaByOwner[ownerConnectionID] = bundle
        } else {
            activeLua = bundle
            pruneInvalidModesAfterUpdate()
            emitKeymapChanged(generation: params.generation)
        }

        return OMGControlKeymapApplyResult(
            ok: true,
            staged: staged,
            generation: params.generation,
            bindingCount: acceptedBindings.count,
            modeCount: modes.count,
            warnings: warnings
        )
    }

    /// Atomically commits staged Lua keymap on `client.ready {generation}`.
    func commitGeneration(
        newOwnerConnectionID: ObjectIdentifier,
        previousOwnerConnectionID: ObjectIdentifier?
    ) {
        if let previousOwnerConnectionID {
            stagedLuaByOwner.removeValue(forKey: previousOwnerConnectionID)
        }
        if let staged = stagedLuaByOwner.removeValue(forKey: newOwnerConnectionID) {
            activeLua = staged
            pruneInvalidModesAfterUpdate()
            emitKeymapChanged(generation: staged.generation)
        } else if let previousOwnerConnectionID, activeLua?.ownerConnectionID == previousOwnerConnectionID {
            // New generation had no keymap.apply calls; clear old generation's bindings.
            activeLua = nil
            pruneInvalidModesAfterUpdate()
            emitKeymapChanged(generation: nil)
        }
    }

    /// Discards staged keymap for a failed generation without touching active bindings.
    func discardStaged(for ownerConnectionID: ObjectIdentifier) {
        stagedLuaByOwner.removeValue(forKey: ownerConnectionID)
    }

    /// Revokes all active and staged keymap entries & modes owned by `ownerConnectionID` on disconnect.
    func revoke(for ownerConnectionID: ObjectIdentifier) {
        stagedLuaByOwner.removeValue(forKey: ownerConnectionID)
        var changed = false
        if activeLua?.ownerConnectionID == ownerConnectionID {
            activeLua = nil
            changed = true
        }
        let hadModes = !modeStack.isEmpty
        modeStack.removeAll { $0.ownerConnectionID == ownerConnectionID }
        if !pendingChords.isEmpty {
            pendingChords.removeAll()
            pendingMode = nil
        }
        if hadModes && modeStack.isEmpty {
            emitModeChanged(action: "revoked", mode: nil, once: false)
        }
        if changed {
            emitKeymapChanged(generation: nil)
        }
    }

    // MARK: - Mode Stack

    @discardableResult
    func enterMode(name: String, once: Bool = false) throws -> OMGControlModeResult {
        let normalized = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let modeDef = activeLua?.modes[normalized] else {
            throw OMGControlError.notFound("Key mode `\(name)` is not defined")
        }
        pendingChords.removeAll()
        pendingMode = nil
        modeStack.append(OMGActiveKeyMode(
            name: modeDef.name,
            exclusive: modeDef.exclusive,
            once: once,
            ownerConnectionID: modeDef.ownerConnectionID
        ))
        emitModeChanged(action: "enter", mode: modeDef.name, once: once)
        return currentModeResult()
    }

    @discardableResult
    func exitMode(all: Bool = false) -> OMGControlModeResult {
        pendingChords.removeAll()
        pendingMode = nil
        guard !modeStack.isEmpty else { return currentModeResult() }
        if all {
            modeStack.removeAll()
            emitModeChanged(action: "exit_all", mode: nil, once: false)
        } else {
            let popped = modeStack.removeLast()
            emitModeChanged(action: "exit", mode: popped.name, once: false)
        }
        return currentModeResult()
    }

    func currentModeResult() -> OMGControlModeResult {
        OMGControlModeResult(
            ok: true,
            activeModes: modeStack.map(\.name),
            currentMode: modeStack.last?.name
        )
    }

    // MARK: - Stage 5: Pending Sequence & Mode Stack Handling

    func handleSequenceOrMode(
        candidates: [OMGKeyChord],
        focusContext: OMGKeyFocusContext
    ) -> OMGSequenceOrModeResult {
        guard !candidates.isEmpty else { return .notHandled }
        let primary = candidates[0]

        // 1. Continue or cancel an active pending `>` sequence.
        if !pendingChords.isEmpty {
            let scopeMode = pendingMode
            let scopedBindings = luaBindings(inMode: scopeMode).filter { $0.when.matches(focusContext) }

            for candidate in candidates {
                let extended = pendingChords + [candidate]
                if let exact = scopedBindings.first(where: { $0.spec.sequence.chords == extended }) {
                    pendingChords.removeAll()
                    pendingMode = nil
                    let exitedOnce = popOnceModeIfNeeded(for: scopeMode)
                    return .matched(exact, exitedOnceMode: exitedOnce)
                }
                if scopedBindings.contains(where: { Self.isStrictPrefix(extended, of: $0.spec.sequence.chords) }) {
                    pendingChords = extended
                    return .consumedPendingSequence(pending: pendingChords)
                }
            }

            // Esc (or any non-matching continuation) cancels the pending sequence.
            pendingChords.removeAll()
            pendingMode = nil
            return .cancelledPendingSequence
        }

        // 2. Active mode stack (most recently entered mode first).
        if let topMode = modeStack.last {
            // Check modes from top down; stop at the first exclusive mode.
            for index in stride(from: modeStack.count - 1, through: 0, by: -1) {
                let activeMode = modeStack[index]
                let modeBindings = luaBindings(inMode: activeMode.name).filter { $0.when.matches(focusContext) }

                for candidate in candidates {
                    if let exact = modeBindings.first(where: { $0.spec.sequence.chords == [candidate] }) {
                        let exitedOnce = popOnceModeIfNeeded(for: activeMode.name)
                        return .matched(exact, exitedOnceMode: exitedOnce)
                    }
                    if modeBindings.contains(where: { Self.isStrictPrefix([candidate], of: $0.spec.sequence.chords) }) {
                        pendingChords = [candidate]
                        pendingMode = activeMode.name
                        return .consumedPendingSequence(pending: pendingChords)
                    }
                }

                // Esc exits the current top mode unless that mode explicitly bound Esc (checked above).
                if index == modeStack.count - 1, primary.isEscape {
                    let popped = modeStack.removeLast()
                    emitModeChanged(action: "exit", mode: popped.name, once: false)
                    return .exitedMode(name: popped.name)
                }

                // Exclusive mode swallows unbound keys.
                if activeMode.exclusive {
                    return .swallowedByExclusiveMode(name: activeMode.name)
                }
            }

            // If Esc was pressed in a non-exclusive mode that didn't bind Esc, we already exited above.
            _ = topMode
        }

        // 3. Root-level `>` sequence prefix check (respecting `when` context).
        let rootSequences = luaBindings(inMode: nil).filter {
            !$0.spec.sequence.isSingle && $0.when.matches(focusContext)
        }
        if !rootSequences.isEmpty {
            // Tier 1 Settings explicit single-key override takes precedence over Lua sequence prefix.
            let tier1 = hostBindings().filter { $0.tier == .settingsExplicit }
            for candidate in candidates {
                let shadowedBySettings = tier1.contains {
                    $0.spec.sequence.chords == [candidate] && $0.when.matches(focusContext)
                }
                if shadowedBySettings { continue }
                if rootSequences.contains(where: { Self.isStrictPrefix([candidate], of: $0.spec.sequence.chords) }) {
                    pendingChords = [candidate]
                    pendingMode = nil
                    return .consumedPendingSequence(pending: pendingChords)
                }
            }
        }

        return .notHandled
    }

    // MARK: - Stage 6: 4-Tier Binding Lookup

    /// Resolves the highest-precedence root-level single-key binding matching `candidates` in `focusContext`.
    /// Precedence: Tier 1 (Settings explicit) > Tier 2 (Lua `omg.bind`) > Tier 3 (OMG default minus `omg.unbind`).
    /// Tier 4 (Ghostty & Menu) is handled by Stage 7 pass-through when this returns `nil`.
    func resolveRootBinding(
        candidates: [OMGKeyChord],
        focusContext: OMGKeyFocusContext
    ) -> OMGKeyBindingEntry? {
        guard !candidates.isEmpty else { return nil }
        let allHost = hostBindings()
        let unbinds = activeLua?.unbinds ?? []

        // Tier 1: Settings explicitly modified shortcuts
        for candidate in candidates {
            if let match = allHost.first(where: {
                $0.tier == .settingsExplicit &&
                    $0.spec.sequence.chords == [candidate] &&
                    $0.when.matches(focusContext)
            }) {
                return match
            }
        }

        // Tier 2: Lua `user` bindings (root-level single chords)
        let rootLua = luaBindings(inMode: nil).filter(\.spec.sequence.isSingle)
        for candidate in candidates {
            if let match = rootLua.first(where: {
                $0.spec.sequence.chords == [candidate] && $0.when.matches(focusContext)
            }) {
                return match
            }
        }

        // Tier 3: OMG built-in default shortcuts (removable via `omg.unbind`)
        for candidate in candidates {
            if let match = allHost.first(where: {
                $0.tier == .omgDefault &&
                    $0.spec.sequence.chords == [candidate] &&
                    !unbinds.contains($0.spec) &&
                    $0.when.matches(focusContext)
            }) {
                return match
            }
        }

        return nil
    }

    // MARK: - Introspection (`keymap.list`, `keymap.check`, Settings Conflict)

    func list(params: OMGControlKeymapListParams = .init()) -> OMGControlKeymapListResult {
        let filterMode = params.mode?.lowercased()
        let includeDefaults = params.includeDefaults ?? true

        let allHost = hostBindings()
        let unbinds = activeLua?.unbinds ?? []
        let luaAll = activeLua?.bindings ?? []

        var combined: [OMGKeyBindingEntry] = []
        if filterMode == nil {
            combined.append(contentsOf: allHost.filter { $0.tier == .settingsExplicit })
        }
        combined.append(contentsOf: luaAll.filter { filterMode == nil || $0.spec.mode == filterMode })
        if filterMode == nil, includeDefaults {
            combined.append(contentsOf: allHost.filter {
                $0.tier == .omgDefault && !unbinds.contains($0.spec)
            })
        }

        // Determine active vs shadowed by spec canonical key (higher tier wins).
        var winnerBySpec: [OMGKeyBindingSpec: OMGKeyBindingEntry] = [:]
        for entry in combined {
            if let existing = winnerBySpec[entry.spec] {
                if entry.tier < existing.tier {
                    winnerBySpec[entry.spec] = entry
                }
            } else {
                winnerBySpec[entry.spec] = entry
            }
        }

        let listEntries: [OMGControlKeymapListEntry] = combined.map { entry in
            let winner = winnerBySpec[entry.spec]
            let isActive = winner == entry
            let shadowedBy: String? = isActive ? nil : winner?.source
            return OMGControlKeymapListEntry(
                key: entry.spec.canonical,
                mode: entry.spec.mode,
                action: entry.actionDisplayName,
                callbackID: entry.callbackID,
                when: entry.when.rawValue,
                passthrough: entry.passthrough,
                tier: entry.tier.wireValue,
                sourceKind: entry.tier.wireValue,
                source: entry.source,
                active: isActive,
                shadowed: !isActive,
                shadowedBy: shadowedBy
            )
        }

        let activeModeNames = Set(modeStack.map(\.name))
        let modeInfos: [OMGControlKeymapModeInfo] = (activeLua?.modes.values ?? [String: OMGKeyModeDefinition]().values)
            .sorted { $0.name < $1.name }
            .map { modeDef in
                OMGControlKeymapModeInfo(
                    name: modeDef.name,
                    exclusive: modeDef.exclusive,
                    active: activeModeNames.contains(modeDef.name),
                    source: modeDef.source
                )
            }

        return OMGControlKeymapListResult(
            generation: activeLua?.generation,
            bindings: listEntries,
            modes: modeInfos,
            activeModes: modeStack.map(\.name)
        )
    }

    /// Computes all conflicts & shadowing across all 4 tiers (Settings, Lua, OMG default, Ghostty/Menu)
    /// plus unknown action warnings (Section 10.2).
    func check(params: OMGControlKeymapCheckParams = .init()) -> OMGControlKeymapCheckResult {
        let filterMode = params.mode?.lowercased()
        let allHost = hostBindings()
        let unbinds = activeLua?.unbinds ?? []
        let luaAll = (activeLua?.bindings ?? []).filter { filterMode == nil || $0.spec.mode == filterMode }

        var conflicts: [OMGControlKeymapConflict] = activeLua?.sequenceConflicts.filter {
            filterMode == nil || $0.mode == filterMode
        } ?? []
        let warnings: [OMGControlKeymapWarning] = activeLua?.warnings ?? []
        var unknownActions: [OMGControlKeymapWarning] = []

        // 1. Check unknown actions in Lua bindings.
        for entry in luaAll {
            if case .action(let name, _) = entry.target, !actionExistsChecker(name) {
                unknownActions.append(OMGControlKeymapWarning(
                    kind: "unknown_action",
                    key: entry.spec.canonical,
                    action: name,
                    source: entry.source,
                    message: "Unknown action `\(name)` bound to `\(entry.spec.canonical)`"
                ))
            }
        }

        // 2. Compare Tier 1 (Settings), Tier 2 (Lua), Tier 3 (OMG default) for root-level bindings.
        if filterMode == nil {
            let tier1 = allHost.filter { $0.tier == .settingsExplicit }
            let tier2Root = luaAll.filter { $0.spec.mode == nil }
            let tier3 = allHost.filter { $0.tier == .omgDefault && !unbinds.contains($0.spec) }

            // Tier 1 vs Tier 2
            for sEntry in tier1 {
                for lEntry in tier2Root where chordsOverlap(sEntry.spec.sequence.chords, lEntry.spec.sequence.chords) {
                    conflicts.append(OMGControlKeymapConflict(
                        key: lEntry.spec.canonical,
                        mode: nil,
                        kind: "shadowed",
                        winnerSource: sEntry.source,
                        winnerTier: sEntry.tier.wireValue,
                        loserSource: lEntry.source,
                        loserTier: lEntry.tier.wireValue,
                        message: "`\(lEntry.spec.canonical)` (\(lEntry.source)) is shadowed by \(sEntry.source)"
                    ))
                }
            }

            // Tier 2 vs Tier 3
            for lEntry in tier2Root {
                for dEntry in tier3 where chordsOverlap(lEntry.spec.sequence.chords, dEntry.spec.sequence.chords) {
                    conflicts.append(OMGControlKeymapConflict(
                        key: dEntry.spec.canonical,
                        mode: nil,
                        kind: "shadowed",
                        winnerSource: lEntry.source,
                        winnerTier: lEntry.tier.wireValue,
                        loserSource: dEntry.source,
                        loserTier: dEntry.tier.wireValue,
                        message: "`\(dEntry.spec.canonical)` (\(dEntry.source)) is shadowed by \(lEntry.source)"
                    ))
                }
            }

            // Tier 1 vs Tier 3 (e.g. user customized shortcut A to collide with default shortcut B)
            for sEntry in tier1 {
                for dEntry in tier3 where sEntry.spec == dEntry.spec {
                    conflicts.append(OMGControlKeymapConflict(
                        key: dEntry.spec.canonical,
                        mode: nil,
                        kind: "shadowed",
                        winnerSource: sEntry.source,
                        winnerTier: sEntry.tier.wireValue,
                        loserSource: dEntry.source,
                        loserTier: dEntry.tier.wireValue,
                        message: "`\(dEntry.spec.canonical)` (\(dEntry.source)) is shadowed by \(sEntry.source)"
                    ))
                }
            }

            // Tier 1 & Tier 2 & Tier 3 vs Tier 4 (Ghostty keybind & macOS Menu)
            var checkedSpecs = Set<OMGKeyBindingSpec>()
            let higherTiers = tier1 + tier2Root + tier3
            for entry in higherTiers {
                guard entry.spec.sequence.isSingle,
                      let chord = entry.spec.sequence.chords.first,
                      checkedSpecs.insert(entry.spec).inserted else { continue }

                if let ghosttyLabel = externalProbe.ghosttyBindingLabel(for: chord) {
                    conflicts.append(OMGControlKeymapConflict(
                        key: entry.spec.canonical,
                        mode: nil,
                        kind: "shadowed",
                        winnerSource: entry.source,
                        winnerTier: entry.tier.wireValue,
                        loserSource: ghosttyLabel,
                        loserTier: OMGKeyBindingTier.ghosttyAndMenu.wireValue,
                        message: "`\(entry.spec.canonical)` (\(ghosttyLabel)) is shadowed by \(entry.source)"
                    ))
                }

                let excludedMenuAction: Selector? = if case .hostBuiltin(let builtin) = entry.target {
                    builtin.ownMenuSelector
                } else {
                    nil
                }
                if let menuTitle = externalProbe.menuBindingTitle(for: chord, excluding: excludedMenuAction) {
                    conflicts.append(OMGControlKeymapConflict(
                        key: entry.spec.canonical,
                        mode: nil,
                        kind: "shadowed",
                        winnerSource: entry.source,
                        winnerTier: entry.tier.wireValue,
                        loserSource: "menu: \(menuTitle)",
                        loserTier: OMGKeyBindingTier.ghosttyAndMenu.wireValue,
                        message: "`\(entry.spec.canonical)` (menu: \(menuTitle)) is shadowed by \(entry.source)"
                    ))
                }
            }
        }

        return OMGControlKeymapCheckResult(
            ok: conflicts.isEmpty && unknownActions.isEmpty && warnings.isEmpty,
            conflicts: conflicts,
            unknownActions: unknownActions,
            warnings: warnings
        )
    }

    /// Returns a human-readable conflict label if an active Lua binding uses `shortcut`,
    /// for display in Settings > Shortcuts and `TerminalWorkspaceStore.shortcutConflict`.
    func luaConflictDescription(for shortcut: OMGKeyboardShortcut) -> String? {
        guard let chord = OMGKeyChord(shortcut: shortcut) else { return nil }
        let rootLua = luaBindings(inMode: nil)
        guard let match = rootLua.first(where: { $0.spec.sequence.chords.first == chord }) else {
            return nil
        }
        if let action = match.actionDisplayName {
            return "Lua: \(action) (\(match.source))"
        }
        return "Lua (\(match.source))"
    }

    // MARK: - Internal Helpers

    private func luaBindings(inMode mode: String?) -> [OMGKeyBindingEntry] {
        (activeLua?.bindings ?? []).filter { $0.spec.mode == mode }
    }

    private func popOnceModeIfNeeded(for modeName: String?) -> String? {
        guard let modeName, let top = modeStack.last, top.name == modeName, top.once else {
            return nil
        }
        let popped = modeStack.removeLast()
        emitModeChanged(action: "exit_once", mode: popped.name, once: true)
        return popped.name
    }

    private func pruneInvalidModesAfterUpdate() {
        let validNames = Set(activeLua?.modes.keys ?? [String: OMGKeyModeDefinition]().keys)
        let before = modeStack.map(\.name)
        modeStack.removeAll { !validNames.contains($0.name) }
        if !pendingChords.isEmpty, let pendingMode, !validNames.contains(pendingMode) {
            pendingChords.removeAll()
            self.pendingMode = nil
        }
        if modeStack.map(\.name) != before {
            emitModeChanged(action: "pruned", mode: modeStack.last?.name, once: false)
        }
    }

    private func resolveLuaInsertConflict(
        newEntry: OMGKeyBindingEntry,
        existing: inout [OMGKeyBindingEntry],
        warnings: inout [OMGControlKeymapWarning],
        conflicts: inout [OMGControlKeymapConflict]
    ) {
        let newMode = newEntry.spec.mode
        let newChords = newEntry.spec.sequence.chords

        var removedIndices: [Int] = []
        for (idx, old) in existing.enumerated() where old.spec.mode == newMode {
            let oldChords = old.spec.sequence.chords
            if oldChords == newChords {
                removedIndices.append(idx)
                let msg = "Duplicate Lua binding for `\(newEntry.spec.canonical)` (\(newEntry.source) overrides \(old.source))"
                warnings.append(OMGControlKeymapWarning(
                    kind: "duplicate",
                    key: newEntry.spec.canonical,
                    source: newEntry.source,
                    message: msg
                ))
                conflicts.append(OMGControlKeymapConflict(
                    key: newEntry.spec.canonical,
                    mode: newMode,
                    kind: "duplicate",
                    winnerSource: newEntry.source,
                    winnerTier: OMGKeyBindingTier.luaUser.wireValue,
                    loserSource: old.source,
                    loserTier: OMGKeyBindingTier.luaUser.wireValue,
                    message: msg
                ))
            } else if Self.isStrictPrefix(oldChords, of: newChords) || Self.isStrictPrefix(newChords, of: oldChords) {
                removedIndices.append(idx)
                let msg = "Sequence/key prefix conflict between `\(old.spec.canonical)` (\(old.source)) and `\(newEntry.spec.canonical)` (\(newEntry.source)); later declaration wins"
                warnings.append(OMGControlKeymapWarning(
                    kind: "sequence_prefix",
                    key: newEntry.spec.canonical,
                    source: newEntry.source,
                    message: msg
                ))
                conflicts.append(OMGControlKeymapConflict(
                    key: newEntry.spec.canonical,
                    mode: newMode,
                    kind: "sequence_prefix",
                    winnerSource: newEntry.source,
                    winnerTier: OMGKeyBindingTier.luaUser.wireValue,
                    loserSource: old.source,
                    loserTier: OMGKeyBindingTier.luaUser.wireValue,
                    message: msg
                ))
            }
        }

        for idx in removedIndices.reversed() {
            existing.remove(at: idx)
        }
        existing.append(newEntry)
    }

    private func hostBindings() -> [OMGKeyBindingEntry] {
        let snapshot = hostSnapshotProvider()
        var entries: [OMGKeyBindingEntry] = []

        func appendShortcut(
            storage: String,
            defaultStorage: String,
            builtin: OMGHostBuiltinShortcut,
            when: OMGKeyWhen = .any
        ) {
            guard let shortcut = OMGKeyboardShortcut(storageValue: storage),
                  let chord = OMGKeyChord(shortcut: shortcut),
                  let sequence = try? OMGKeySequence(chords: [chord]),
                  let spec = try? OMGKeyBindingSpec(mode: nil, sequence: sequence) else {
                return
            }
            let isExplicit = storage != defaultStorage
            entries.append(OMGKeyBindingEntry(
                spec: spec,
                target: .hostBuiltin(builtin),
                when: when,
                passthrough: false,
                tier: isExplicit ? .settingsExplicit : .omgDefault,
                source: isExplicit ? "Settings" : "OMG default",
                ownerConnectionID: nil
            ))
        }

        // 1. Tab number shortcuts (extracted from EditorCommandRouter -> Stage 6).
        let effectiveTabMods = snapshot.tabNumberModifiers ?? .command
        let isTabModsExplicit = snapshot.tabNumberModifiers != nil && snapshot.tabNumberModifiers != .command
        for digit in 1...9 {
            let storage = effectiveTabMods.shortcut(digit: digit)
            let defaultStorage = OMGNumberShortcutModifiers.command.shortcut(digit: digit)
            appendShortcut(
                storage: storage,
                defaultStorage: isTabModsExplicit ? defaultStorage : storage,
                builtin: .tabGoto(digit: digit),
                when: .any
            )
        }

        // 2. Workspace shortcuts (slots 0..9 + ctrl+cmd+left/right).
        for slot in 0...9 {
            let defaultVal = TerminalWorkspaceStore.defaultShortcut(slot: slot)
            let currentVal = snapshot.workspaceShortcuts[slot] ?? defaultVal
            appendShortcut(
                storage: currentVal,
                defaultStorage: defaultVal,
                builtin: slot == 0 ? .workspaceSwitcher : .workspaceSlot(slot),
                when: .any
            )
        }
        if let leftSpec = try? OMGKeyBindingSpec(parsing: "cmd+ctrl+left") {
            entries.append(OMGKeyBindingEntry(
                spec: leftSpec,
                target: .hostBuiltin(.workspaceStep(delta: -1)),
                when: .any,
                passthrough: false,
                tier: .omgDefault,
                source: "OMG default",
                ownerConnectionID: nil
            ))
        }
        if let rightSpec = try? OMGKeyBindingSpec(parsing: "cmd+ctrl+right") {
            entries.append(OMGKeyBindingEntry(
                spec: rightSpec,
                target: .hostBuiltin(.workspaceStep(delta: 1)),
                when: .any,
                passthrough: false,
                tier: .omgDefault,
                source: "OMG default",
                ownerConnectionID: nil
            ))
        }

        // 3. QuickInput toggle & history.
        appendShortcut(
            storage: snapshot.quickInputShortcut,
            defaultStorage: OMGKeyboardShortcut.defaultQuickInput.storageValue,
            builtin: .quickInputToggle,
            when: .any
        )
        appendShortcut(
            storage: OMGKeyboardShortcut.quickInputHistory.storageValue,
            defaultStorage: OMGKeyboardShortcut.quickInputHistory.storageValue,
            builtin: .quickInputHistory,
            when: .any
        )

        // 4. Inspector panel slots 1..4.
        for slot in 1...4 {
            let defaultVal = OMGKeyboardShortcut.defaultInspectorPanel(slot: slot).storageValue
            let currentVal = snapshot.inspectorPanelShortcuts[slot] ?? defaultVal
            appendShortcut(
                storage: currentVal,
                defaultStorage: defaultVal,
                builtin: .inspectorPanel(slot: slot),
                when: .any
            )
        }

        // 5. Sidebar / Inbox / Inspector menu-backed toggles.
        appendShortcut(
            storage: snapshot.toggleSidebarShortcut,
            defaultStorage: OMGKeyboardShortcut.defaultToggleSidebar.storageValue,
            builtin: .sidebarToggle,
            when: .any
        )
        appendShortcut(
            storage: snapshot.toggleInboxShortcut,
            defaultStorage: OMGKeyboardShortcut.defaultToggleInbox.storageValue,
            builtin: .inboxToggle,
            when: .any
        )
        appendShortcut(
            storage: snapshot.toggleInspectorShortcut,
            defaultStorage: OMGKeyboardShortcut.defaultToggleInspector.storageValue,
            builtin: .inspectorToggle,
            when: .any
        )

        return entries
    }

    private static func isStrictPrefix(_ prefix: [OMGKeyChord], of full: [OMGKeyChord]) -> Bool {
        guard prefix.count < full.count else { return false }
        return Array(full.prefix(prefix.count)) == prefix
    }

    private func chordsOverlap(_ lhs: [OMGKeyChord], _ rhs: [OMGKeyChord]) -> Bool {
        lhs == rhs || Self.isStrictPrefix(lhs, of: rhs) || Self.isStrictPrefix(rhs, of: lhs)
    }

    private func emitKeymapChanged(generation: UInt64?) {
        var payload: [String: OMGControlJSON] = [
            "binding_count": .int(activeLua?.bindings.count ?? 0),
            "mode_count": .int(activeLua?.modes.count ?? 0),
        ]
        if let generation {
            payload["generation"] = .int(Int(generation))
        }
        eventEmitter?(.keymapChanged, .object(payload))
    }

    private func emitModeChanged(action: String, mode: String?, once: Bool) {
        var payload: [String: OMGControlJSON] = [
            "action": .string(action),
            "active_modes": .array(modeStack.map { .string($0.name) }),
            "once": .bool(once),
        ]
        if let mode {
            payload["mode"] = .string(mode)
        }
        if let current = modeStack.last?.name {
            payload["current_mode"] = .string(current)
        }
        eventEmitter?(.keymapModeChanged, .object(payload))
    }
}
