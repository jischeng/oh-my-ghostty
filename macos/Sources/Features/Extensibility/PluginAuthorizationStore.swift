import AppKit
import Combine
import Foundation

// MARK: - Authorization Models & Errors

/// Persisted authorization record for a single third-party plugin.
struct PluginAuthorizationRecord: Codable, Equatable, Sendable {
    var pluginID: String
    var enabled: Bool
    var grantedCapabilities: [PluginCapability]
    var processExecFullTrustConfirmed: Bool
    var adoptedBindings: [PluginSuggestedBinding]

    enum CodingKeys: String, CodingKey {
        case pluginID = "plugin_id"
        case enabled
        case grantedCapabilities = "granted_capabilities"
        case processExecFullTrustConfirmed = "process_exec_full_trust_confirmed"
        case adoptedBindings = "adopted_bindings"
    }

    init(
        pluginID: String,
        enabled: Bool = false,
        grantedCapabilities: [PluginCapability] = [],
        processExecFullTrustConfirmed: Bool = false,
        adoptedBindings: [PluginSuggestedBinding] = []
    ) {
        self.pluginID = pluginID
        self.enabled = enabled
        self.grantedCapabilities = grantedCapabilities
        self.processExecFullTrustConfirmed = processExecFullTrustConfirmed
        self.adoptedBindings = adoptedBindings
    }
}

/// Request passed to the per-invocation `pane.write` confirmation callback.
struct PluginPaneWriteConfirmationRequest: Equatable, Sendable {
    let pluginID: String
    let targetPaneID: String
    let payloadByteLength: Int
}

enum PluginAuthorizationError: Error, Equatable, LocalizedError, Sendable {
    case processExecNotAllowedInBulkGrant
    case processExecRequiresFullTrustConfirmation
    case capabilityNotDeclaredInManifest(PluginCapability)
    case bindingNotDeclaredInManifest(PluginSuggestedBinding)

    var errorDescription: String? {
        switch self {
        case .processExecNotAllowedInBulkGrant:
            return "`process.exec` cannot be granted via bulk grant; it requires separate explicit full-trust (等同完全信任) confirmation"
        case .processExecRequiresFullTrustConfirmation:
            return "`process.exec` requires explicit full-trust (等同完全信任) confirmation"
        case .capabilityNotDeclaredInManifest(let capability):
            return "Capability `\(capability.rawValue)` is not declared in the plugin manifest"
        case .bindingNotDeclaredInManifest(let binding):
            return "Suggested binding `\(binding.key) -> \(binding.action)` is not declared in the plugin manifest"
        }
    }
}

// MARK: - Authorization Store

/// Persists per-plugin enabled state, capability grants, and opt-in suggested bindings
/// (`docs/omg-extensibility-design.md` Sections 10.2 & 13.2).
///
/// Security invariants enforced here:
/// - `pane.read` is default-denied unless explicitly granted.
/// - `pane.write` requires explicit per-invocation user confirmation.
/// - `process.exec` MUST be confirmed separately with explicit full-trust ("等同完全信任")
///   confirmation and CANNOT be enabled via bulk grant.
/// - `suggested_bindings` are exposed for user opt-in only and are never auto-bound.
@MainActor
final class PluginAuthorizationStore: ObservableObject {
    typealias PaneWriteConfirmationHandler = @MainActor (_ request: PluginPaneWriteConfirmationRequest) async -> Bool

    static let shared = PluginAuthorizationStore()

    /// Localized warning wording required when requesting `process.exec` confirmation.
    static let fullTrustWarningEnglish =
        "Granting process.exec is equivalent to full trust: this plugin can run arbitrary host commands and invoke the omg CLI to bypass all capability restrictions."
    static let fullTrustWarningChinese =
        "授予 process.exec 等同完全信任：该插件可执行任意本机命令并调用 omg CLI 绕过全部能力限制。"

    @Published private(set) var records: [String: PluginAuthorizationRecord] = [:]

    /// Injectable per-invocation confirmation handler for `pane.write` (`pane.send` / `block.call send`).
    var paneWriteConfirmationHandler: PaneWriteConfirmationHandler

    let storageURL: URL
    private let fileManager: FileManager

    init(
        storageURL: URL? = nil,
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil,
        fileManager: FileManager = .default,
        paneWriteConfirmationHandler: PaneWriteConfirmationHandler? = nil
    ) {
        self.storageURL = storageURL ?? Self.defaultStorageURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
        self.fileManager = fileManager
        self.paneWriteConfirmationHandler = paneWriteConfirmationHandler ?? Self.defaultPaneWriteConfirmationHandler
        load()
    }

