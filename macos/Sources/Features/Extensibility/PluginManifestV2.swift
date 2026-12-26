import Foundation

// MARK: - PluginCapability Bridging

extension PluginCapability {
    /// Maps this third-party plugin capability to its Control Plane v2 capability.
    var controlCapability: OMGControlCapability {
        switch self {
        case .events: .events
        case .actions: .actions
        case .uiPrompt: .uiPrompt
        case .slots: .slots
        case .layer: .layer
        case .topologyWrite: .topologyWrite
        case .paneRead: .paneRead
        case .paneWrite: .paneWrite
        case .processExec: .processExec
        }
    }

    /// Capabilities that are default-denied until explicitly granted by the user.
    var isDefaultDenied: Bool {
        switch self {
        case .paneRead, .paneWrite, .processExec:
            return true
        case .events, .actions, .uiPrompt, .slots, .layer, .topologyWrite:
            return false
        }
    }

    /// `process.exec` is equivalent to full trust and must be confirmed separately.
    var requiresFullTrustConfirmation: Bool {
        self == .processExec
    }

    /// `pane.write` requires explicit per-invocation user confirmation.
    var requiresPerInvocationConfirmation: Bool {
        self == .paneWrite
    }

    /// Human-readable risk tier matching `docs/omg-extensibility-design.md` Section 13.2.
    var riskLabel: String {
        switch self {
        case .events, .actions, .uiPrompt, .slots:
            return "low"
        case .layer, .topologyWrite:
            return "medium"
        case .paneRead, .paneWrite:
            return "high"
        case .processExec:
            return "full_trust"
        }
    }
}

// MARK: - SemVer

/// Semantic version parser and comparator for `minimum_host_version` checks.
struct PluginSemVer: Equatable, Comparable, Sendable, CustomStringConvertible {
    let major: Int
    let minor: Int
    let patch: Int
    let prerelease: String?

    init?(string: String) {
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withoutPrefix = trimmed.hasPrefix("v") || trimmed.hasPrefix("V")
            ? String(trimmed.dropFirst())
            : trimmed
        let withoutBuild = withoutPrefix.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? withoutPrefix
        let parts = withoutBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let core = String(parts[0])
        let prerelease = parts.count > 1 ? String(parts[1]) : nil
        if let prerelease, prerelease.isEmpty { return nil }

        let numbers = core.split(separator: ".", omittingEmptySubsequences: false)
        guard numbers.count == 2 || numbers.count == 3 else { return nil }
        guard let major = Int(numbers[0]), major >= 0,
              let minor = Int(numbers[1]), minor >= 0 else {
            return nil
        }
        let patch: Int
        if numbers.count == 3 {
            guard let parsedPatch = Int(numbers[2]), parsedPatch >= 0 else { return nil }
            patch = parsedPatch
        } else {
            patch = 0
        }

        self.major = major
        self.minor = minor
        self.patch = patch
        self.prerelease = prerelease
    }

    var description: String {
        if let prerelease {
            return "\(major).\(minor).\(patch)-\(prerelease)"
        }
        return "\(major).\(minor).\(patch)"
    }

    static func < (lhs: PluginSemVer, rhs: PluginSemVer) -> Bool {
        if lhs.major != rhs.major { return lhs.major < rhs.major }
        if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
        if lhs.patch != rhs.patch { return lhs.patch < rhs.patch }
        switch (lhs.prerelease, rhs.prerelease) {
        case (nil, nil):
            return false
        case (.some, nil):
            return true
        case (nil, .some):
            return false
        case (.some(let lPre), .some(let rPre)):
            return lPre < rPre
        }
    }

    static func isHostVersion(_ current: String, compatibleWithMinimum minimum: String) -> Bool {
        guard let currentVer = PluginSemVer(string: current),
              let minimumVer = PluginSemVer(string: minimum) else {
            return false
        }
        return currentVer >= minimumVer
    }
}

// MARK: - Manifest v2 Model

