import AppKit
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct TerminalWorkspaceAppearanceTests {
    private func find<T: NSView>(_ type: T.Type, in view: NSView) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { find(type, in: $0) }
    }

    @Test(arguments: [1, 8])
    func deletePromptFitsBothWorkspaceNamesAndTheSessionConsequence(repetitions: Int) async throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        let destination = repetitions == 1 ? "Personal" : String(repeating: "目标工作区", count: repetitions)
        fixture.store.update(id: fixture.controller.workspaceID, name: destination, symbol: "house", color: "blue")
        let source = repetitions == 1 ? "Project 8" : String(repeating: "待删除项目", count: repetitions)
        let id = try #require(fixture.store.create(name: source, symbol: "folder", color: "blue"))
        let tab = UUID()
        fixture.store.rememberGroup(window: UUID(), workspace: id,
                                    group: .init(id: UUID(), tabs: [tab], selected: tab, scrollOffset: 0))
        let picker = TerminalWorkspacePickerController(model: fixture.model)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 360, height: 500),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        fixture.model.beginDelete(id)
        try await Task.sleep(for: .milliseconds(50))
        let size = picker.fittingSize(proposedWidth: nil)
        window.setContentSize(size)
        picker.view.layoutSubtreeIfNeeded()
        let fields = find(NSTextField.self, in: picker.view)
        for name in [source, destination] {
            let field = try #require(fields.first { $0.stringValue.contains(name) })
            let frame = field.convert(field.bounds, to: picker.view)
            let measured = field.attributedStringValue.boundingRect(
                with: .init(width: field.bounds.width, height: 1000),
                options: [.usesLineFragmentOrigin, .usesFontLeading])
            #expect(frame.width >= 280, "Actual field \(frame) in panel \(size)")
            #expect(frame.height + 1 >= measured.height)
            #expect(picker.view.bounds.contains(frame))
        }
        #expect(size.width == 360 && size.height <= 280)
        if FileManager.default.fileExists(atPath: "/tmp/omg-unified-theme-preview") {
            let bitmap = try #require(picker.view.bitmapImageRepForCachingDisplay(in: picker.view.bounds))
            picker.view.cacheDisplay(in: picker.view.bounds, to: bitmap)
            let image = try #require(bitmap.representation(using: .png, properties: [:]))
            try image.write(to: URL(fileURLWithPath: "/tmp/omg-workspace-confirm-\(repetitions).png"))
        }
    }

    @Test func pickerStartsAndReturnsOnTheCurrentWorkspace() throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        let target = try #require(fixture.coordinator.createWorkspace(
            name: "Work", symbol: "briefcase", color: "blue", from: fixture.controller
        ))
        #expect(fixture.coordinator.previousWorkspaceID(in: target) == fixture.store.defaultID)
        let model = TerminalWorkspacePickerModel(controller: target, dismiss: { $0() }, reopen: {})
        #expect(model.selectedID == target.workspaceID)
        model.step(1)
        #expect(model.selectedID != target.workspaceID)
        model.reset()
        #expect(model.selectedID == target.workspaceID)
        model.beginMove()
        #expect(model.selectedID != target.workspaceID)
        model.back()
        #expect(model.selectedID == target.workspaceID)

        let picker = TerminalWorkspacePickerController(model: model)
        let window = NSWindow(contentRect: .init(origin: .zero, size: picker.fittingSize(proposedWidth: nil)),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        picker.view.layoutSubtreeIfNeeded()
        let table = try #require(find(NSTableView.self, in: picker.view).first)
        let selected = try #require(model.filtered.firstIndex { $0.id == model.currentID })
        #expect(table.selectedRow == selected)
    }

    @Test func switcherFitsItsRowsAndDoesNotJumpWhileSearching() throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        let model = fixture.model
        let picker = TerminalWorkspacePickerController(model: model)
        let window = NSWindow(contentRect: .init(origin: .zero, size: picker.fittingSize(proposedWidth: nil)),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        let table = try #require(find(NSTableView.self, in: picker.view).first)
        let scroll = try #require(table.enclosingScrollView)
        let empty = try #require(find(NSTextField.self, in: picker.view).first {
            $0.accessibilityIdentifier() == "workspace.empty"
        })
        func refresh() {
            picker.update(model: model)
            window.setContentSize(picker.preferredContentSize)
            picker.view.layoutSubtreeIfNeeded()
        }
        refresh()
        #expect(picker.preferredContentSize == NSSize(width: 360, height: 180))
        #expect(table.numberOfRows == 1)
        #expect(scroll.contentSize.height >= table.rowHeight)
        #expect(scroll.contentSize.height < table.rowHeight + 8)
        #expect(find(NSButton.self, in: picker.view).allSatisfy {
            $0.accessibilityIdentifier() != "workspace.move" || $0.isHiddenOrHasHiddenAncestor
        })
        let destination = try #require(fixture.store.create(name: "Project", symbol: "house", color: "blue"))
        refresh()
        let twoRows = picker.preferredContentSize
        #expect(twoRows == NSSize(width: 360, height: 284))
        #expect(scroll.contentSize.height >= table.rowHeight * 2)
        #expect(find(NSButton.self, in: picker.view).contains {
            $0.accessibilityIdentifier() == "workspace.move" && !$0.isHiddenOrHasHiddenAncestor
        })
        model.query = "Missing"
        refresh()
        #expect(picker.preferredContentSize == twoRows)
        #expect(table.numberOfRows == 0)
        #expect(!empty.isHidden)
        #expect(abs(empty.convert(empty.bounds, to: scroll).midY - scroll.bounds.midY) < 1)
        model.query = "Pro"
        model.selectedID = destination
        refresh()
        #expect(picker.preferredContentSize == twoRows)
        #expect(empty.isHidden && table.numberOfRows == 1 && table.selectedRow == 0)
        model.reset()
        for index in 1...8 {
            _ = fixture.store.create(name: "Project \(index)", symbol: "house", color: "blue")
        }
        refresh()
        #expect(picker.preferredContentSize == NSSize(width: 360, height: 500))
        #expect(table.numberOfRows == 10)
        #expect(scroll.contentSize.height >= table.rowHeight * 6)
    }

    @Test func pickerMovesOnlyThePageWhenNavigatingToAndFromDetails() throws {
        final class Window: NSWindow {
            var exposed = true
            override var isVisible: Bool { exposed }
        }
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        let model = fixture.model
        let picker = TerminalWorkspacePickerController(model: model)
        let window = Window(contentRect: .init(origin: .zero, size: picker.fittingSize(proposedWidth: nil)),
                            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        let stack = try #require(find(NSStackView.self, in: picker.view).first)
        let page = try #require(stack.arrangedSubviews.first { $0.accessibilityIdentifier() == "workspace.page.switcher" })
        let key = "omg.workspace.page"
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        func checkTransition(forward: Bool) throws {
            let transition = page.layer?.animation(forKey: key) as? CAAnimationGroup
            #expect((transition != nil) == !reduce)
            #expect(stack.layer?.animation(forKey: key) == nil)
            guard let transition else { return }
            let slide = try #require(transition.animations?.compactMap { $0 as? CABasicAnimation }
                .first { $0.keyPath == "transform.translation.x" })
            let offset = try #require(slide.fromValue as? NSNumber)
            #expect(forward ? offset.doubleValue > 0 : offset.doubleValue < 0)
            #expect(transition.duration == TerminalChromeMotion.selectionDuration)
        }
        #expect(page.layer?.animation(forKey: key) == nil)
        model.beginCreate()
        picker.update(model: model)
        #expect(page.accessibilityIdentifier() == "workspace.page.create")
        try checkTransition(forward: true)
        page.layer?.removeAnimation(forKey: key)
        model.name = "Work"
        picker.update(model: model)
        #expect(page.layer?.animation(forKey: key) == nil)
        model.back()
        picker.update(model: model)
        try checkTransition(forward: false)
        model.beginMove()
        picker.update(model: model)
        #expect(page.layer?.animation(forKey: key) == nil)
        model.back()
        picker.update(model: model)
        model.query = "Personal"
        picker.update(model: model)
        #expect(page.layer?.animation(forKey: key) == nil)
        window.exposed = false
        model.beginEdit(fixture.controller.workspaceID)
        picker.update(model: model)
        #expect(page.layer?.animation(forKey: key) == nil)
    }

    @Test func movePageKeepsSearchAtTheSamePosition() async throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        _ = try #require(fixture.store.create(name: "Work", symbol: "house", color: "blue"))
        let picker = TerminalWorkspacePickerController(model: fixture.model)
        let window = NSWindow(contentRect: .init(origin: .zero, size: picker.fittingSize(proposedWidth: nil)),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        picker.view.layoutSubtreeIfNeeded()
        let search = try #require(find(NSSearchField.self, in: picker.view).first)
        func searchFrameFromTop() -> NSRect {
            let frame = search.convert(search.bounds, to: picker.view)
            return NSRect(x: frame.minX, y: picker.view.bounds.maxY - frame.maxY, width: frame.width, height: frame.height)
        }
        let before = searchFrameFromTop()
        fixture.model.beginMove()
        try await Task.sleep(for: .milliseconds(50))
        window.setContentSize(picker.preferredContentSize)
        picker.view.layoutSubtreeIfNeeded()
        #expect(searchFrameFromTop() == before)
        #expect(picker.preferredContentSize == NSSize(width: 360, height: 180))
    }

    @Test func rowActionsAlignAtTheTrailingEdgeAndHoverDoesNotSelect() throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        _ = fixture.store.create(name: "Short", symbol: "briefcase", color: "blue")
        _ = fixture.store.create(name: String(repeating: "Long title ", count: 3), symbol: "house", color: "mint")
        let picker = TerminalWorkspacePickerController(model: fixture.model)
        let window = NSWindow(contentRect: .init(origin: .zero, size: picker.fittingSize(proposedWidth: nil)),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        picker.view.layoutSubtreeIfNeeded()
        let table = try #require(find(NSTableView.self, in: picker.view).first)
        for index in 0..<table.numberOfRows {
            let cell = try #require(table.view(atColumn: 0, row: index, makeIfNecessary: true))
            cell.layoutSubtreeIfNeeded()
            let buttons = find(NSButton.self, in: cell)
            let delete = try #require(buttons.first { $0.accessibilityIdentifier().hasPrefix("workspace.delete.") })
            let edit = try #require(buttons.first { $0.accessibilityIdentifier().hasPrefix("workspace.edit.") })
            #expect(abs(cell.bounds.maxX - delete.convert(delete.bounds, to: cell).maxX - 6) < 1)
            #expect(abs(edit.convert(edit.bounds, to: cell).maxX + 4 - delete.convert(delete.bounds, to: cell).minX) < 1)
            #expect(delete.title.isEmpty && edit.title.isEmpty)
            let row = try #require(table.rowView(atRow: index, makeIfNecessary: true) as? TerminalWorkspaceSelectionRow)
            let selected = fixture.model.selectedID
            row.isHovered = true
            #expect(row.isHovered)
            #expect(fixture.model.selectedID == selected)
            row.isHovered = false
            #expect(!row.isHovered)
        }
        let nativeTable = try #require(table as? TerminalWorkspaceTableView)
        let selected = fixture.model.selectedID
        for hovered in [0, 1, 2, -1] {
            nativeTable.setHoveredRow(hovered)
            for index in 0..<table.numberOfRows {
                let row = try #require(table.rowView(atRow: index, makeIfNecessary: true) as? TerminalWorkspaceSelectionRow)
                #expect(row.isHovered == (index == hovered))
            }
            #expect(fixture.model.selectedID == selected)
        }
        let move = try #require(find(NativeActionControl.self, in: picker.view).first {
            $0.accessibilityIdentifier() == "workspace.move"
        })
        #expect(move.controlStyle == .plain)
    }

    @Test func editorActionsStayAtBottomAndHeaderHasNoDefaultTitleOrReservedDotSpace() async throws {
        let fixture = try TerminalWorkspaceManagementTests.Fixture()
        defer { fixture.close() }
        let trigger = TerminalWorkspaceHeaderButton()
        func configure(_ attention: Bool) {
            trigger.configure(.init(name: "Work", symbol: "house", tint: .systemBlue,
                                    needsAttention: attention, isPresented: false, shortcut: ""),
                              controller: fixture.controller, activate: {})
        }
        configure(false)
        let normalWidth = trigger.fittingSize(proposedWidth: nil).width
        configure(true)
        #expect(trigger.fittingSize(proposedWidth: nil).width == normalWidth + 12)
        configure(false)
        #expect(trigger.fittingSize(proposedWidth: 80).width == 80)
        #expect(normalWidth < 100)

        let picker = TerminalWorkspacePickerController(model: fixture.model)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 360, height: 500),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = picker
        defer { window.contentViewController = nil; window.close() }
        for editing in [false, true] {
            if editing { fixture.model.beginEdit(fixture.controller.workspaceID) } else { fixture.model.beginCreate() }
            try await Task.sleep(for: .milliseconds(50))
            window.setContentSize(picker.fittingSize(proposedWidth: nil))
            #expect(picker.fittingSize(proposedWidth: nil) == NSSize(width: 360, height: 500))
            picker.view.layoutSubtreeIfNeeded()
            let buttons = find(NSButton.self, in: picker.view)
            let back = try #require(buttons.first { $0.accessibilityIdentifier() == "workspace.back" })
            #expect(back.title.isEmpty)
            #expect(back.bounds.width == 28)
            let save = try #require(buttons.first { $0.accessibilityIdentifier() == "workspace.save" })
            let rect = save.convert(save.bounds, to: picker.view)
            #expect(abs(rect.minY - 14) < 2)
            #expect(abs(rect.maxX - (picker.view.bounds.maxX - 16)) < 2)
            #expect(find(OMGNativeTextField.self, in: picker.view).count == 1)
            let symbols = buttons.filter { $0.identifier?.rawValue.hasPrefix("symbol.") == true }
            #expect(symbols.count == 40)
            #expect(symbols.filter { $0.state == .on }.count == 1)
            #expect(symbols.allSatisfy { $0 is NativeActionControl })
            let selectedSymbol = try #require(symbols.first { $0.state == .on } as? NativeActionControl)
            #expect(selectedSymbol.isMenuOpen)
            let surface = try #require(picker.view as? OMGNativeSurfaceView)
            for (name, theme) in [
                ("dark", OMGNativeTheme(background: NSColor(srgbRed: 0.12, green: 0.12, blue: 0.19, alpha: 1),
                                        foreground: NSColor(white: 0.85, alpha: 1))),
                ("light", OMGNativeTheme(background: NSColor(white: 0.96, alpha: 1),
                                         foreground: NSColor(white: 0.15, alpha: 1))),
            ] {
                surface.applyTheme(theme)
                surface.updateLayer()
                let bitmap = try #require(surface.bitmapImageRepForCachingDisplay(in: surface.bounds))
                surface.effectiveAppearance.performAsCurrentDrawingAppearance {
                    surface.cacheDisplay(in: surface.bounds, to: bitmap)
                }
                try #require(bitmap.representation(using: .png, properties: [:]))
                    .write(to: URL(fileURLWithPath: "/tmp/omg-workspace-\(editing ? "edit" : "create")-\(name).png"))
            }
        }

        let deletable = try #require(fixture.store.create(name: "test", symbol: "folder", color: "blue"))
        fixture.model.beginDelete(deletable)
        try await Task.sleep(for: .milliseconds(50))
        let deleteSize = picker.fittingSize(proposedWidth: nil)
        #expect(deleteSize.width == 360)
        #expect(deleteSize.height >= 188 && deleteSize.height <= 240)
        #expect(picker.preferredContentSize == deleteSize)
        window.setContentSize(deleteSize)
        picker.view.layoutSubtreeIfNeeded()

        let confirmDelete = try #require(find(NativeActionControl.self, in: picker.view).first {
            $0.accessibilityIdentifier() == "workspace.confirm-delete"
        })
        let cancelDelete = try #require(find(NativeActionControl.self, in: picker.view).first {
            $0.title == WorkspaceL10n.text("Cancel", "取消")
        })
        #expect(confirmDelete.controlStyle == .destructive)
        let confirmRect = confirmDelete.convert(confirmDelete.bounds, to: picker.view)
        let cancelRect = cancelDelete.convert(cancelDelete.bounds, to: picker.view)
        #expect(abs(confirmRect.minY - 14) < 2)
        #expect(abs(cancelRect.minY - 14) < 2)
        #expect(abs(confirmRect.maxX - (picker.view.bounds.maxX - 16)) < 2)
        #expect(abs((confirmRect.minX - cancelRect.maxX) - 8) < 2)

        fixture.model.back()
        try await Task.sleep(for: .milliseconds(50))
        #expect(picker.preferredContentSize == NSSize(width: 360, height: 284))
    }
}
