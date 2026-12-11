import Combine
import Foundation

/// Control Plane v2 protocol contract for OMG plugins and extensions.
enum PluginControlProtocolContract {
    static let protocolVersion: UInt16 = 2
}

/// Capabilities granted to plugins over Control Plane v2.
enum PluginCapability: String, Codable, CaseIterable, Sendable {
    case events
    case actions
    case uiPrompt = "ui.prompt"
    case slots
    case layer
    case topologyWrite = "topology.write"
    case paneRead = "pane.read"
    case paneWrite = "pane.write"
    case processExec = "process.exec"

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let rawValue = try container.decode(String.self)
        if let capability = PluginCapability(rawValue: rawValue)
            ?? PluginCapability.fromLegacyName(rawValue) {
            self = capability
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unknown PluginCapability value: \(rawValue)"
            )
        }
    }

    /// Maps retired v1 wire capability names to Control Plane v2 capabilities
    /// so previously persisted manifests continue to decode.
    static func fromLegacyName(_ name: String) -> PluginCapability? {
        switch name {
        case "terminalEvents":
            return .events
        case "sessionStatus", "tabIcon", "tabMetadata", "inspectorPane", "sidebarModel":
            return .slots
        case "commands":
            return .actions
        case "quickInput":
            return .uiPrompt
        case "terminalControl":
            return .paneWrite
        default:
            return nil
        }
    }
}

struct PluginSettingDescriptor: Codable, Equatable, Sendable {
    enum ValueType: String, Codable, Sendable {
        case boolean
        case string
        case enumeration
        case number
        case path
        case secret
    }

    let id: String
    let type: ValueType
    let defaultValue: String?
    let allowedValues: [String]?
    let minimum: Double?
    let maximum: Double?
}

struct PluginManifest: Codable, Equatable, Sendable {
    let id: String
    let version: String
    let executable: String
    let capabilities: [PluginCapability]
    let minimumHostVersion: String?
    let settings: [PluginSettingDescriptor]?

    init(
        id: String,
        version: String,
        executable: String,
        capabilities: [PluginCapability],
        minimumHostVersion: String? = nil,
        settings: [PluginSettingDescriptor]? = nil
    ) {
        self.id = id
        self.version = version
        self.executable = executable
        self.capabilities = capabilities
        self.minimumHostVersion = minimumHostVersion
        self.settings = settings
    }
}

enum PluginInstallationError: Error, Equatable {
    case unsupportedSource
    case downloadFailed
    case archiveFailed
    case manifestNotFound
    case invalidManifest
    case invalidExecutable
}

/// Maintains the on-disk package/data boundary for future external plugins.
/// Installation is available before process loading: an installed plugin is
/// still disabled until a supervised runtime is connected.
@MainActor
final class PluginInstallationManager: ObservableObject {
    static let shared = PluginInstallationManager()

    @Published private(set) var installed: [PluginManifest] = []
    @Published private(set) var disabledIDs: Set<String> = []

    static let officialPlugins: [PluginManifest] = [
        SSHPlugin.manifest,
    ]

    let pluginsDirectory: URL
    let dataDirectory: URL

    init(applicationSupport: URL? = nil) {
        let support = applicationSupport ?? OMGApplicationEnvironment.applicationSupportURL()
        self.pluginsDirectory = support.appendingPathComponent("Plugins", isDirectory: true)
        self.dataDirectory = support.appendingPathComponent("PluginData", isDirectory: true)
        reload()
    }

    func reload() {
        installed = (try? FileManager.default.contentsOfDirectory(
            at: pluginsDirectory,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ))?.compactMap { Self.readManifest(at: $0) } ?? []
        disabledIDs = Set(
            (try? JSONDecoder().decode(
                [String].self,
                from: Data(contentsOf: pluginsDirectory.appendingPathComponent("disabled.json"))
            )) ?? []
        )
        for manifest in installed {
            UserDefaults.standard.set(
                !disabledIDs.contains(manifest.id),
                forKey: "OMG.Plugin.Enabled.\(manifest.id)"
            )
        }
    }

    func installOfficial(_ pluginID: String) throws {
        guard let manifest = Self.officialPlugins.first(where: { $0.id == pluginID }) else {
            throw PluginInstallationError.manifestNotFound
        }
        let destination = pluginsDirectory.appendingPathComponent(manifest.id, isDirectory: true)
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
        try JSONEncoder().encode(manifest).write(
            to: destination.appendingPathComponent("manifest.json"),
            options: .atomic
        )
        try FileManager.default.createDirectory(
            at: dataDirectory.appendingPathComponent(manifest.id),
            withIntermediateDirectories: true
        )
        try enable(manifest.id)
        reload()
    }

    func isInstalled(_ pluginID: String) -> Bool {
        installed.contains { $0.id == pluginID }
    }

    func isEnabled(_ pluginID: String) -> Bool {
        isInstalled(pluginID) && !disabledIDs.contains(pluginID)
    }

    func disable(_ pluginID: String) throws {
        disabledIDs.insert(pluginID)
        UserDefaults.standard.set(false, forKey: "OMG.Plugin.Enabled.\(pluginID)")
        try persistDisabled()
    }

    func enable(_ pluginID: String) throws {
        disabledIDs.remove(pluginID)
        UserDefaults.standard.set(true, forKey: "OMG.Plugin.Enabled.\(pluginID)")
        try persistDisabled()
    }

    func uninstall(_ pluginID: String, removeData: Bool = false) throws {
        try FileManager.default.removeItem(at: pluginsDirectory.appendingPathComponent(pluginID))
        if removeData {
            try FileManager.default.removeItem(at: dataDirectory.appendingPathComponent(pluginID))
        }
        disabledIDs.remove(pluginID)
        try persistDisabled()
        reload()
    }

    func dataURL(for pluginID: String) -> URL {
        dataDirectory.appendingPathComponent(pluginID, isDirectory: true)
    }

    private func persistDisabled() throws {
        try FileManager.default.createDirectory(at: pluginsDirectory, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(disabledIDs.sorted())
        try data.write(to: pluginsDirectory.appendingPathComponent("disabled.json"), options: .atomic)
    }

    private static func readManifest(at directory: URL) -> PluginManifest? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("manifest.json")) else { return nil }
        return try? JSONDecoder().decode(PluginManifest.self, from: data)
    }
}