/// A suggested keybinding declared in a third-party plugin manifest.
/// Third-party plugins cannot directly bind keys; these are exposed for user opt-in only.
struct PluginSuggestedBinding: Codable, Equatable, Hashable, Sendable {
    let key: String
    let action: String
}

/// Third-party plugin manifest v2 (`docs/omg-extensibility-design.md` Section 13.3).
struct PluginManifestV2: Codable, Equatable, Sendable {
    static let expectedProtocolVersion = 2

    let id: String
    let version: String
    let entry: String
    let protocolVersion: Int
    let capabilities: [PluginCapability]
    let minimumHostVersion: String?
    let suggestedBindings: [PluginSuggestedBinding]

    enum CodingKeys: String, CodingKey {
        case id
        case version
        case entry
        case protocolVersion = "protocol"
        case capabilities
        case minimumHostVersion = "minimum_host_version"
        case suggestedBindings = "suggested_bindings"
    }

    init(
        id: String,
        version: String,
        entry: String,
        protocolVersion: Int = PluginManifestV2.expectedProtocolVersion,
        capabilities: [PluginCapability] = [],
        minimumHostVersion: String? = nil,
        suggestedBindings: [PluginSuggestedBinding] = []
    ) {
        self.id = id
        self.version = version
        self.entry = entry
        self.protocolVersion = protocolVersion
        self.capabilities = capabilities
        self.minimumHostVersion = minimumHostVersion
        self.suggestedBindings = suggestedBindings
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.version = try container.decode(String.self, forKey: .version)
        self.entry = try container.decode(String.self, forKey: .entry)
        self.protocolVersion = try container.decode(Int.self, forKey: .protocolVersion)
        self.capabilities = try container.decodeIfPresent([PluginCapability].self, forKey: .capabilities) ?? []
        self.minimumHostVersion = try container.decodeIfPresent(String.self, forKey: .minimumHostVersion)
        self.suggestedBindings = try container.decodeIfPresent([PluginSuggestedBinding].self, forKey: .suggestedBindings) ?? []
    }
}

// MARK: - Validation Errors

enum PluginManifestV2Error: Error, Equatable, LocalizedError, Sendable {
    case invalidJSON(String)
    case invalidPluginID(String)
    case invalidVersion(String)
    case unsupportedProtocol(Int)
    case invalidEntryPath(String)
    case entryFileNotFound(String)
    case invalidMinimumHostVersion(String)
    case incompatibleHostVersion(required: String, current: String)

    var errorDescription: String? {
        switch self {
        case .invalidJSON(let detail):
            return "Invalid manifest.json: \(detail)"
        case .invalidPluginID(let id):
            return "Invalid plugin id `\(id)`"
        case .invalidVersion(let version):
            return "Invalid plugin version `\(version)`"
        case .unsupportedProtocol(let proto):
            return "Unsupported plugin protocol version \(proto) (expected \(PluginManifestV2.expectedProtocolVersion))"
        case .invalidEntryPath(let entry):
            return "Invalid plugin entry path `\(entry)` (must be a relative path inside the plugin directory)"
        case .entryFileNotFound(let entry):
            return "Plugin entry file `\(entry)` does not exist"
        case .invalidMinimumHostVersion(let version):
            return "Invalid minimum_host_version `\(version)`"
        case .incompatibleHostVersion(let required, let current):
            return "Plugin requires host version >= \(required), current host is \(current)"
        }
    }
}

// MARK: - Discovery Models & Loader

/// A validated third-party plugin discovered on disk.
struct DiscoveredPluginV2: Equatable, Sendable, Identifiable {
    var id: String { manifest.id }
    let manifest: PluginManifestV2
    let pluginDirectoryURL: URL
    let manifestURL: URL
    let entryURL: URL
    let dataDirectoryURL: URL
}

struct PluginDiscoveryFailure: Equatable, Sendable {
    let directoryName: String
    let error: PluginManifestV2Error
}

struct PluginDiscoveryReport: Equatable, Sendable {
    let plugins: [DiscoveredPluginV2]
    let failures: [PluginDiscoveryFailure]
}