    static func defaultStorageURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        LuaRuntimePaths.applicationSupportURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
        .appendingPathComponent("extensions", isDirectory: true)
        .appendingPathComponent("plugin-authorizations.json", isDirectory: false)
    }

    // MARK: - Queries

    func record(for pluginID: String) -> PluginAuthorizationRecord {
        records[pluginID] ?? PluginAuthorizationRecord(pluginID: pluginID)
    }

    func isEnabled(_ pluginID: String) -> Bool {
        records[pluginID]?.enabled ?? false
    }

    /// Returns the effective granted capabilities for `manifest` (manifest ∩ user grant),
    /// enforcing that `pane.read` is never implicitly granted and `process.exec` requires
    /// explicit full-trust confirmation.
    func grantedCapabilities(for manifest: PluginManifestV2) -> Set<PluginCapability> {
        guard let record = records[manifest.id] else { return [] }
        let declared = Set(manifest.capabilities)
        var effective = Set(record.grantedCapabilities).intersection(declared)
        if !record.processExecFullTrustConfirmed {
            effective.remove(.processExec)
        }
        return effective
    }

    /// Returns the Control Plane v2 capability set allowed for `manifest`.
    /// Never includes `.keymap` (Section 10.2).
    func grantedControlCapabilities(for manifest: PluginManifestV2) -> Set<OMGControlCapability> {
        var result = Set(grantedCapabilities(for: manifest).map(\.controlCapability))
        result.remove(.keymap)
        return result
    }

    /// Returns whether `pane.read` has been explicitly granted for `pluginID`.
    /// Default is `false` (default-denied).
    func isPaneReadGranted(for manifest: PluginManifestV2) -> Bool {
        grantedCapabilities(for: manifest).contains(.paneRead)
    }

    /// Returns whether `process.exec` has been explicitly granted with full-trust confirmation.
    func isProcessExecGranted(for manifest: PluginManifestV2) -> Bool {
        grantedCapabilities(for: manifest).contains(.processExec)
    }

    /// Exposes the manifest's `suggested_bindings` for user opt-in.
    /// Plugins are never auto-bound; only bindings explicitly adopted by the user appear in `adoptedBindings(for:)`.
    func suggestedBindings(for manifest: PluginManifestV2) -> [PluginSuggestedBinding] {
        manifest.suggestedBindings
    }

    /// Returns the subset of `suggested_bindings` explicitly opted into by the user.
    func adoptedBindings(for pluginID: String) -> [PluginSuggestedBinding] {
        records[pluginID]?.adoptedBindings ?? []
    }

    // MARK: - Mutations

    func setEnabled(_ enabled: Bool, for pluginID: String) throws {
        var current = record(for: pluginID)
        current.enabled = enabled
        records[pluginID] = current
        try save()
    }

    /// Bulk-grants a set of non-full-trust capabilities declared in `manifest`.
    ///
    /// - Throws: `PluginAuthorizationError.processExecNotAllowedInBulkGrant` if `capabilities`
    ///   contains `.processExec`. `process.exec` MUST be confirmed separately via
    ///   `grantProcessExecWithFullTrustConfirmation(for:confirmedFullTrust:)`.
    func grantCapabilities(
        _ capabilities: Set<PluginCapability>,
        for manifest: PluginManifestV2
    ) throws {
        if capabilities.contains(.processExec) {
            throw PluginAuthorizationError.processExecNotAllowedInBulkGrant
        }
        let declared = Set(manifest.capabilities)
        for cap in capabilities where !declared.contains(cap) {
            throw PluginAuthorizationError.capabilityNotDeclaredInManifest(cap)
        }

        var current = record(for: manifest.id)
        var updated = Set(current.grantedCapabilities)
        updated.formUnion(capabilities)
        if !current.processExecFullTrustConfirmed {
            updated.remove(.processExec)
        }
        current.grantedCapabilities = updated.sorted { $0.rawValue < $1.rawValue }
        records[manifest.id] = current
        try save()
    }

    /// Grants a single capability declared in `manifest`.
    /// If `capability == .processExec`, `fullTrustConfirmed` MUST be `true` (explicit "等同完全信任" confirmation).
    func grantCapability(
        _ capability: PluginCapability,
        for manifest: PluginManifestV2,
        fullTrustConfirmed: Bool = false
    ) throws {
        let declared = Set(manifest.capabilities)
        guard declared.contains(capability) else {
            throw PluginAuthorizationError.capabilityNotDeclaredInManifest(capability)
        }

        var current = record(for: manifest.id)
        var updated = Set(current.grantedCapabilities)
        if capability == .processExec {
            guard fullTrustConfirmed else {
                throw PluginAuthorizationError.processExecRequiresFullTrustConfirmation
            }
            current.processExecFullTrustConfirmed = true
        }
        updated.insert(capability)
        current.grantedCapabilities = updated.sorted { $0.rawValue < $1.rawValue }
        records[manifest.id] = current
        try save()
    }

    /// Dedicated API for granting `process.exec` with explicit full-trust ("等同完全信任") confirmation.
    func grantProcessExecWithFullTrustConfirmation(
        for manifest: PluginManifestV2,
        confirmedFullTrust: Bool
    ) throws {
        try grantCapability(.processExec, for: manifest, fullTrustConfirmed: confirmedFullTrust)
    }

    /// Revokes a single capability from `pluginID`.
    /// Revoking `.processExec` also clears `processExecFullTrustConfirmed`.
    func revokeCapability(_ capability: PluginCapability, for pluginID: String) throws {
        var current = record(for: pluginID)
        var updated = Set(current.grantedCapabilities)
        updated.remove(capability)
        if capability == .processExec {
            current.processExecFullTrustConfirmed = false
        }
        current.grantedCapabilities = updated.sorted { $0.rawValue < $1.rawValue }
        records[pluginID] = current
        try save()
    }

    /// Records explicit user opt-in or opt-out for a manifest's suggested keybinding.
    func setSuggestedBinding(
        _ binding: PluginSuggestedBinding,
        adopted: Bool,
        for manifest: PluginManifestV2
    ) throws {
        guard manifest.suggestedBindings.contains(binding) else {
            throw PluginAuthorizationError.bindingNotDeclaredInManifest(binding)
        }
        var current = record(for: manifest.id)
        if adopted {
            if !current.adoptedBindings.contains(binding) {
                current.adoptedBindings.append(binding)
            }
        } else {
            current.adoptedBindings.removeAll { $0 == binding }
        }
        records[manifest.id] = current
        try save()
    }

    // MARK: - Per-Invocation `pane.write` Confirmation

    /// Requests explicit per-invocation user confirmation before executing `pane.write` for a plugin.
    func confirmPaneWrite(
        pluginID: String,
        targetPaneID: String,
        payloadByteLength: Int
    ) async -> Bool {
        let request = PluginPaneWriteConfirmationRequest(
            pluginID: pluginID,
            targetPaneID: targetPaneID,
            payloadByteLength: max(0, payloadByteLength)
        )
        return await paneWriteConfirmationHandler(request)
    }

    // MARK: - Persistence

    func load() {
        guard fileManager.fileExists(atPath: storageURL.path),
              let data = try? Data(contentsOf: storageURL),
              let decoded = try? JSONDecoder().decode([PluginAuthorizationRecord].self, from: data) else {
            records = [:]
            return
        }
        var map: [String: PluginAuthorizationRecord] = [:]
        for item in decoded {
            var sanitized = item
            if !sanitized.processExecFullTrustConfirmed {
                sanitized.grantedCapabilities.removeAll { $0 == .processExec }
            }
            map[sanitized.pluginID] = sanitized
        }
        records = map
    }

    private func save() throws {
        let parent = storageURL.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: parent,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let sorted = records.values.sorted { $0.pluginID < $1.pluginID }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(sorted)
        try data.write(to: storageURL, options: .atomic)
        try? fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: storageURL.path)
    }

    private static let defaultPaneWriteConfirmationHandler: PaneWriteConfirmationHandler = { request in
        guard !OMGApplicationEnvironment.isRunningTests else { return false }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Allow plugin \"\(request.pluginID)\" to send input to terminal?"
        alert.informativeText =
            "Target pane: \(request.targetPaneID)\nPayload size: \(request.payloadByteLength) bytes.\n\nThird-party plugins require confirmation for every pane.write invocation."
        alert.addButton(withTitle: "Allow Once")
        alert.addButton(withTitle: "Deny")
        return alert.runModal() == .alertFirstButtonReturn
    }
}
