import AppKit

enum SettingsSidebarItem: Equatable {
    case heading(OhMyGhosttySettingsTab.Group)
    case page(OhMyGhosttySettingsTab)

    static let items: [Self] = OhMyGhosttySettingsTab.Group.allCases.flatMap { group in
        [.heading(group)] + group.tabs.map(Self.page)
    }

    var tab: OhMyGhosttySettingsTab? {
        guard case let .page(tab) = self else { return nil }
        return tab
    }

    @MainActor
    func cell(strings: SettingsStrings) -> NSView {
        let cell = NSTableCellView()
        let label = NSTextField(labelWithString: "")
        label.lineBreakMode = .byTruncatingTail
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let stack = NSStackView()
        stack.spacing = 8
        stack.alignment = .centerY
        stack.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(stack)
        switch self {
        case let .heading(group):
            label.stringValue = group.title(strings)
            label.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .semibold)
            label.textColor = .secondaryLabelColor
            stack.bottomAnchor.constraint(equalTo: cell.bottomAnchor, constant: -4).isActive = true
        case let .page(tab):
            let icon = NSImageView()
            icon.image = NSImage(systemSymbolName: tab.systemImage, accessibilityDescription: nil)
            icon.contentTintColor = .secondaryLabelColor
            icon.setAccessibilityElement(false)
            stack.addArrangedSubview(icon)
            icon.widthAnchor.constraint(equalToConstant: 16).isActive = true
            icon.heightAnchor.constraint(equalToConstant: 16).isActive = true
            label.stringValue = strings.tabTitle(tab)
            label.font = .systemFont(ofSize: 13)
            cell.setAccessibilityIdentifier("settings.navigation." + tab.rawValue)
            stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor).isActive = true
        }
        cell.textField = label
        stack.addArrangedSubview(label)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -8)
        ])
        return cell
    }
}

final class SettingsSidebarScrollView: NSScrollView {
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        guard let table = documentView as? NSTableView, newSize.height > 0 else { return }
        let items = SettingsSidebarItem.items
        let headingSpace = CGFloat(OhMyGhosttySettingsTab.Group.allCases.count) * 4
        let rowHeight = min(32, max(27, floor((newSize.height + headingSpace) / CGFloat(items.count))))
        guard rowHeight != table.rowHeight else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            table.rowHeight = rowHeight
            table.noteHeightOfRows(withIndexesChanged: IndexSet(items.indices))
        }
    }
}

extension NativeSettingsController {
    func numberOfRows(in tableView: NSTableView) -> Int { SettingsSidebarItem.items.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        SettingsSidebarItem.items[row].cell(strings: strings)
    }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        tableView.rowHeight - (SettingsSidebarItem.items[row].tab == nil ? 4 : 0)
    }

    func tableView(_ tableView: NSTableView, isGroupRow row: Int) -> Bool {
        SettingsSidebarItem.items[row].tab == nil
    }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool {
        SettingsSidebarItem.items[row].tab != nil
    }
}
