import Combine
import Foundation

/// A single extension command published to `TerminalCommandPaletteView`.
/// Uses the action's unique name as its stable `id` (Section 9.4).
struct ExtensionCommandEntry: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let title: String
    let subtitle: String?
    let description: String?
    let category: String?
    let keywords: [String]
    let leadingIcon: String?
    let badge: String?
}

/// Observable store of extension commands for `TerminalCommandPaletteView`.
/// Always publishes "Reload Lua Config" (`config.reload`) alongside active Lua actions
/// with stable action-name IDs so selection and ordering remain stable across renders.
@MainActor
final class ExtensionCommandStore: ObservableObject {
    static let shared = ExtensionCommandStore()

    static let reloadLuaConfigID = "config.reload"

    static let reloadLuaConfigEntry = ExtensionCommandEntry(
        id: reloadLuaConfigID,
        title: "Reload Lua Config",
        subtitle: "Config",
        description: "Atomically reload init.lua configuration",
        category: "Config",
        keywords: ["lua", "config", "reload", "init.lua"],
        leadingIcon: "arrow.clockwise",
        badge: "Lua"
    )

    @Published private(set) var extensionCommands: [ExtensionCommandEntry] = []

    /// All palette entries including the built-in "Reload Lua Config" action.
    var allEntries: [ExtensionCommandEntry] {
        [Self.reloadLuaConfigEntry] + extensionCommands
    }

    func updateExtensionCommands(_ commands: [ExtensionCommandEntry]) {
        guard extensionCommands != commands else { return }
        extensionCommands = commands
    }

    /// Converts all entries into `CommandOption` instances with stable action-name IDs.
    func paletteOptions(invoke: @escaping (String) -> Void) -> [CommandOption] {
        allEntries.map { entry in
            CommandOption(
                id: entry.id,
                title: entry.title,
                subtitle: entry.subtitle,
                description: entry.description,
                leadingIcon: entry.leadingIcon,
                badge: entry.badge
            ) {
                invoke(entry.id)
            }
        }
    }
}
