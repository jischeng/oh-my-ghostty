import AppKit
import Testing
@testable import Ghostty

@MainActor
@Suite(.serialized)
struct SettingsNavigationTests {
    private let pages: [OhMyGhosttySettingsTab] = [
        .general, .appearance, .notifications, .keyboard, .tabs, .terminal, .quickInput, .controls,
        .editor, .agents, .git, .ssh, .advanced
    ]

    private func descendants(_ view: NSView) -> [NSView] {
        [view] + view.subviews.flatMap(descendants)
    }

    private func withWindow(
        _ tab: OhMyGhosttySettingsTab,
        language: OhMyGhosttyLanguage = .english,
        body: (NativeSettingsController, SettingsWindow) throws -> Void
    ) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        settings.language = language
        let controller = NativeSettingsController(settings: settings, initialSelection: tab)
        let size = NSSize(width: 760, height: 560)
        let window = SettingsWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .fullSizeContentView],
                                    backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(size)
        defer { window.close() }
        controller.view.layoutSubtreeIfNeeded()
        try body(controller, window)
    }

    @Test func typedKeysAndBilingualQueriesReachVisibleRows() throws {
        for language in [OhMyGhosttyLanguage.english, .simplifiedChinese] {
            try withWindow(.general, language: language) { controller, _ in
                let copy = controller.strings
                let index = SettingsSearchIndex(strings: copy)
                for query in ["侧栏宽度", "侧边栏宽度", "Sidebar Width", "tabs.sidebarWidth"] {
                    #expect(index.results(for: query).first?.anchor == copy.sidebarWidthLabel)
                }
                #expect(index.results(for: "编辑器 字号").first?.anchor == copy.editorFontSizeLabel)
                #expect(index.results(for: "quick input opacity").first?.anchor == copy.quickInputOpacityLabel)
                #expect(index.results(for: "重启 恢复").first?.anchor == copy.startupModeLabel)
                #expect(index.results(for: "退出 SSH").first?.anchor == copy.runtimeKeepSSHOnQuit)
                #expect(index.results(for: "  \t ").isEmpty)
                let groups = SettingsSearchCatalog.entries(strings: copy)
                for tab in pages {
                    controller.select(tab)
                    controller.view.layoutSubtreeIfNeeded()
                    let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
                    for group in groups where group.tab == tab {
                        #expect(form.hasAnchor(group.anchor), "Missing \(group.id) on \(tab)")
                        for id in group.settingIDs {
                            let hit = try #require(index.results(for: id).first, "Missing \(id)")
                            #expect(hit.tab == tab && form.hasAnchor(hit.anchor), "Wrong target for \(id): \(hit.title)")
                        }
                    }
                }
            }
        }
    }

    @Test func searchKeepsNavigationAndBackRestoresTheQueryAndSelection() throws {
        try withWindow(.editor) { controller, _ in
            let navigation = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }
                .first { $0.accessibilityIdentifier() == "settings.navigation" })
            #expect(SettingsSidebarItem.items.compactMap(\.tab) == OhMyGhosttySettingsTab.navigationOrder)
            let rows = navigation.numberOfRows
            for row in 0..<rows {
                #expect(controller.tableView(navigation, shouldSelectRow: row) == (SettingsSidebarItem.items[row].tab != nil))
            }
            controller.searchFor("not-a-setting-123456")
            let results = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
            #expect(navigation.numberOfRows == rows && results.results.isEmpty)
            let clear = try #require(descendants(results.view).compactMap { $0 as? NSButton }
                .first { $0.accessibilityIdentifier() == "settings.search.clear" })
            #expect(!clear.isHiddenOrHasHiddenAncestor)
            clear.performClick(nil)
            #expect(controller.isShowing("editor") && controller.searchField.stringValue.isEmpty)
            controller.searchFor("inbox")
            let matches = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
            controller.searchFor("inbox ")
            #expect(matches === controller.children.first)
            #expect(matches.results.count >= 2)
            let table = try #require(descendants(matches.view).compactMap { $0 as? NSTableView }.first)
            let editor = NSTextView()
            let field = controller.searchField
            #expect(controller.control(field, textView: editor, doCommandBy: #selector(NSResponder.moveDown(_:))))
            #expect(table.selectedRow == 1)
            let entry = matches.results[1]
            #expect(controller.control(field, textView: editor, doCommandBy: #selector(NSResponder.insertNewline(_:))))
            #expect(controller.selection == entry.tab)
            #expect(controller.goBack())
            #expect(controller.isShowing("search") && field.stringValue == "inbox ")
            #expect(matches === controller.children.first && table.selectedRow == 1)
            #expect(controller.control(field, textView: editor, doCommandBy: #selector(NSResponder.cancelOperation(_:))))
            #expect(controller.isShowing("editor"))
            #expect(!controller.goBack())
        }
    }

    @Test func sectionMenuAndSearchScrollIntoViewAndBackRestoresPosition() throws {
        try withWindow(.tabs) { controller, _ in
            let menu = try #require(descendants(controller.view).compactMap { $0 as? NSPopUpButton }
                .first { $0.accessibilityIdentifier() == "settings.sections" })
            let item = try #require(menu.item(withTitle: controller.strings.aiTitleModelGroup))
            #expect(!menu.isHiddenOrHasHiddenAncestor)
            try #require(NSApp.sendAction(try #require(item.action), to: item.target, from: item))
            let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
            let position = try #require((form.view as? NSScrollView)?.contentView.bounds.origin)
            #expect(position.y > 200)
            controller.searchFor("sessions.closeUndoRetentionMinutes")
            let results = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
            results.openSelected()
            controller.view.layoutSubtreeIfNeeded()
            let target = try #require(descendants(controller.view).first { $0.accessibilityLabel() == controller.strings.closeUndoLabel })
            #expect(controller.selection == .terminal)
            #expect(target.visibleRect.height >= target.bounds.height - 1 && target.bounds.height > 0)
            #expect(controller.goBack())
            controller.searchFor("")
            let previous = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
            let restored = try #require((previous.view as? NSScrollView)?.contentView.bounds.origin)
            #expect(abs(position.y - restored.y) < 2)
        }
    }

    @Test func launchChoicesAndLayoutSegmentsPersistWithoutTouchingSessionRetention() throws {
        try withWindow(.general) { controller, _ in
            let settings = controller.settings
            let policy = settings.runtimeQuitPolicy
            for mode in OMGStartupMode.allCases {
                let radio = try #require(descendants(controller.view).compactMap { $0 as? NSButton }
                    .first { $0.accessibilityIdentifier() == "settings.startup." + mode.rawValue })
                radio.performClick(nil)
                #expect(settings.startupMode == mode && radio.state == .on)
                #expect(settings.runtimeQuitPolicy == policy)
            }
            controller.select(.tabs)
            let segments = try #require(descendants(controller.view).compactMap { $0 as? SettingsSegments }
                .first { $0.accessibilityLabel() == controller.strings.tabLayoutLabel })
            for index in [1, 0] {
                segments.selectedSegment = index
                segments.sendAction(segments.action, to: segments.target)
                #expect(settings.tabLayout == (index == 0 ? .vertical : .horizontal))
            }
        }
    }

    @Test func recordingAShortcutTakesPrecedenceOverFindAndBack() throws {
        try withWindow(.keyboard) { controller, window in
            let recorder = try #require(descendants(controller.view).compactMap { $0 as? ShortcutRecorderButton }.first)
            var bindings: [String] = []
            recorder.onCapture = { bindings.append($0.storageValue) }
            for (characters, code) in [("f", UInt16(3)), ("[", UInt16(33))] {
                recorder.performClick(nil)
                try #require(recorder.isRecording && window.firstResponder === recorder)
                let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                    characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
                #expect(window.performKeyEquivalent(with: event))
                #expect(!recorder.isRecording && controller.isShowing("keyboard"))
            }
            #expect(bindings == ["command+f", "command+["])
        }
    }

    @Test func readingNumberShortcutsLeavesIndividualBindingsIntact() throws {
        try withWindow(.general) { controller, _ in
            let settings = controller.settings
            settings.setInspectorPanelShortcut(slot: 2, value: "control+option+2")
            let before = (1...4).map { settings.inspectorPanelShortcut(slot: $0) }
            controller.select(.keyboard)
            let popup = try #require(descendants(controller.view).compactMap { $0 as? SettingsPopup }
                .first { $0.accessibilityLabel() == controller.strings.panelNumbers })
            let tabs = try #require(descendants(controller.view).compactMap { $0 as? SettingsPopup }
                .first { $0.accessibilityLabel() == controller.strings.tabNumbers })
            let conflict = try #require(tabs.itemArray.first { $0.title.hasPrefix(OMGNumberShortcutModifiers.controlOption.symbols) })
            #expect(!conflict.isEnabled)
            #expect(popup.titleOfSelectedItem == "Custom")
            #expect(popup.disabledIndices.contains(0))
            #expect(!popup.itemArray[0].isEnabled)
            #expect((1...4).map { settings.inspectorPanelShortcut(slot: $0) } == before)
            let option = try #require(popup.itemArray.firstIndex { $0.isEnabled })
            popup.selectItem(at: option)
            popup.sendAction(popup.action, to: popup.target)
            let after = (1...4).map { settings.inspectorPanelShortcut(slot: $0) }
            #expect(OMGNumberShortcutModifiers.shared(by: after) != nil)
            #expect(conflict.isEnabled)
        }
    }

    @Test func galleryKeepsTheSelectedPreviewAndExplainsTheTargetAppearance() throws {
        try withWindow(.appearance) { controller, _ in
            controller.openThemes(light: true)
            let gallery = try #require(controller.children.compactMap { $0 as? NativeThemeGallery }.first)
            let fields = descendants(gallery.view)
            let apply = try #require(fields.compactMap { $0 as? NSButton }.first { $0.accessibilityIdentifier() == "settings.theme.apply" })
            let scope = try #require(fields.compactMap { $0 as? NSSegmentedControl }.first)
            let grid = try #require(fields.compactMap { $0 as? NSCollectionView }.first)
            let search = gallery.searchField
            @MainActor func filter(_ query: String) {
                search.stringValue = query
                gallery.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: search))
            }
            filter("Nord Light")
            #expect(gallery.previewedTheme == "Nord Light")
            filter("Nor")
            #expect(gallery.previewedTheme == "Nord Light")
            filter("Nord")
            #expect(gallery.previewedTheme == "Nord")
            #expect(apply.title.contains("Light"))
            scope.selectedSegment = 1
            scope.sendAction(scope.action, to: scope.target)
            #expect(apply.title.contains("Dark"))
            #expect(gallery.previewedTheme == "Nord")
            #expect(controller.settings.darkThemeOverride == nil && controller.settings.lightThemeOverride == nil)
            filter("nothing-matches-this-theme")
            #expect(!apply.isEnabled && grid.selectionIndexPaths.isEmpty)
            let editor = NSTextView()
            #expect(gallery.control(search, textView: editor, doCommandBy: #selector(NSResponder.cancelOperation(_:))))
            #expect(search.stringValue.isEmpty && grid.numberOfItems(inSection: 0) > 0)
            #expect(controller.isShowing("themes"))
            #expect(controller.settings.darkThemeOverride == nil && controller.settings.lightThemeOverride == nil)
        }
    }

    @Test func galleryRequiresAnAvailablePreviewAndAppliesOnlyTheChosenScope() throws {
        try withWindow(.appearance) { controller, _ in
            let link = try #require(descendants(controller.view).compactMap { $0 as? NSButton }
                .first { $0.accessibilityIdentifier() == "settings.theme.light" })
            link.performClick(nil)
            controller.view.layoutSubtreeIfNeeded()
            let gallery = try #require(controller.children.compactMap { $0 as? NativeThemeGallery }.first)
            let apply = try #require(descendants(gallery.view).compactMap { $0 as? NSButton }
                .first { $0.accessibilityIdentifier() == "settings.theme.apply" })
            #expect(apply.visibleRect.height > 10)
            gallery.previewTheme("Atom One Dark")
            #expect(controller.settings.lightThemeOverride == nil)
            let search = gallery.searchField
            search.stringValue = "no-theme-with-this-name-123"
            gallery.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: search))
            #expect(!apply.isEnabled && gallery.previewedTheme == nil)
            gallery.applyPreview()
            #expect(controller.settings.lightThemeOverride == nil)
            search.stringValue = "Atom One Dark"
            gallery.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: search))
            #expect(apply.isEnabled)
            apply.performClick(nil)
            #expect(controller.settings.lightThemeOverride == "Atom One Dark" && controller.settings.darkThemeOverride == nil)
            #expect(controller.goBack())
            #expect(controller.isShowing("appearance"))
            #expect(descendants(controller.view).contains { ($0 as? NSTextField)?.stringValue == "Atom One Dark" })
        }
    }
}