/// Discovers and validates third-party plugin manifest v2 packages under
/// `<AppSupport>/<channel>/Plugins/<id>/manifest.json` with isolated data at
/// `<AppSupport>/<channel>/PluginData/<id>/`.
enum PluginManifestV2Loader {
    /// Returns `<AppSupport>/<channel>/Plugins/`.
    static func pluginsDirectoryURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        LuaRuntimePaths.pluginsDirectoryURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
    }

    /// Returns `<AppSupport>/<channel>/PluginData/`.
    static func pluginDataRootURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        LuaRuntimePaths.applicationSupportURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
        .appendingPathComponent("PluginData", isDirectory: true)
    }

    /// Returns `<AppSupport>/<channel>/PluginData/<id>/`.
    static func dataDirectoryURL(
        for pluginID: String,
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        pluginDataRootURL(channel: channel, applicationSupportBase: applicationSupportBase)
            .appendingPathComponent(pluginID, isDirectory: true)
    }

    /// Returns `true` if `id` is a safe reverse-DNS / slug plugin identifier.
    static func isValidPluginID(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= 128 else { return false }
        guard !id.hasPrefix("."), !id.hasSuffix("."), !id.contains("..") else { return false }
        for scalar in id.unicodeScalars {
            let valid = (scalar >= "a" && scalar <= "z")
                || (scalar >= "A" && scalar <= "Z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "."
                || scalar == "-"
                || scalar == "_"
            if !valid { return false }
        }
        return true
    }

    /// Resolves and validates `entry` inside `pluginDirectoryURL`, rejecting path traversal,
    /// absolute paths, and symlinks that escape the plugin directory.
    static func validateAndResolveEntry(
        _ entry: String,
        in pluginDirectoryURL: URL,
        fileManager: FileManager = .default
    ) throws -> URL {
        guard !entry.isEmpty,
              !entry.contains("\0"),
              !entry.hasPrefix("/"),
              !entry.hasPrefix("~"),
              !entry.contains("\\") else {
            throw PluginManifestV2Error.invalidEntryPath(entry)
        }

        let components = entry.split(separator: "/", omittingEmptySubsequences: false)
        for component in components {
            if component.isEmpty || component == "." || component == ".." {
                throw PluginManifestV2Error.invalidEntryPath(entry)
            }
        }

        let canonicalRoot = pluginDirectoryURL.resolvingSymlinksInPath().standardizedFileURL
        let candidate = canonicalRoot.appendingPathComponent(entry, isDirectory: false)
        let canonicalCandidate = candidate.resolvingSymlinksInPath().standardizedFileURL

        let rootPrefix = canonicalRoot.path.hasSuffix("/") ? canonicalRoot.path : canonicalRoot.path + "/"
        guard canonicalCandidate.path.hasPrefix(rootPrefix) else {
            throw PluginManifestV2Error.invalidEntryPath(entry)
        }

        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: canonicalCandidate.path, isDirectory: &isDir), !isDir.boolValue else {
            throw PluginManifestV2Error.entryFileNotFound(entry)
        }
        return canonicalCandidate
    }

    /// Validates a decoded `PluginManifestV2` against the plugin directory and host version.
    static func validate(
        _ manifest: PluginManifestV2,
        in pluginDirectoryURL: URL,
        dataDirectoryURL: URL,
        hostVersion: String,
        fileManager: FileManager = .default
    ) throws -> DiscoveredPluginV2 {
        guard isValidPluginID(manifest.id) else {
            throw PluginManifestV2Error.invalidPluginID(manifest.id)
        }
        guard PluginSemVer(string: manifest.version) != nil else {
            throw PluginManifestV2Error.invalidVersion(manifest.version)
        }
        guard manifest.protocolVersion == PluginManifestV2.expectedProtocolVersion else {
            throw PluginManifestV2Error.unsupportedProtocol(manifest.protocolVersion)
        }
        if let minimum = manifest.minimumHostVersion {
            guard PluginSemVer(string: minimum) != nil else {
                throw PluginManifestV2Error.invalidMinimumHostVersion(minimum)
            }
            guard PluginSemVer.isHostVersion(hostVersion, compatibleWithMinimum: minimum) else {
                throw PluginManifestV2Error.incompatibleHostVersion(required: minimum, current: hostVersion)
            }
        }

        let entryURL = try validateAndResolveEntry(
            manifest.entry,
            in: pluginDirectoryURL,
            fileManager: fileManager
        )
        let manifestURL = pluginDirectoryURL.appendingPathComponent("manifest.json", isDirectory: false)
        return DiscoveredPluginV2(
            manifest: manifest,
            pluginDirectoryURL: pluginDirectoryURL,
            manifestURL: manifestURL,
            entryURL: entryURL,
            dataDirectoryURL: dataDirectoryURL
        )
    }

    /// Loads and validates a single plugin directory containing `manifest.json`.
    /// Returns `nil` for legacy v1 non-Lua manifests (e.g. `builtin.ssh`) that declare
    /// `executable` without `protocol` or `entry`.
    static func loadPlugin(
        at pluginDirectoryURL: URL,
        dataRootURL: URL,
        hostVersion: String,
        fileManager: FileManager = .default
    ) throws -> DiscoveredPluginV2? {
        let manifestURL = pluginDirectoryURL.appendingPathComponent("manifest.json", isDirectory: false)
        guard fileManager.fileExists(atPath: manifestURL.path) else { return nil }

        let data: Data
        do {
            data = try Data(contentsOf: manifestURL)
        } catch {
            throw PluginManifestV2Error.invalidJSON(error.localizedDescription)
        }

        // Skip legacy v1 manifests (such as builtin.ssh) that have `executable` and neither `protocol` nor `entry`.
        if let rawObject = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let hasProtocol = rawObject["protocol"] != nil
            let hasEntry = rawObject["entry"] != nil
            let hasExecutable = rawObject["executable"] != nil
            if !hasProtocol && !hasEntry && hasExecutable {
                return nil
            }
        }

        let manifest: PluginManifestV2
        do {
            manifest = try JSONDecoder().decode(PluginManifestV2.self, from: data)
        } catch {
            throw PluginManifestV2Error.invalidJSON(error.localizedDescription)
        }

        let dataDir = dataRootURL.appendingPathComponent(manifest.id, isDirectory: true)
        return try validate(
            manifest,
            in: pluginDirectoryURL,
            dataDirectoryURL: dataDir,
            hostVersion: hostVersion,
            fileManager: fileManager
        )
    }

    /// Discovers all valid manifest v2 plugins in `pluginsDirectoryURL`.
    static func discover(
        pluginsDirectoryURL: URL,
        dataRootURL: URL,
        hostVersion: String = currentHostAppVersion(),
        fileManager: FileManager = .default
    ) -> PluginDiscoveryReport {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: pluginsDirectoryURL,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else {
            return PluginDiscoveryReport(plugins: [], failures: [])
        }

        var discovered: [DiscoveredPluginV2] = []
        var failures: [PluginDiscoveryFailure] = []
        var seenIDs: Set<String> = []

        for url in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            guard isDir else { continue }
            do {
                if let plugin = try loadPlugin(
                    at: url,
                    dataRootURL: dataRootURL,
                    hostVersion: hostVersion,
                    fileManager: fileManager
                ) {
                    guard seenIDs.insert(plugin.manifest.id).inserted else { continue }
                    discovered.append(plugin)
                }
            } catch let error as PluginManifestV2Error {
                failures.append(PluginDiscoveryFailure(directoryName: url.lastPathComponent, error: error))
            } catch {
                failures.append(PluginDiscoveryFailure(
                    directoryName: url.lastPathComponent,
                    error: .invalidJSON(error.localizedDescription)
                ))
            }
        }

        discovered.sort { $0.manifest.id < $1.manifest.id }
        return PluginDiscoveryReport(plugins: discovered, failures: failures)
    }

    /// Current OMG host app semantic version string (e.g. `"0.30.0"`).
    static func currentHostAppVersion(bundle: Bundle = .main) -> String {
        if let short = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
           PluginSemVer(string: short) != nil {
            return short
        }
        return "0.30.0"
    }
}
