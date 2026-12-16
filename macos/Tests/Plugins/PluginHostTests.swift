import Foundation
import Testing
@testable import Ghostty

@MainActor
struct PluginHostTests {
    private let sessionID = UUID(uuidString: "00000000-0000-0000-0000-000000000002")!

    @Test func officialSSHInstallationEnablesTheWorkspaceProvider() throws {
        let defaultsKey = "OMG.Plugin.Enabled.\(SSHPlugin.pluginID)"
        let previous = UserDefaults.standard.object(forKey: defaultsKey)
        let support = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-official-plugin-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: support)
            if let previous {
                UserDefaults.standard.set(previous, forKey: defaultsKey)
            } else {
                UserDefaults.standard.removeObject(forKey: defaultsKey)
            }
        }
        let manager = PluginInstallationManager(applicationSupport: support)
        try manager.installOfficial(SSHPlugin.pluginID)
        #expect(manager.isInstalled(SSHPlugin.pluginID))
        #expect(manager.isEnabled(SSHPlugin.pluginID))
        try manager.disable(SSHPlugin.pluginID)
        #expect(!manager.isEnabled(SSHPlugin.pluginID))
    }

    @Test func pluginInstallationKeepsCodeAndDataSeparate() throws {
        let support = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-plugin-manager-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: support) }
        let manager = PluginInstallationManager(applicationSupport: support)
        let package = manager.pluginsDirectory.appendingPathComponent("dev.example.hello", isDirectory: true)
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        let manifest = PluginManifest(
            id: "dev.example.hello",
            version: "0.1.0",
            executable: "init.lua",
            capabilities: [.events, .slots]
        )
        try JSONEncoder().encode(manifest).write(
            to: package.appendingPathComponent("manifest.json")
        )
        manager.reload()
        #expect(manager.installed == [manifest])
        try manager.disable(manifest.id)
        #expect(manager.disabledIDs.contains(manifest.id))
        #expect(manager.dataURL(for: manifest.id).path.contains("PluginData"))
        try manager.uninstall(manifest.id)
        #expect(manager.installed.isEmpty)
    }

    @Test func v2CapabilityRegistryRoundTripsAndDecodesLegacyNames() throws {
        let expectedRawValues = [
            "events",
            "actions",
            "ui.prompt",
            "slots",
            "layer",
            "topology.write",
            "pane.read",
            "pane.write",
            "process.exec",
        ]
        #expect(PluginCapability.allCases.map(\.rawValue) == expectedRawValues)
        #expect(PluginControlProtocolContract.protocolVersion == 2)

        let encoded = try JSONEncoder().encode(PluginCapability.allCases)
        let decoded = try JSONDecoder().decode([PluginCapability].self, from: encoded)
        #expect(decoded == PluginCapability.allCases)

        let legacyJSON = Data(#"["terminalEvents","tabMetadata","tabIcon","inspectorPane","commands","quickInput","terminalControl"]"#.utf8)
        let migrated = try JSONDecoder().decode([PluginCapability].self, from: legacyJSON)
        #expect(migrated == [.events, .slots, .slots, .slots, .actions, .uiPrompt, .paneWrite])
    }

    @Test func statusStoreRejectsStaleAndForeignUpdates() throws {
        let store = TabActivityStore()
        let initial = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 1,
            status: .init(agent: "Codex", title: nil, state: .running),
            ttlMilliseconds: nil
        )

        #expect(store.set(initial, pluginID: "status", sessionExists: { _ in true }) == nil)
        #expect(store.status(for: sessionID)?.state == .running)
        #expect(store.set(initial, pluginID: "status", sessionExists: { _ in true })?.code == .staleRevision)

        let foreign = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 2,
            status: .init(agent: "Other", title: nil, state: .failed),
            ttlMilliseconds: nil
        )
        #expect(
            store.set(foreign, pluginID: "other", sessionExists: { _ in true })?.code == .permissionDenied
        )
        #expect(store.status(for: sessionID)?.agent == "Codex")
    }

    @Test func statusStoreRejectsInvalidDeclarativePresentationData() {
        let store = TabActivityStore()
        let invalidIcon = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 1,
            status: .init(
                agent: "Codex",
                title: nil,
                state: .running,
                progress: 2,
                icon: .init(kind: .systemSymbol, name: "../arbitrary-file")
            ),
            ttlMilliseconds: nil
        )

        #expect(store.set(
            invalidIcon,
            pluginID: "status",
            sessionExists: { _ in true }
        )?.code == .invalidMessage)
        let unsafeIcon = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 1,
            status: .init(
                agent: "Codex",
                title: nil,
                state: .running,
                icon: .init(kind: .systemSymbol, name: "../arbitrary-file")
            ),
            ttlMilliseconds: nil
        )
        #expect(store.set(
            unsafeIcon,
            pluginID: "status",
            sessionExists: { _ in true }
        )?.code == .invalidMessage)
        #expect(store.activity(for: sessionID) == nil)
    }

    @Test func statusStoreExpiresAndDisconnectsOwnedEntries() {
        let store = TabActivityStore()
        let now = Date(timeIntervalSince1970: 1_000)
        let expiring = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 1,
            status: .init(agent: "Codex", title: nil, state: .completed),
            ttlMilliseconds: 1_000
        )

        #expect(store.set(expiring, pluginID: "status", sessionExists: { _ in true }, now: now) == nil)
        store.removeExpired(at: now.addingTimeInterval(0.5))
        #expect(store.status(for: sessionID) != nil)
        store.removeExpired(at: now.addingTimeInterval(1))
        #expect(store.status(for: sessionID) == nil)

        let persistent = PluginSetSessionStatus(
            sessionID: sessionID,
            revision: 2,
            status: .init(agent: "Codex", title: nil, state: .waiting),
            ttlMilliseconds: nil
        )
        #expect(store.set(persistent, pluginID: "status", sessionExists: { _ in true }) == nil)
        store.disconnect(pluginID: "status")
        #expect(store.status(for: sessionID) == nil)
    }
}
