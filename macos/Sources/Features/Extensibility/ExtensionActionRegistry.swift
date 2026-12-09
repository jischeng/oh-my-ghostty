import Foundation

// MARK: - Action DTOs

/// Context passed when invoking an action (`ctx` in Section 8.1).
struct OMGControlActionContext: Codable, Equatable, Sendable {
    var workspaceID: String?
    var windowID: String?
    var tabID: String?
    var paneID: String?
    var blockID: String?
    var layerID: String?
    var origin: String?

    enum CodingKeys: String, CodingKey {
        case workspaceID = "workspace_id"
        case windowID = "window_id"
        case tabID = "tab_id"
        case paneID = "pane_id"
        case blockID = "block_id"
        case layerID = "layer_id"
        case origin
    }
}

/// Parameters for `action.register`.
struct OMGControlActionRegisterParams: Codable, Equatable, Sendable {
    var name: String
    var title: String
    var description: String?
    var category: String?
    var keywords: [String]?
    var repeats: Bool?
    var palette: Bool?
    var generation: UInt64?
}

/// Parameters for `action.unregister`.
struct OMGControlActionUnregisterParams: Codable, Equatable, Sendable {
    var name: String
}

/// Parameters for `action.list`.
struct OMGControlActionListParams: Codable, Equatable, Sendable {
    var category: String?
    var paletteOnly: Bool?
    var includeBuiltIn: Bool?

    enum CodingKeys: String, CodingKey {
        case category
        case paletteOnly = "palette_only"
        case includeBuiltIn = "include_builtin"
    }
}

/// Parameters for `action.invoke` (both client->host and host->client server request).
struct OMGControlActionInvokeParams: Codable, Equatable, Sendable {
    var name: String
    var args: OMGControlJSON?
    var ctx: OMGControlActionContext?
}

/// Wire representation of an action in `action.list` and `action.register` results.
struct OMGControlActionInfo: Codable, Equatable, Sendable {
    var name: String
    var title: String
    var description: String?
    var category: String?
    var keywords: [String]
    var repeats: Bool
    var palette: Bool
    var source: String
    var builtIn: Bool

    enum CodingKeys: String, CodingKey {
        case name, title, description, category, keywords, repeats, palette, source
        case builtIn = "built_in"
    }
}

// MARK: - Registry Entry

/// Registered action entry owned either by the host (built-in) or by a v2 client connection.
struct ExtensionActionEntry: Equatable, Sendable {
    enum Source: Equatable, Sendable {
        case builtIn
        case user
        case plugin(id: String)

        var wireValue: String {
            switch self {
            case .builtIn: "builtin"
            case .user: "user"
            case .plugin(let id): "plugin:\(id)"
            }
        }
    }

    let name: String
    let title: String
    let description: String?
    let category: String?
    let keywords: [String]
    let repeats: Bool
    let palette: Bool
    let source: Source
    let ownerConnectionID: ObjectIdentifier?
    let generation: UInt64?

    var isBuiltIn: Bool {
        source == .builtIn
    }

    var wireInfo: OMGControlActionInfo {
        OMGControlActionInfo(
            name: name,
            title: title,
            description: description,
            category: category,
            keywords: keywords,
            repeats: repeats,
            palette: palette,
            source: source.wireValue,
            builtIn: isBuiltIn
        )
    }
}

// MARK: - Action Registry

/// Host-side registry of built-in OMG actions and Lua-registered extension actions.
///
/// Supports atomic generation staging so `config.reload` can stage actions for
/// `generation + 1` and swap them in atomically when `client.ready {generation}` arrives.
@MainActor
final class ExtensionActionRegistry {
    static let shared = ExtensionActionRegistry(commandStore: .shared)

    static let maximumActionsPerOwner = 512
    static let maximumActionNameLength = 128

