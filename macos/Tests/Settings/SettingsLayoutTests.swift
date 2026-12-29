import AppKit
import SwiftUI
import Testing
@testable import Ghostty

@MainActor
struct SettingsLayoutTests {
    @Test func settingsUseWideWindowAndAgentRowsFitNarrowAndWideForms() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let suite = "SettingsLayoutTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            try? FileManager.default.removeItem(at: home)
            defaults.removePersistentDomain(forName: suite)
        }
        let settings = OhMyGhosttySettings(fileURL: home.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        var snapshot = AgentIntegrationSnapshot()
        for agent in SupportedAgent.allCases {
            snapshot.hooks[agent] = .current
            snapshot.cli[agent] = .init(version: "1.2.3", path: "/usr/local/bin/" + agent.rawValue)
        }
        snapshot.hooks[.claude] = .updateAvailable
        snapshot.cli[.codex] = .init(version: "0.154.0", path: "/usr/local/bin/codex", updater: "native")
        let manager = AgentIntegrationManager(defaults: defaults, snapshots: ["local": snapshot], connectionTargets: { [] })
        let connection = try GitSSHConnection(destination: "cloud", options: ["-p", "2222"])
        let cachedInventory = snapshot
        let registry = SSHHostRegistry(defaults: defaults, live: { [connection] }, inventory: { _ in cachedInventory })
        registry.reconcile()
        await registry.register(connection, endpoint: "chengjisheng@10.0.0.123:2222")
        let registeredManager = AgentIntegrationManager(defaults: defaults,
            connectionTargets: { [RegisteredSSHHost.id(for: connection)] }, registry: registry)
        let sshController = NativeSettingsController(
            settings: settings,
            initialSelection: .ssh,
            registry: registry,
            agents: registeredManager
        )
        let registeredWindow = makeWindow(sshController.view, width: 820)
        defer { registeredWindow.close() }
        try await Task.sleep(for: .milliseconds(50))
        sshController.view.layoutSubtreeIfNeeded()
        try capture(sshController.view, name: "registered-ssh")
        #expect(sshController.view.bounds.width == 820)

        for width in [CGFloat(760), 1_000] {
            let agentsController = NativeSettingsController(
                settings: settings,
                initialSelection: .agents,
                registry: registry,
                agents: manager
            )
            let agentsWindow = makeWindow(agentsController.view, width: width)
            defer { agentsWindow.close() }
            agentsController.showAgents(target: AgentIntegrationManager.localID)
            try await Task.sleep(for: .milliseconds(50))
            agentsController.view.layoutSubtreeIfNeeded()
            try capture(agentsController.view, name: "agents-\(Int(width))")
            #expect(agentsController.view.bounds.width == width)
        }
        let host = NSHostingView(rootView: SettingsView(settings: settings, initialSelection: .appearance)
            .environment(\.colorScheme, .dark))
        let window = makeWindow(host, width: 1_200)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(150))
        host.layoutSubtreeIfNeeded()
        let scrollViews = descendants(of: NSScrollView.self, in: host)
        #expect(scrollViews.contains { $0.frame.width > 900 })
        try capture(host, name: "appearance-wide")
    }

    @Test func agentDetailsFitEnglishAndChineseWithoutNetworkRefresh() async throws {
        let suite = "SettingsLayoutTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: home)
        }
        let snapshot = AgentIntegrationSnapshot(hooks: [.codex: .updateAvailable, .pi: .missing],
            cli: [.codex: .init(version: "0.154.0", path: "/very/long/path/to/an/agent/bin/codex", updater: "native"), .pi: .init()])
        let manager = AgentIntegrationManager(defaults: defaults, snapshots: ["local": snapshot], connectionTargets: { [] })
        let settings = OhMyGhosttySettings(fileURL: home.appendingPathComponent("settings.json"))
        for language in [OhMyGhosttyLanguage.english, .simplifiedChinese] {
            settings.language = language
            for appearance in [NSAppearance.Name.aqua, .darkAqua] {
                let controller = NativeSettingsController(
                    settings: settings,
                    initialSelection: .agents,
                    agents: manager
                )
                let window = makeWindow(controller.view, width: 820)
                window.appearance = NSAppearance(named: appearance)
                defer { window.close() }
                controller.showAgents(target: AgentIntegrationManager.localID)
                try await Task.sleep(for: .milliseconds(50))
                controller.view.layoutSubtreeIfNeeded()
                #expect(controller.view.bounds.width == 820)
                #expect(manager.busy.isEmpty)
                try capture(controller.view, name: "agent-detail-\(language.rawValue)-\(appearance.rawValue)")
            }
        }
    }

    @Test func reorganizedSettingsPagesAndSearchFitMinimumWindow() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        let tabs: [OhMyGhosttySettingsTab] = [.general, .appearance, .notifications, .keyboard, .tabs, .terminal, .quickInput, .controls, .editor, .git, .advanced]
        for language in [OhMyGhosttyLanguage.simplifiedChinese, .english] {
            settings.language = language
            for tab in tabs {
                let host = NSHostingView(rootView: SettingsView(settings: settings, initialSelection: tab))
                let window = makeWindow(host, width: 720)
                defer { window.close() }
                try await Task.sleep(for: .milliseconds(150))
                host.layoutSubtreeIfNeeded()
                #expect(host.bounds.width == 720, "\(tab.rawValue) must not widen the settings window")
                try capture(host, name: "organized-" + tab.rawValue + (language == .english ? "-en" : ""))
            }
        }
        settings.language = .simplifiedChinese
        let host = NSHostingView(rootView: SettingsView(settings: settings, initialSelection: .general, initialSearch: "剪贴板"))
        let window = makeWindow(host, width: 720)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(150))
        host.layoutSubtreeIfNeeded()
        #expect(host.bounds.width == 720)
        try capture(host, name: "organized-search")
    }

    @Test func agentSetupAndCLIErrorFeedbackFitWithoutExpandingTracebacks() async throws {
        let strings = SettingsStrings(language: .simplifiedChinese)
        let messages: [AgentHookSetupState] = [.queued, .running, .finished(.init(detected: 2, installed: 2)),
            .finished(.init(detected: 2, installed: 1, error: "Pi: fixture install failure"))]
        for (index, state) in messages.enumerated() {
            let host = NSHostingView(rootView: VStack(alignment: .leading, spacing: 16) {
                AgentHookSetupStatusView(state: state,
                    operation: .init(kind: .hooks, agent: .antigravity, completed: 1, total: 2), strings: strings)
                AgentIntegrationErrorView(title: strings.agentCLIUpdateFailed,
                    message: "Cursor Agent: Traceback (most recent call last):\\nRuntimeError: [unauthenticated] Error", strings: strings, cli: true)
            }.padding(16).frame(maxWidth: .infinity, alignment: .leading).environment(\.colorScheme, .dark))
            let window = makeWindow(host, width: 450)
            defer { window.close() }
            try await Task.sleep(for: .milliseconds(100))
            host.layoutSubtreeIfNeeded()
            #expect(host.bounds.width == 450)
            try capture(host, name: "agent-setup-feedback-\(index)")
        }
    }

    @Test func themedSettingsRenderLightAndDarkWithoutSystemCanvas() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let settings = OhMyGhosttySettings(fileURL: home.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        let palettes: [(String, OMGThemePalette)] = [
            ("dark", OMGThemePalette(background: NSColor(srgbRed: 40 / 255, green: 44 / 255, blue: 52 / 255, alpha: 1),
                                     foreground: NSColor(srgbRed: 0.8, green: 0.82, blue: 0.85, alpha: 1))),
            ("light", OMGThemePalette(background: NSColor(srgbRed: 0.95, green: 0.94, blue: 0.90, alpha: 1),
                                      foreground: NSColor(srgbRed: 0.16, green: 0.18, blue: 0.22, alpha: 1)))
        ]
        for (name, palette) in palettes {
            let host = NSHostingView(rootView: SettingsView(settings: settings, initialSelection: .terminal, palette: palette))
            let window = makeWindow(host, width: 820)
            defer { window.close() }
            try await Task.sleep(for: .milliseconds(150))
            host.layoutSubtreeIfNeeded()
            try capture(host, name: "terminal-" + name)
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            // Sample empty content well away from text, controls and dividers.
            let pixel = try #require(bitmap.colorAt(x: bitmap.pixelsWide - 30, y: bitmap.pixelsHigh - 30)?.usingColorSpace(.sRGB))
            // Bitmap caching uses the window/display profile. Render a solid
            // reference through the same path rather than interpreting those
            // bytes as unconverted config RGB (which fails on wide-gamut displays).
            let reference = NSHostingView(rootView: Color(palette.background))
            let referenceWindow = makeWindow(reference, width: 100)
            defer { referenceWindow.close() }
            reference.layoutSubtreeIfNeeded()
            let referenceBitmap = try #require(reference.bitmapImageRepForCachingDisplay(in: reference.bounds))
            reference.cacheDisplay(in: reference.bounds, to: referenceBitmap)
            let expected = try #require(referenceBitmap.colorAt(x: 30, y: 30)?.usingColorSpace(.sRGB))
            #expect(pixel.alphaComponent == 1)
            #expect(abs(pixel.redComponent - expected.redComponent) < 0.005)
            #expect(abs(pixel.greenComponent - expected.greenComponent) < 0.005)
            #expect(abs(pixel.blueComponent - expected.blueComponent) < 0.005)
        }
    }

    @Test func searchAndThemeActionsStayReachableAtMinimumSize() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        for language in [OhMyGhosttyLanguage.english, .simplifiedChinese] {
            let suffix = language.rawValue
            let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent(suffix + ".json"))
            settings.language = language
            let controller = NativeSettingsController(settings: settings, initialSelection: .general)
            let window = SettingsWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                                        styleMask: [.titled, .resizable, .fullSizeContentView],
                                        backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            defer { window.close() }
            window.contentViewController = controller
            window.appearance = NSAppearance(named: language == .english ? .aqua : .darkAqua)
            window.setContentSize(.init(width: 900, height: 680))
            controller.view.layoutSubtreeIfNeeded()
            try capture(controller.view, name: "launch-" + suffix)
            window.setContentSize(.init(width: 760, height: 560))

            func verify(_ identifier: String) throws {
                controller.view.layoutSubtreeIfNeeded()
                let control = try #require(descendants(of: NSButton.self, in: controller.view)
                    .first { $0.accessibilityIdentifier() == identifier })
                #expect(control.bounds.width > 20 && control.bounds.height > 14)
                let button = control.convert(control.alignmentRect(forFrame: control.frame), from: control.superview)
                #expect(!control.isHiddenOrHasHiddenAncestor)
                #expect(control.visibleRect.insetBy(dx: -1, dy: -1).contains(button),
                        "\(identifier) visible: \(control.visibleRect), button: \(button)")
            }

            controller.searchFor("not-a-setting-123456")
            try verify("settings.search.clear")
            let sidebar = try #require(descendants(of: NSTableView.self, in: controller.view)
                .first { $0.accessibilityIdentifier() == "settings.navigation" })
            #expect(sidebar.visibleRect.contains(sidebar.rect(ofRow: sidebar.numberOfRows - 1)),
                    "Row height \(sidebar.rowHeight), viewport \(sidebar.enclosingScrollView?.bounds.height ?? 0)")
            try capture(controller.view, name: "no-settings-" + suffix)
            controller.searchFor("sidebar width")
            controller.view.layoutSubtreeIfNeeded()
            try capture(controller.view, name: "sidebar-search-" + suffix)
            let matches = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
            matches.openSelected()
            controller.view.layoutSubtreeIfNeeded()
            let heading = try #require(descendants(of: NSTextField.self, in: controller.view)
                .first { $0.stringValue == controller.strings.layoutSection })
            #expect(heading.visibleRect.height >= heading.bounds.height - 1 && heading.bounds.height > 0)
            try capture(controller.view, name: "sidebar-destination-" + suffix)
            controller.select(.appearance)
            controller.openThemes(light: language == .english)
            let gallery = try #require(controller.children.compactMap { $0 as? NativeThemeGallery }.first)
            try await Task.sleep(for: .milliseconds(80))
            try verify("settings.theme.apply")
            try capture(controller.view, name: "browse-themes-" + suffix)
            let grid = try #require(descendants(of: NSCollectionView.self, in: gallery.view).first)
            let layout = try #require(grid.collectionViewLayout)
            let tiles = try (0..<4).map { index in
                try #require(layout.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
            }
            #expect(tiles[0].minY == tiles[2].minY && tiles[3].minY > tiles[0].minY)
            #expect((7...9).contains(tiles[1].minX - tiles[0].maxX))
            let preview = try #require(descendants(of: SettingsTerminalPreview.self, in: gallery.view).first { !$0.compact })
            #expect(preview.previewScale == 1)
            settings.fontSizeOverride = 72
            gallery.searchField.stringValue = "Nord"
            gallery.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: gallery.searchField))
            try await Task.sleep(for: .milliseconds(100))
            controller.view.layoutSubtreeIfNeeded()
            #expect(preview.font.pointSize == 72)
            let fiveLines = (preview.font.ascender - preview.font.descender + 6) * 5
            #expect(preview.previewScale > 0 && preview.previewScale < 1)
            #expect(fiveLines * preview.previewScale <= preview.bounds.height - 36 + 0.5)
            #expect(settings.fontSizeOverride == 72)
            try capture(controller.view, name: "theme-large-" + suffix)
            settings.fontSizeOverride = nil
            gallery.searchField.stringValue = "not-a-theme-123456"
            gallery.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: gallery.searchField))
            try verify("settings.theme.apply")
            try capture(controller.view, name: "no-themes-" + suffix)
            #expect(controller.goBack() && controller.isShowing("appearance"))
            window.setContentSize(.init(width: 1_200, height: 800))
            controller.view.layoutSubtreeIfNeeded()
            let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
            #expect(controller.view.bounds.width == 1_200)
            #expect(form.stack.bounds.width == 880)
            window.setContentSize(.init(width: 760, height: 560))
            controller.select(.editor)
            controller.view.layoutSubtreeIfNeeded()
            let editorForm = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
            editorForm.scrollTo(controller.strings.editorThemeSection)
            controller.view.layoutSubtreeIfNeeded()
            try capture(controller.view, name: "editor-theme-" + suffix)
        }
    }

    private func makeWindow(_ content: NSView, width: CGFloat) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 850),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = content
        content.setFrameSize(NSSize(width: width, height: 850))
        return window
    }

    private func descendants<T: NSView>(of type: T.Type, in view: NSView) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { descendants(of: type, in: $0) }
    }

    private func capture(_ view: NSView, name: String) throws {
        let directory = URL(fileURLWithPath: "/tmp/omg-settings-layout")
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let data = try #require(bitmap.representation(using: .png, properties: [:]))
        try data.write(to: directory.appendingPathComponent(name + ".png"))
    }
}
