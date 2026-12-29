import AppKit

@MainActor
final class SettingsResultsController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    private let strings: SettingsStrings
    private let index: SettingsSearchIndex
    private let table = NSTableView()
    private let scroll = NSScrollView()
    private let empty = NSStackView()
    private let hint = NSTextField(labelWithString: "")
    private(set) var results: [SettingsSearchEntry] = []
    var onOpen: ((SettingsSearchEntry) -> Void)?
    var onClear: (() -> Void)?

    init(strings: SettingsStrings, index: SettingsSearchIndex) {
        self.strings = strings
        self.index = index
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func loadView() {
        view = NSView()
        table.headerView = nil
        table.style = .plain
        table.backgroundColor = .clear
        table.rowHeight = 52
        table.intercellSpacing = .zero
        table.addTableColumn(NSTableColumn(identifier: .init("result")))
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.action = #selector(clicked)
        table.setAccessibilityLabel(strings.settingsResults)
        table.setAccessibilityIdentifier("settings.results")
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = table

        let title = NSTextField(labelWithString: strings.settingsNoResults)
        title.font = .systemFont(ofSize: 14, weight: .semibold)
        let detail = NSTextField(wrappingLabelWithString: strings.t(
            "Try a shorter phrase or a setting key, like tabs.sidebarWidth.",
            "试试更短的关键词，或输入配置项名称，如 tabs.sidebarWidth。"
        ))
        detail.alignment = .center
        detail.textColor = .secondaryLabelColor
        detail.preferredMaxLayoutWidth = 360
        let clear = SettingsActionButton(strings.clearSettingsSearch) { [weak self] in self?.onClear?() }
        clear.setAccessibilityIdentifier("settings.search.clear")
        empty.orientation = .vertical
        empty.alignment = .centerX
        empty.spacing = 8
        empty.addArrangedSubview(title)
        empty.addArrangedSubview(detail)
        empty.setCustomSpacing(16, after: detail)
        empty.addArrangedSubview(clear)
        hint.textColor = .secondaryLabelColor
        hint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        hint.stringValue = strings.t("↑ ↓ to select     Return to open     Esc to clear", "↑ ↓ 选择     回车打开     Esc 清空")
        for child in [hint, scroll, empty] {
            child.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(child)
        }
        let insets = SettingsFormStyle.pageInsets
        SettingsFormStyle.constrainPageWidth(scroll, in: view, bleed: 2)
        NSLayoutConstraint.activate([
            hint.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: insets.left),
            hint.topAnchor.constraint(equalTo: view.topAnchor, constant: 4),
            scroll.topAnchor.constraint(equalTo: hint.bottomAnchor, constant: 12),
            scroll.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -12),
            empty.centerXAnchor.constraint(equalTo: scroll.centerXAnchor),
            empty.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -32),
            empty.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -56)
        ])
    }

    func update(_ query: String) {
        _ = view
        results = index.results(for: query)
        table.reloadData()
        empty.isHidden = !results.isEmpty
        hint.isHidden = results.isEmpty
        scroll.isHidden = results.isEmpty
        if !results.isEmpty { select(0) }
    }

    func move(by offset: Int) {
        guard !results.isEmpty else { return }
        select(min(max(table.selectedRow + offset, 0), results.count - 1))
    }

    private func select(_ row: Int) {
        table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        table.scrollRowToVisible(row)
    }

    func openSelected() {
        guard results.indices.contains(table.selectedRow) else { return }
        onOpen?(results[table.selectedRow])
    }

    @objc private func clicked() {
        guard results.indices.contains(table.clickedRow) else { return }
        onOpen?(results[table.clickedRow])
    }

    func numberOfRows(in tableView: NSTableView) -> Int { results.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        SettingsNavigationRow()
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let entry = results[row]
        let cell = NSTableCellView()
        let label = NSTextField(labelWithString: entry.title)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        let category = strings.tabTitle(entry.tab)
        let group = entry.section.flatMap { $0 != category && $0 != entry.title ? $0 : nil }
        let path = NSTextField(labelWithString: category + (group.map { " › " + $0 } ?? ""))
        path.font = .systemFont(ofSize: 12)
        path.textColor = .secondaryLabelColor
        let labels = NSStackView(views: [label, path])
        labels.orientation = .vertical
        labels.alignment = .leading
        labels.spacing = 2
        let arrow = NSImageView()
        arrow.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)
        arrow.contentTintColor = .secondaryLabelColor
        arrow.setAccessibilityElement(false)
        let stack = NSStackView(views: [labels, NSView(), arrow])
        stack.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(stack)
        cell.textField = label
        cell.setAccessibilityLabel(entry.title + ", " + path.stringValue)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: SettingsFormStyle.inset + 2),
            stack.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -SettingsFormStyle.inset - 2),
            stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor)
        ])
        return cell
    }
}