    /// Built-in action catalog aligned with `docs/omg-extensibility-design.md` Section 8.2.
    static let builtInActions: [ExtensionActionEntry] = [
        // Tab actions
        .builtIn("tab.new", title: "New Tab", category: "Tab", description: "Create a new terminal tab"),
        .builtIn("tab.close", title: "Close Tab", category: "Tab", description: "Close the target or active tab"),
        .builtIn("tab.next", title: "Next Tab", category: "Tab", description: "Switch to the next tab"),
        .builtIn("tab.previous", title: "Previous Tab", category: "Tab", description: "Switch to the previous tab"),
        .builtIn("tab.goto", title: "Go to Tab", category: "Tab", description: "Switch to a tab by 1-based index or ID"),

        // Pane actions
        .builtIn("pane.split", title: "Split Pane", category: "Pane", description: "Split the target or active pane"),
        .builtIn("pane.close", title: "Close Pane", category: "Pane", description: "Close the target or active pane"),
        .builtIn("pane.zoom", title: "Toggle Pane Zoom", category: "Pane", description: "Toggle zoom on the target or active pane"),
        .builtIn("pane.focus", title: "Focus Pane", category: "Pane", description: "Focus a pane by ID or direction"),
        .builtIn("pane.resize", title: "Resize Pane", category: "Pane", description: "Resize a split pane", repeats: true),
        .builtIn("pane.swap", title: "Swap Panes", category: "Pane", description: "Swap two panes in the current tab"),
        .builtIn("pane.send_key", title: "Send Key to Pane", category: "Pane", description: "Send a keystroke or text to a pane"),

        // Workspace actions
        .builtIn("workspace.switch", title: "Switch Workspace", category: "Workspace", description: "Switch to another workspace"),
        .builtIn("workspace.new", title: "New Workspace", category: "Workspace", description: "Create a new workspace"),

        // Mode actions
        .builtIn("mode.enter", title: "Enter Key Mode", category: "Keymap", description: "Push a key mode onto the active mode stack", palette: false),
        .builtIn("mode.exit", title: "Exit Key Mode", category: "Keymap", description: "Pop the current key mode from the mode stack", palette: false),
        .builtIn("mode.exit_all", title: "Exit All Key Modes", category: "Keymap", description: "Clear all active key modes", palette: false),

        // Layer actions
        .builtIn("layer.close", title: "Close Floating Layer", category: "Layer", description: "Close the focused or topmost floating layer"),
        .builtIn("layer.focus_next", title: "Cycle Layer Focus", category: "Layer", description: "Cycle focus between floating layers and the base terminal"),

        // Host UI & Config actions
        .builtIn("palette.open", title: "Open Command Palette", category: "UI", description: "Open the command palette"),
        .builtIn("quick_input.toggle", title: "Toggle Quick Input", category: "UI", description: "Toggle the Quick Input composer"),
        .builtIn("inspector.toggle", title: "Toggle Inspector", category: "UI", description: "Toggle the right Inspector panel"),
        .builtIn("sidebar.toggle", title: "Toggle Sidebar", category: "UI", description: "Toggle the left Vertical Tabs sidebar"),
        .builtIn("config.reload", title: "Reload Lua Config", category: "Config", description: "Atomically reload init.lua configuration", palette: true),
    ]

    private let builtInByName: [String: ExtensionActionEntry]
    private var activeActions: [String: ExtensionActionEntry] = [:]
    /// Actions staged by a newly-launched generation before `client.ready` commits them.
    private var stagedByOwner: [ObjectIdentifier: [String: ExtensionActionEntry]] = [:]
    private weak var commandStore: ExtensionCommandStore?

    init(commandStore: ExtensionCommandStore? = nil) {
        self.commandStore = commandStore
        var map: [String: ExtensionActionEntry] = [:]
        for entry in Self.builtInActions {
            map[entry.name] = entry
        }
        self.builtInByName = map
        publishToCommandStore()
    }

    var activeExtensionActionCount: Int { activeActions.count }

