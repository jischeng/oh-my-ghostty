import AppKit
import SwiftUI
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct NativeSettingsTests {
    @Test func sidebarKeepsNormalLabelInkForBothWindowStates() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        let controller = NativeSettingsController(settings: settings, initialSelection: .general)
        let table = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }.first)
        let row = try #require(controller.tableView(table, rowViewForRow: 0))
        row.isSelected = true
        for emphasized in [false, true] {
            row.isEmphasized = emphasized
            #expect(row.interiorBackgroundStyle == .normal)
        }
    }

    @Test func staticAndLiveExplanationsUseTheSameTypeAndSeparator() throws {
        let form = NativeSettingsForm()
        form.section("Session")
        let first = try #require(form.row("Shell", subtitle: "SSH", control: NSButton()))
        let second = try #require(form.row("Host", control: NSButton()))
        second.setSubtitle("远程连接 · SSH")
        let labels = [first, second].compactMap { $0.labels.arrangedSubviews.last as? NSTextField }
        #expect(labels.count == 2)
        #expect(labels.allSatisfy { $0.font?.pointSize == 12 && $0.maximumNumberOfLines == 0 })
        #expect(first.separator == nil)
        let separator = try #require(second.separator)
        second.setVisible(false)
        #expect(separator.isHidden)
        second.setVisible(true)
        #expect(!separator.isHidden)
        let box = try #require(form.stack.arrangedSubviews.compactMap { $0 as? NSBox }.first)
        #expect(box.borderWidth == 0)
        #expect(form.stack.spacing > second.labels.spacing)
    }

    private func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }

    @Test func focusControlsChangeMarkerAndNativePaneOpacity() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        settings.language = .english
        let controller = NativeSettingsController(settings: settings, initialSelection: .appearance)
        _ = controller.view
        let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
        let strings = SettingsStrings(language: .english)
        let cursorIndex = try #require(form.rowTitles.firstIndex(of: strings.cursorStyleLabel))
        let focusIndex = try #require(form.rowTitles.firstIndex(of: strings.focusedSplitBorderLabel))
        #expect(cursorIndex < focusIndex)
        let controls = descendants(controller.view)
        let position = try #require(controls.compactMap { $0 as? SettingsPopup }
            .first { $0.accessibilityLabel() == "Marker position" })
        #expect(position.itemTitles == ["Top", "Bottom", "Left", "Right"])
        for (index, edge) in FocusedSplitBorderPosition.allCases.enumerated() {
            position.selectItem(at: index)
            position.sendAction(position.action, to: position.target)
            #expect(settings.focusedSplitBorderPosition == edge)
        }
        let thickness = try #require(controls.compactMap { $0 as? SettingsNumberField }
            .first { $0.accessibilityLabel() == "Marker thickness (pt)" })
        thickness.stepper.doubleValue = 3
        thickness.stepper.sendAction(thickness.stepper.action, to: thickness.stepper.target)
        #expect(settings.focusedSplitBorderWidth == 3)
        let sliders = controls.compactMap { $0 as? NSSlider }
        let unfocused = try #require(sliders.first { $0.minValue == 15 })
        #expect(unfocused.doubleValue == 90)
        unfocused.doubleValue = 100
        unfocused.sendAction(unfocused.action, to: unfocused.target)
        #expect(settings.unfocusedSplitOpacity == 1)
        let background = try #require(sliders.first { $0.minValue == 5 })
        background.doubleValue = 65
        background.sendAction(background.action, to: background.target)
        #expect(settings.backgroundOpacityOverride == 0.65)
        let restored = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        #expect(restored.focusedSplitBorderPosition == .right)
        #expect(restored.focusedSplitBorderWidth == 3)
        #expect(restored.unfocusedSplitOpacity == 1)
        #expect(restored.backgroundOpacityOverride == 0.65)
    }

    @Test func themeGalleryPreviewsWithoutApplyingAndCursorRemainsInline() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let themes = root.appendingPathComponent("ghostty/themes")
        try FileManager.default.createDirectory(at: themes, withIntermediateDirectories: true)
        try "background = #123456\nforeground = #abcdef\npalette = 2=#00ff00\n"
            .write(to: themes.appendingPathComponent("Fixture"), atomically: true, encoding: .utf8)
        let sample = try #require(SettingsThemeSample.load("Fixture", resourceURL: root, homeURL: root))
        let color = try #require(sample.background.usingColorSpace(.sRGB))
        #expect(abs(color.redComponent - 18.0 / 255) < 0.001)
        #expect(abs(color.blueComponent - 86.0 / 255) < 0.001)
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        settings.language = .english
        let gallery = NativeThemeGallery(settings: settings)
        _ = gallery.view
        gallery.previewTheme("Atom One Dark")
        #expect(settings.darkThemeOverride == nil)
        gallery.applyPreview()
        #expect(settings.darkThemeOverride == "Atom One Dark")
        let controller = NativeSettingsController(settings: settings, initialSelection: .appearance)
        _ = controller.view
        let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
        #expect(form.rowTitles.contains(SettingsStrings(language: .english).cursorStyleLabel))
        #expect(!descendants(form.view).compactMap { $0 as? NSButton }.contains { $0.accessibilityLabel() == "Cursor" })
        let palette = OMGThemePalette(background: sample.background, foreground: sample.foreground)
        controller.applyPalette(palette)
        let box = try #require(descendants(form.view).compactMap { $0 as? NSBox }.first { $0.boxType == .custom })
        #expect(box.fillColor == palette.background.blended(withFraction: 0.045, of: palette.foreground))
    }

    @Test func keepOnQuitControlsDirectlyReflectKeepPreferencesWithoutChangingDefaults() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        settings.language = .english
        let strings = SettingsStrings(language: .english)
        let controller = NativeSettingsController(settings: settings, initialSelection: .terminal)
        _ = controller.view
        let local = try #require(descendants(controller.view).compactMap { $0 as? SettingsSwitch }
            .first { $0.accessibilityLabel() == strings.runtimeKeepLocalOnQuit })
        #expect(local.state == .on && settings.keepLocalSessionsOnQuit)
        local.state = .off
        local.sendAction(local.action, to: local.target)
        #expect(!settings.keepLocalSessionsOnQuit && settings.keepSSHSessionsOnQuit)
        local.state = .on
        local.sendAction(local.action, to: local.target)
        #expect(settings.keepLocalSessionsOnQuit)
    }

    @Test func addHostSheetHasUsableSizeAndCancelRestoresParent() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        settings.language = .english
        let controller = NativeSettingsController(settings: settings, initialSelection: .ssh)
        controller.hostChoices = { [] }
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(.init(width: 900, height: 680))
        window.orderFront(nil)
        defer {
            if let sheet = window.attachedSheet { window.endSheet(sheet) }
            window.close()
        }
        let add = try #require(descendants(controller.view).compactMap { $0 as? NSButton }
            .first { $0.accessibilityLabel() == "Add a machine" })
        add.performClick(nil)
        try await Task.sleep(for: .milliseconds(150))
        let sheet = try #require(window.attachedSheet)
        #expect(sheet.frame.width >= 500 && sheet.frame.height >= 400, "Visible Add Host sheet: \(sheet.frame)")
        let content = try #require(sheet.contentView)
        content.layoutSubtreeIfNeeded()
        let sheetForm = try #require((controller.activeModalSheet as? AddSSHHostSheetController)?
            .children.compactMap { $0 as? NativeSettingsForm }.first)
        #expect(!sheetForm.rowTitles.contains(""), "Cancel must sit in the bottom action bar, not an empty form row")
        let cancel = try #require(descendants(content).compactMap { $0 as? NSButton }.first { $0.title == "Cancel" })
        #expect(cancel.bounds.width > 0 && cancel.bounds.height > 0)
        cancel.performClick(nil)
        try await Task.sleep(for: .milliseconds(150))
        #expect(window.attachedSheet == nil)
        controller.select(.appearance)
        #expect(controller.selection == .appearance)
        let appearanceForm = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
        #expect(appearanceForm.rowTitles.contains(SettingsStrings(language: .english).terminalResizeRenderingLabel))

        controller.select(.advanced)
        let advancedLabels = descendants(controller.view).compactMap { ($0 as? NSTextField)?.stringValue }
        #expect(advancedLabels.contains(SettingsStrings(language: .english).officialPluginsSection))
    }

    @Test func themePickerPreservesDistinctOptionsWithTheSameDisplayName() {
        var selected: Int?
        let picker = SettingsPopup(titles: ["Follow OMG", "Shared name", "Shared name"], selected: 2) { selected = $0 }
        #expect(picker.numberOfItems == 3)
        #expect(picker.indexOfSelectedItem == 2)
        picker.sendAction(picker.action, to: picker.target)
        #expect(selected == 2)
    }

    @Test(.tags(.interactiveDesktop))
    func foregroundSettingsNavigationReceivesNativeMouseClicks() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        let name = "NativeSettingsDesktop." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let registry = SSHHostRegistry(defaults: defaults, live: { [] })
        let agents = AgentIntegrationManager(defaults: defaults, connectionTargets: { [] }, registry: registry)
        let controller = NativeSettingsController(settings: settings, initialSelection: .general, registry: registry, agents: agents)
        let window = SettingsWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                                    styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.title = "OMG Native Settings Test"
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(.init(width: 900, height: 680))
        let previous = NSApp.activationPolicy()
        defer { window.close(); NSApp.setActivationPolicy(previous) }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        for _ in 0..<600 {
            if NSApp.isActive && window.isKeyWindow { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        try #require(NSApp.isActive && window.isKeyWindow, "Requires an unlocked foreground desktop")
        let table = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }
            .first { $0.accessibilityIdentifier() == "settings.navigation" })
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            window.appearance = NSAppearance(named: appearance)
            for tab in [OhMyGhosttySettingsTab.ssh, .appearance, .appearance] {
                if controller.isShowing(tab.rawValue) && tab == .appearance {
                    controller.openThemes(light: true)
                    try #require(controller.isShowing("themes"))
                }
                let row = try #require(SettingsSidebarItem.items.firstIndex(of: .page(tab)))
                window.makeKeyAndOrderFront(nil)
                try await waitForAppKit { NSApp.isActive && window.isKeyWindow }
                table.scrollRowToVisible(row)
                let rect = table.rect(ofRow: row)
                try #require(table.visibleRect.contains(NSPoint(x: rect.midX, y: rect.midY)))
                let point = table.convert(.init(x: rect.midX, y: rect.midY), to: nil)
                func event(_ type: NSEvent.EventType) throws -> NSEvent {
                    try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                        context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                }
                NSApp.postEvent(try event(.leftMouseUp), atStart: false)
                NSApp.sendEvent(try event(.leftMouseDown))
                try await Task.sleep(for: .milliseconds(150))
                #expect(controller.selection == tab)
                #expect(controller.isShowing(tab.rawValue))
                window.displayIfNeeded()
                try capture(controller.view, name: "\(tab.rawValue)-\(appearance.rawValue)-foreground")
            }
            try await exerciseSearchKeys(controller, in: window)
        }
    }

    private func exerciseSearchKeys(_ controller: NativeSettingsController, in window: SettingsWindow) async throws {
        func send(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) throws {
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                let event = try #require(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags,
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                    characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
                NSApp.sendEvent(event)
            }
        }
        try send("f", 3, .command)
        let field = controller.searchField
        try #require(field.currentEditor() != nil)
        for (character, code) in [("i", 34), ("n", 45), ("b", 11), ("o", 31), ("x", 7)] {
            try send(character, UInt16(code))
        }
        try await waitForAppKit { controller.isShowing("search") && field.stringValue == "inbox" }
        let matches = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
        let table = try #require(descendants(matches.view).compactMap { $0 as? NSTableView }.first)
        try send("\u{f701}", 125, [.function, .numericPad])
        #expect(table.selectedRow == 1)
        try send("\r", 36)
        try await waitForAppKit { controller.isShowing("tabs") }
        try send("[", 33, .command)
        try await waitForAppKit { controller.isShowing("search") }
        #expect(field.stringValue == "inbox" && table.selectedRow == 1)
        try send("\u{1b}", 53)
        try await waitForAppKit { controller.isShowing("appearance") }
        #expect(field.stringValue.isEmpty)

        controller.openThemes(light: true)
        let gallery = try #require(controller.children.compactMap { $0 as? NativeThemeGallery }.first)
        try send("f", 3, .command)
        try await waitForAppKit { gallery.searchField.currentEditor() != nil }
        for (character, code) in [("n", 45), ("o", 31), ("r", 15), ("d", 2)] {
            try send(character, UInt16(code))
        }
        try await waitForAppKit { gallery.searchField.stringValue == "nord" && gallery.previewedTheme == "Nord" }
        try send("\u{1b}", 53)
        try await waitForAppKit { gallery.searchField.stringValue.isEmpty && gallery.previewedTheme == nil }
        #expect(controller.isShowing("themes") && gallery.searchField.currentEditor() != nil)
        #expect(controller.settings.lightThemeOverride == nil)
        try send("[", 33, .command)
        try await waitForAppKit { controller.isShowing("appearance") }
    }

    @Test func editorOpacityAcceptsStoredFractionsAndDisplayedPercentages() throws {
        let formatter = SettingsOpacityFormatter()
        for (input, expected) in [("65%", 0.65), ("65", 0.65), ("0.65", 0.65), ("65％", 0.65),
                                  ("5%", 0.05), ("1", 1.0), ("100%", 1.0)] {
            var object: AnyObject?
            #expect(formatter.getObjectValue(&object, for: input, errorDescription: nil))
            let value = try #require(object as? NSNumber)
            #expect(abs(value.doubleValue - expected) < 0.0001)
        }
        for input in ["0", "4%", "101%", "NaN", "65%65", ""] {
            var object: AnyObject?
            #expect(!formatter.getObjectValue(&object, for: input, errorDescription: nil))
        }
    }

    @Test func nativeEditorShortcutsAndGitActionsPreserveSettings() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        settings.language = .english
        settings.editorThemeName = "custom-fixture-theme"
        let controller = NativeSettingsController(settings: settings, initialSelection: .editor)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 820, height: 540),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.close() }
        let strings = SettingsStrings(language: .english)
        func button(_ label: String) throws -> NSButton {
            try #require(descendants(controller.view).compactMap { $0 as? NSButton }
                .first { $0.accessibilityLabel() == label })
        }
        let backgroundMode = try #require(descendants(controller.view).compactMap { $0 as? SettingsPopup }
            .first { $0.accessibilityLabel() == strings.editorBackgroundModeLabel })
        backgroundMode.selectItem(at: 1) // .system
        backgroundMode.sendAction(backgroundMode.action, to: backgroundMode.target)
        #expect(settings.editorBackgroundMode == .system)

        let theme = try #require(descendants(controller.view).compactMap { $0 as? SettingsPopup }
            .first { $0.accessibilityLabel() == strings.editorSyntaxThemeLabel })
        let opacity = try #require(descendants(controller.view).compactMap { $0 as? SettingsNumberField }
            .first { $0.accessibilityLabel() == strings.backgroundOpacityLabel })
        #expect(opacity.field.isEnabled)
        #expect(opacity.field.formatter is SettingsOpacityFormatter)
        #expect(opacity.field.stringValue.contains("%"))
        opacity.stepper.doubleValue = 0.65
        opacity.stepper.sendAction(opacity.stepper.action, to: opacity.stepper.target)
        #expect(abs(settings.editorOpacity - 0.65) < 0.001)
        #expect(opacity.field.stringValue.contains("65"))
        theme.selectItem(at: 0)
        theme.sendAction(theme.action, to: theme.target)
        backgroundMode.selectItem(at: 0) // .followTerminal
        backgroundMode.sendAction(backgroundMode.action, to: backgroundMode.target)
        try await Task.sleep(for: .milliseconds(30))
        #expect(settings.editorThemeName == nil)
        #expect(settings.editorSettings.followsOMG)
        #expect(!opacity.field.isEnabled && !opacity.stepper.isEnabled)
        let inheritance = try #require(descendants(controller.view).compactMap { $0 as? NSTextField }
            .first { $0.stringValue == strings.editorThemeInheritedCaption })
        #expect(!inheritance.isHiddenOrHasHiddenAncestor)
        theme.selectItem(at: theme.numberOfItems - 1)
        theme.sendAction(theme.action, to: theme.target)
        try await Task.sleep(for: .milliseconds(30))
        #expect(!settings.editorSettings.followsOMG)
        #expect(inheritance.isHiddenOrHasHiddenAncestor)
        #expect(opacity.field.isEnabled && opacity.stepper.isEnabled)
        #expect(abs(opacity.field.doubleValue - 0.65) < 0.001)
        controller.select(.editor)
        settings.editorFontSize = 25
        try button(strings.resetEditorButton).performClick(nil)
        #expect(settings.editorSettings.followsOMG && settings.editorFontSize == 13)

        controller.select(.keyboard)
        let recorder = try #require(descendants(controller.view).compactMap { $0 as? ShortcutRecorderButton }.first)
        let captured = OMGKeyboardShortcut.defaultInspectorPanel(slot: 2)
        recorder.onCapture?(captured)
        #expect(settings.quickInputShortcut == captured.storageValue)
        recorder.performClick(nil)
        let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "\u{1b}",
            charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        recorder.keyDown(with: escape)
        #expect(recorder.title == captured.displayValue)
        let reset = try #require(recorder.superview?.subviews.compactMap { $0 as? SettingsActionButton }.first)
        reset.performClick(nil)
        #expect(settings.quickInputShortcut == OMGKeyboardShortcut.defaultQuickInput.storageValue)

        let first = GitCommitAIRoute(agent: .codex, model: "first")
        let second = GitCommitAIRoute(agent: .claude, model: "second")
        settings.gitCommitAIRoutes = [first, second]
        // The Git page owns its commit/PR generation model routes inline.
        controller.select(.git)
        let table = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }
            .first { $0.accessibilityIdentifier() == "git.commit-ai.routes" })
        let coordinator = try #require(table.delegate as? GitCommitAIRoutesTable.Coordinator)
        #expect(coordinator.move(first.id, by: 1))
        #expect(settings.gitCommitAIRoutes == [second, first])
        coordinator.remove(second.id)
        #expect(settings.gitCommitAIRoutes == [first])
        #expect(table.numberOfRows == 1)
    }

    @Test func nativePagesPreserveNavigationAndFitWithoutHostingViews() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        let name = "NativeSettingsTests." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let registry = SSHHostRegistry(defaults: defaults, live: { [] }, inventory: { _ in .init() })
        let agents = AgentIntegrationManager(defaults: defaults, connectionTargets: { [] }, registry: registry)
        let controller = NativeSettingsController(settings: settings, initialSelection: .general, registry: registry, agents: agents)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(.init(width: 900, height: 680))
        defer { window.close() }
        for tab in OhMyGhosttySettingsTab.allCases {
            controller.select(tab)
            try await Task.sleep(for: .milliseconds(20))
            controller.view.layoutSubtreeIfNeeded()
            // AppKit itself uses _NSCoreHostingView for controls on newer macOS.
            let hosting = Set(descendants(controller.view).map { String(describing: type(of: $0)) }.filter { $0.contains("NSHostingView<") })
            #expect(hosting.isEmpty, "\(hosting)")
            let table = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }
                .first { $0.accessibilityIdentifier() == "settings.navigation" })
            #expect(table.numberOfRows == OhMyGhosttySettingsTab.allCases.count + OhMyGhosttySettingsTab.Group.allCases.count)
            #expect(controller.selection == tab)
            for row in 0..<table.numberOfRows {
                let cell = try #require(table.view(atColumn: 0, row: row, makeIfNecessary: true))
                cell.layoutSubtreeIfNeeded()
                let label = try #require(descendants(cell).compactMap { $0 as? NSTextField }.first)
                // Laid out, not collapsed. The shortest title, "AI", is about 15 pt wide.
                #expect(label.bounds.width > 10 && label.bounds.height > 10)
            }
            let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
            #expect(!form.rowTitles.isEmpty)
            #expect(form.stack.fittingSize.height > 50)
            for label in descendants(form.view).compactMap({ $0 as? NSTextField })
                where !label.isEditable && !label.stringValue.isEmpty && !label.isHiddenOrHasHiddenAncestor {
                #expect(label.bounds.height >= 12, "\(tab): readable label \(label.stringValue)")
            }
            for control in form.controls {
                if control.isHiddenOrHasHiddenAncestor { continue }
                let frame = control.convert(control.bounds, to: controller.view)
                #expect(frame.maxX > controller.view.bounds.maxX - 70, "\(tab): right-aligned control")
                #expect(frame.maxX <= controller.view.bounds.maxX, "\(tab): bounded control")
            }
            try capture(controller.view, name: tab.rawValue)
        }
        window.setContentSize(.init(width: 820, height: 540))
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            window.appearance = NSAppearance(named: appearance)
            for tab in [OhMyGhosttySettingsTab.appearance, .editor, .keyboard, .ssh] {
                controller.select(tab)
                controller.view.layoutSubtreeIfNeeded()
                let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
                for control in form.controls where !control.isHiddenOrHasHiddenAncestor {
                    let frame = control.convert(control.bounds, to: controller.view)
                    #expect(frame.minX >= 238 && frame.maxX <= 820, "\(tab): minimum window width")
                }
                try capture(controller.view, name: "\(tab.rawValue)-\(appearance.rawValue)-minimum")
            }
        }
        controller.select(.general)
        let toggle = try #require(descendants(controller.view).compactMap { $0 as? SettingsSwitch }.first)
        let before = settings.quitWithoutConfirmation
        toggle.state = before ? .off : .on
        toggle.sendAction(toggle.action, to: toggle.target)
        #expect(settings.quitWithoutConfirmation == !before)
        controller.searchFor("剪贴板")
        #expect(controller.isShowing("search"))
        let result = try #require(controller.children.compactMap { $0 as? SettingsResultsController }.first)
        #expect(!result.results.isEmpty)
        let clipboard = try #require(SettingsSearchCatalog.entries(strings: .init(language: .simplifiedChinese)).first { $0.id == "core:clipboard" })
        controller.navigate(to: clipboard)
        let destination = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
        #expect(destination.rowTitles.contains(CoreSetting.all.first { $0.group == .clipboard }!.title(.init(language: .simplifiedChinese))))
        controller.select(.editor)
        #expect(controller.isShowing("editor"))
    }

    @Test func legacyHostPreferencesRemainUnchangedWhenAddedAgain() throws {
        let name = "LegacyHostSettings." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let connection = try GitSSHConnection(destination: "legacy-fixture")
        let record = RegisteredSSHHost(id: RegisteredSSHHost.id(for: connection), name: "Legacy",
                                       connection: connection, snapshot: .init(), capturedAt: .distantPast)
        let host = try JSONSerialization.jsonObject(with: JSONEncoder().encode(record))
        let data = try JSONSerialization.data(withJSONObject: ["hosts": [host], "automaticallyRegister": false, "excluded": []])
        defaults.set(data, forKey: "OMG.SSH.Registry.v1")
        let registry = SSHHostRegistry(defaults: defaults, live: { [] })
        #expect(registry.host(record.id)?.autoInstallRuntime == nil)
        #expect(registry.host(record.id)?.autoInstallHooks == nil)
        registry.addConfigured(connection)
        #expect(registry.host(record.id)?.name == "Legacy")
        #expect(registry.host(record.id)?.autoInstallRuntime == nil)
        #expect(registry.host(record.id)?.autoInstallHooks == nil)
    }

    @Test func registrationIsExplicitOfflineAndRefreshPreservesHostChoices() async throws {
        let name = "NativeSettingsHosts." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let connection = try GitSSHConnection(destination: "build-host")
        let registry = SSHHostRegistry(defaults: defaults, live: { [connection] }, inventory: { _ in .init() })
        registry.reconcile()
        #expect(registry.hosts.isEmpty)
        let id = registry.addConfigured(connection, endpoint: "user@build-host:22", fromConfiguration: true)
        #expect(registry.hosts.count == 1)
        #expect(registry.host(id)?.capturedAt == .distantPast)
        #expect(registry.host(id)?.autoInstallRuntime == true)
        #expect(registry.host(id)?.autoInstallHooks == false)
        registry.configure(id, name: "Build server", runtime: false, hooks: true)
        await registry.register(connection, endpoint: "user@build-host:22", targetID: id)
        #expect(registry.host(id)?.name == "Build server")
        #expect(registry.host(id)?.autoInstallRuntime == false)
        #expect(registry.host(id)?.autoInstallHooks == true)
        let restored = SSHHostRegistry(defaults: defaults, live: { [] })
        #expect(restored.host(id)?.name == "Build server")
        #expect(restored.host(id)?.autoInstallRuntime == false)
        restored.unregister(id)
        #expect(restored.hosts.isEmpty)
    }

    @Test func remoteHostAndAgentPagesKeepTargetAndBackNavigation() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        let name = "NativeSettingsRoutes." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let registry = SSHHostRegistry(defaults: defaults, live: { [] })
        let id = registry.addConfigured(try GitSSHConnection(destination: "build-host"))
        let agents = AgentIntegrationManager(defaults: defaults, connectionTargets: { [] }, registry: registry)
        let controller = NativeSettingsController(settings: settings, initialSelection: .ssh, registry: registry, agents: agents)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(.init(width: 900, height: 680))
        defer { window.close() }
        controller.showHost(id)
        #expect(controller.isShowing("host:" + id))
        try capture(controller.view, name: "host-detail")
        controller.showAgents(target: id)
        #expect(controller.isShowing("agents:" + id))
        let back = try #require(descendants(controller.view).compactMap { $0 as? NSButton }.first { $0.accessibilityIdentifier() == "settings.back" })
        #expect(!descendants(controller.view).compactMap { $0 as? NSButton }
            .contains { $0.accessibilityLabel() == controller.text("Other Agents", "其他 Agent") })
        let table = try #require(descendants(controller.view).compactMap { $0 as? NSTableView }
            .first { $0.accessibilityIdentifier() == "settings.agents." + id })
        #expect(table.numberOfRows == SupportedAgent.allCases.count)
        table.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        table.sendAction(table.action, to: table.target)
        #expect(controller.routeID.hasPrefix("agent:" + id + ":"))
        back.performClick(nil)
        #expect(controller.isShowing("agents:" + id))
        back.performClick(nil)
        #expect(controller.isShowing("host:" + id))
        back.performClick(nil)
        #expect(controller.isShowing("ssh"))
        controller.select(.general)
        #expect(!controller.isShowing("agents:" + id))
    }

    @Test func tabsPageSeparatesTabsListFromInboxViewAndFlattensAllTabOptions() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = OhMyGhosttySettings(fileURL: directory.appendingPathComponent("settings.json"))
        settings.language = .simplifiedChinese
        let strings = SettingsStrings(language: .simplifiedChinese)
        let controller = NativeSettingsController(settings: settings, initialSelection: .tabs)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 680),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.close() }
        controller.view.layoutSubtreeIfNeeded()

        let labels = descendants(controller.view).compactMap { ($0 as? NSTextField)?.stringValue }
        for heading in [strings.layoutSection, strings.organizationSection, strings.inboxViewSection, strings.tabsDisplaySection] {
            #expect(labels.contains(heading), "missing \(heading)")
        }
        #expect(!descendants(controller.view).compactMap { $0 as? NSButton }.contains { $0.accessibilityLabel() == "更多标签选项" })

        let popups = descendants(controller.view).compactMap { $0 as? SettingsPopup }
        let inboxGrouping = try #require(popups.first { $0.accessibilityLabel() == strings.inboxGroupingLabel })
        let inboxOrdering = try #require(popups.first { $0.accessibilityLabel() == strings.inboxOrderingLabel })
        inboxGrouping.selectItem(at: 1) // .project
        inboxGrouping.sendAction(inboxGrouping.action, to: inboxGrouping.target)
        inboxOrdering.selectItem(at: 0) // .manual
        inboxOrdering.sendAction(inboxOrdering.action, to: inboxOrdering.target)
        #expect(settings.tabInboxGroupingMode == .project)
        #expect(settings.tabInboxOrderingMode == .manual)
        // Normal Tabs list settings stay independent of Inbox View settings.
        #expect(settings.groupingMode == .none)
        #expect(settings.orderingMode == .manual)
    }

    @Test func quickInputOpacityControlUpdatesPersistsAndResetsToDefault() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("settings.json")
        let settings = OhMyGhosttySettings(fileURL: url)
        settings.language = .english
        let controller = NativeSettingsController(settings: settings, initialSelection: .quickInput)
        _ = controller.view
        let form = try #require(controller.children.compactMap { $0 as? NativeSettingsForm }.first)
        let strings = SettingsStrings(language: .english)
        #expect(form.rowTitles.contains(strings.quickInputOpacityLabel))

        let controls = descendants(controller.view)
        let opacitySlider = try #require(controls.compactMap { $0 as? NSSlider }.first { $0.minValue == 5 })
        #expect(opacitySlider.doubleValue == 70)
        opacitySlider.doubleValue = 20
        opacitySlider.sendAction(opacitySlider.action, to: opacitySlider.target)
        #expect(settings.quickInputOpacity == 0.20)

        let restored = OhMyGhosttySettings(fileURL: url)
        #expect(restored.quickInputOpacity == 0.20)

        let rowControl = try #require(opacitySlider.superview?.superview)
        let resetButton = try #require(descendants(rowControl).compactMap { $0 as? SettingsActionButton }
            .first { $0.title == "Default" })
        resetButton.performClick(nil)
        #expect(settings.quickInputOpacity == 0.70)
        #expect(opacitySlider.doubleValue == 70)
    }

    @Test func settingsWindowDefaultsToGeneralAndResolvesContrastSafeThemePalettes() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let settings = OhMyGhosttySettings(fileURL: root.appendingPathComponent("settings.json"))
        let windowController = OhMyGhosttySettingsWindowController(settings: settings)
        defer { windowController.close() }
        let window = try #require(windowController.window)
        #expect(window.styleMask.contains(.fullSizeContentView))
        #expect(window.titleVisibility == .hidden)
        #expect(window.contentMinSize == NSSize(width: 760, height: 560))
        let rootController = try #require(window.contentViewController as? NativeSettingsController)
        #expect(rootController.selection == .general)
        rootController.view.layoutSubtreeIfNeeded()
        // Search field must clear traffic lights (>= 40pt from window top) right on initial window creation.
        let searchFrame = rootController.searchField.convert(rootController.searchField.bounds, to: rootController.view)
        let topClearance = rootController.view.bounds.maxY - searchFrame.maxY
        #expect(topClearance >= 40, "Expected >= 40pt traffic-light clearance, got \(topClearance)")

        let darkTerminal = OMGThemePalette(
            background: NSColor(srgbRed: 0.16, green: 0.17, blue: 0.20, alpha: 1),
            foreground: NSColor(srgbRed: 0.85, green: 0.87, blue: 0.90, alpha: 1)
        )
        settings.windowThemeOverride = .light
        let lightResolved = OhMyGhosttySettingsWindowController.resolvedPalette(
            for: settings,
            terminalPalette: darkTerminal,
            systemAppearance: try #require(NSAppearance(named: .darkAqua))
        )
        #expect(lightResolved.palette.colorScheme == .light)
        #expect(lightResolved.appearance?.name == .aqua)

        let lightTerminal = OMGThemePalette(
            background: NSColor(srgbRed: 0.98, green: 0.98, blue: 0.98, alpha: 1),
            foreground: NSColor(srgbRed: 0.12, green: 0.12, blue: 0.14, alpha: 1)
        )
        settings.windowThemeOverride = .dark
        let darkResolved = OhMyGhosttySettingsWindowController.resolvedPalette(
            for: settings,
            terminalPalette: lightTerminal,
            systemAppearance: try #require(NSAppearance(named: .aqua))
        )
        #expect(darkResolved.palette.colorScheme == .dark)
        #expect(darkResolved.appearance?.name == .darkAqua)
    }

    private func capture(_ view: NSView, name: String) throws {
        view.layoutSubtreeIfNeeded()
        let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let data = try #require(bitmap.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: "/tmp/omg-native-settings-\(name).png"))
    }
}