    /// Registers a Lua action for `ownerConnectionID`.
    /// When `staged` is `true`, the action is buffered until `commitGeneration` is called.
    @discardableResult
    func register(
        params: OMGControlActionRegisterParams,
        principal: OMGControlPrincipal,
        ownerConnectionID: ObjectIdentifier,
        staged: Bool = false
    ) throws -> ExtensionActionEntry {
        let canonicalName = try Self.validateAndNormalizeName(params.name, principal: principal)
        guard builtInByName[canonicalName] == nil else {
            throw OMGControlError.invalidParams("Cannot override built-in action `\(canonicalName)`")
        }
        let trimmedTitle = params.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else {
            throw OMGControlError.invalidParams("Action `title` must not be empty")
        }

        let source: ExtensionActionEntry.Source = switch principal {
        case .user: .user
        case .plugin(let id): .plugin(id: id)
        }

        let entry = ExtensionActionEntry(
            name: canonicalName,
            title: trimmedTitle,
            description: params.description,
            category: params.category,
            keywords: params.keywords ?? [],
            repeats: params.repeats ?? false,
            palette: params.palette ?? true,
            source: source,
            ownerConnectionID: ownerConnectionID,
            generation: params.generation
        )

        if staged {
            var bucket = stagedByOwner[ownerConnectionID] ?? [:]
            if bucket[canonicalName] == nil, bucket.count >= Self.maximumActionsPerOwner {
                throw OMGControlError.rateLimitExceeded("Exceeded maximum \(Self.maximumActionsPerOwner) actions per connection")
            }
            bucket[canonicalName] = entry
            stagedByOwner[ownerConnectionID] = bucket
            return entry
        }

        if let existing = activeActions[canonicalName], existing.ownerConnectionID != ownerConnectionID {
            // Allow same principal to replace only if owned by same connection, otherwise conflict.
            throw OMGControlError.failed("Action `\(canonicalName)` is already registered by another connection")
        }
        let ownedCount = activeActions.values.filter { $0.ownerConnectionID == ownerConnectionID }.count
        if activeActions[canonicalName] == nil, ownedCount >= Self.maximumActionsPerOwner {
            throw OMGControlError.rateLimitExceeded("Exceeded maximum \(Self.maximumActionsPerOwner) actions per connection")
        }

        activeActions[canonicalName] = entry
        publishToCommandStore()
        return entry
    }

    /// Unregisters a previously registered Lua action owned by `ownerConnectionID`.
    @discardableResult
    func unregister(
        name: String,
        principal: OMGControlPrincipal,
        ownerConnectionID: ObjectIdentifier
    ) throws -> Bool {
        let canonicalName = Self.canonicalLookupName(name, principal: principal)
        guard builtInByName[canonicalName] == nil else {
            throw OMGControlError.invalidParams("Cannot unregister built-in action `\(canonicalName)`")
        }
        if var staged = stagedByOwner[ownerConnectionID], staged.removeValue(forKey: canonicalName) != nil {
            stagedByOwner[ownerConnectionID] = staged.isEmpty ? nil : staged
            return true
        }
        guard let existing = activeActions[canonicalName] else {
            return false
        }
        guard existing.ownerConnectionID == ownerConnectionID else {
            throw OMGControlError.capabilityDenied("Action `\(canonicalName)` is owned by another connection")
        }
        activeActions.removeValue(forKey: canonicalName)
        publishToCommandStore()
        return true
    }

    /// Atomically commits all staged actions for `newOwnerConnectionID` and removes
    /// active actions owned by `previousOwnerConnectionID`.
    func commitGeneration(
        newOwnerConnectionID: ObjectIdentifier,
        previousOwnerConnectionID: ObjectIdentifier?
    ) {
        let staged = stagedByOwner.removeValue(forKey: newOwnerConnectionID) ?? [:]
        if let previousOwnerConnectionID {
            activeActions = activeActions.filter { $0.value.ownerConnectionID != previousOwnerConnectionID }
            stagedByOwner.removeValue(forKey: previousOwnerConnectionID)
        }
        // Also replace any prior active actions owned by newOwnerConnectionID itself.
        activeActions = activeActions.filter { $0.value.ownerConnectionID != newOwnerConnectionID }
        for (name, entry) in staged {
            activeActions[name] = entry
        }
        publishToCommandStore()
    }

    /// Discards staged actions for a failed generation without touching active actions.
    func discardStagedActions(for ownerConnectionID: ObjectIdentifier) {
        stagedByOwner.removeValue(forKey: ownerConnectionID)
    }

    /// Revokes both active and staged actions owned by `ownerConnectionID` (e.g. on disconnect/crash).
    func revokeActions(for ownerConnectionID: ObjectIdentifier) {
        stagedByOwner.removeValue(forKey: ownerConnectionID)
        let beforeCount = activeActions.count
        activeActions = activeActions.filter { $0.value.ownerConnectionID != ownerConnectionID }
        if activeActions.count != beforeCount {
            publishToCommandStore()
        }
    }

    /// Looks up an active action by name (built-in or Lua-registered).
    func action(named name: String) -> ExtensionActionEntry? {
        if let builtIn = builtInByName[name] {
            return builtIn
        }
        return activeActions[name]
    }

    /// Lists actions matching optional filters, sorted deterministically by name.
    func list(
        category: String? = nil,
        paletteOnly: Bool = false,
        includeBuiltIn: Bool = true
    ) -> [ExtensionActionEntry] {
        var result: [ExtensionActionEntry] = []
        if includeBuiltIn {
            result.append(contentsOf: Self.builtInActions)
        }
        result.append(contentsOf: activeActions.values)
        if let category, !category.isEmpty {
            result = result.filter { $0.category?.caseInsensitiveCompare(category) == .orderedSame }
        }
        if paletteOnly {
            result = result.filter(\.palette)
        }
        return result.sorted { $0.name < $1.name }
    }

    /// Resets all non-built-in state (useful in tests).
    func resetExtensions() {
        activeActions.removeAll()
        stagedByOwner.removeAll()
        publishToCommandStore()
    }

    // MARK: - Name Validation (Section 8.1)

    static func validateAndNormalizeName(_ rawName: String, principal: OMGControlPrincipal) throws -> String {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= maximumActionNameLength else {
            throw OMGControlError.invalidParams("Action name must be 1...\(maximumActionNameLength) characters")
        }
        switch principal {
        case .user:
            // Section 8.1: user actions allow lowercase ASCII letters, digits, and underscores.
            guard isValidIdentifierSegment(name) else {
                throw OMGControlError.invalidParams(
                    "User action name `\(name)` must contain only lowercase letters, digits, and underscores"
                )
            }
            return name

        case .plugin(let pluginID):
            let prefix = "\(pluginID)."
            let suffix: String
            if name.hasPrefix(prefix) {
                suffix = String(name.dropFirst(prefix.count))
            } else {
                suffix = name
            }
            guard !suffix.isEmpty, isValidIdentifierSegment(suffix) else {
                throw OMGControlError.invalidParams(
                    "Plugin action name `\(name)` must have a valid lowercase alphanumeric/underscore suffix"
                )
            }
            let full = "\(prefix)\(suffix)"
            guard full.count <= maximumActionNameLength else {
                throw OMGControlError.invalidParams("Prefixed plugin action name exceeds \(maximumActionNameLength) characters")
            }
            return full
        }
    }

    private static func canonicalLookupName(_ rawName: String, principal: OMGControlPrincipal) -> String {
        switch principal {
        case .user:
            return rawName
        case .plugin(let pluginID):
            let prefix = "\(pluginID)."
            return rawName.hasPrefix(prefix) ? rawName : "\(prefix)\(rawName)"
        }
    }

    private static func isValidIdentifierSegment(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "a" && scalar <= "z") ||
                (scalar >= "0" && scalar <= "9") ||
                scalar == "_"
        }
    }

    private func publishToCommandStore() {
        guard let commandStore else { return }
        let entries = activeActions.values
            .filter(\.palette)
            .sorted { lhs, rhs in
                let cmp = lhs.title.localizedCaseInsensitiveCompare(rhs.title)
                if cmp != .orderedSame { return cmp == .orderedAscending }
                return lhs.name < rhs.name
            }
            .map { entry in
                ExtensionCommandEntry(
                    id: entry.name,
                    title: entry.title,
                    subtitle: entry.category,
                    description: entry.description,
                    category: entry.category,
                    keywords: entry.keywords,
                    leadingIcon: "bolt.horizontal.circle",
                    badge: entry.source == .user ? "Lua" : "Plugin"
                )
            }
        commandStore.updateExtensionCommands(entries)
    }
}

private extension ExtensionActionEntry {
    static func builtIn(
        _ name: String,
        title: String,
        category: String,
        description: String,
        repeats: Bool = false,
        palette: Bool = false
    ) -> ExtensionActionEntry {
        ExtensionActionEntry(
            name: name,
            title: title,
            description: description,
            category: category,
            keywords: [],
            repeats: repeats,
            palette: palette,
            source: .builtIn,
            ownerConnectionID: nil,
            generation: nil
        )
    }
}
