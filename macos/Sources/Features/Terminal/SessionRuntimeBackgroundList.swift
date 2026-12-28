import AppKit

struct SessionRuntimeBackgroundRow: Equatable {
    let item: SessionRuntimeBackgroundItem
    let title: String
    let directory: String
    let shortID: String
    let status: String

    static func pendingSummary(
        deferred: [SessionRuntimeCloseRequest], closing: [SessionRuntimeCloseRequest],
        endpoint: SessionRuntimeDescriptor?, strings: SessionRuntimeLibraryStrings
    ) -> String {
        func matching(_ requests: [SessionRuntimeCloseRequest]) -> Set<UUID> {
            Set(requests.compactMap { request in
                if let endpoint, !endpoint.isLocal {
                    return request.descriptor.identity == endpoint.identity ? request.pane : nil
                }
                return request.descriptor.isLocal ? request.pane : nil
            })
        }
        let ending = matching(closing)
        let held = matching(deferred).subtracting(ending)
        var parts: [String] = []
        if !held.isEmpty { parts.append(strings.t("Held for Undo: \(held.count)", "撤销暂留：\(held.count)")) }
        if !ending.isEmpty { parts.append(strings.t("Ending: \(ending.count)", "正在结束：\(ending.count)")) }
        return parts.joined(separator: "  ·  ")
    }

    static func header(_ items: [SessionRuntimeBackgroundItem], strings: SessionRuntimeLibraryStrings) -> String {
        guard !items.isEmpty else { return strings.t("Background Sessions", "后台会话") }
        let running = items.filter(\.isRunning).count
        let paused = items.filter(\.isPaused).count
        let starting = items.count - running - paused
        var labels = [strings.t("Background", "后台会话")]
        if running > 0 { labels.append(strings.t("\(running) running", "\(running) 个运行中")) }
        if paused > 0 { labels.append(strings.t("\(paused) paused", "\(paused) 个已暂停")) }
        if starting > 0 { labels.append(strings.t("\(starting) starting", "\(starting) 个启动中")) }
        return labels.joined(separator: " · ")
    }

    static func rows(
        for items: [SessionRuntimeBackgroundItem], strings: SessionRuntimeLibraryStrings,
        home: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> [Self] {
        var counts: [String: Int] = [:]
        let names = items.map { item -> (title: String, directory: String) in
            var directory = item.workingDirectory ?? ""
            if item.descriptor.isLocal && item.session.ssh?.remoteCwd == nil {
                if directory == home {
                    directory = "~"
                } else if directory.hasPrefix(home + "/") {
                    directory = "~" + directory.dropFirst(home.count)
                }
            }
            var parts: [String] = []
            if let agent = item.agent, agent != "terminal", !agent.isEmpty {
                parts.append(SupportedAgent(rawValue: agent)?.displayName ?? agent.capitalized)
            }
            if let destination = item.sshDestination, !destination.isEmpty { parts.append("SSH · \(destination)") }
            if directory != "~", !directory.isEmpty {
                parts.append((directory as NSString).lastPathComponent)
            }
            let title = parts.isEmpty ? strings.t("Terminal", "终端") : parts.joined(separator: " · ")
            counts[title, default: 0] += 1
            return (title, directory)
        }
        return zip(items, names).map { item, name in
            let ambiguous = name.directory.isEmpty || name.directory == "~" || counts[name.title, default: 0] > 1
            let status = item.isPaused ? strings.t("Paused", "已暂停") : item.isRunning ? strings.running : strings.starting
            return Self(
                item: item,
                title: name.title,
                directory: name.directory.isEmpty ? strings.t("Unknown directory", "目录未知") : name.directory,
                shortID: ambiguous ? String(item.session.id.prefix(8)) : "",
                status: item.isMobileCreated ? strings.t("Mobile · ", "移动端 · ") + status : status
            )
        }
    }
}

@MainActor
final class SessionRuntimeBackgroundList: NSTableView, NSTableViewDelegate, NSTableViewDataSource {
    private lazy var hover = NativeTableHover(table: self)
    private var rows: [SessionRuntimeBackgroundRow] = []
    private var strings = SessionRuntimeLibraryStrings(language: .system)
    var onOpen: ((SessionRuntimeBackgroundItem) -> Void)?
    var onClose: ((SessionRuntimeBackgroundItem) -> Void)?
    var onDismiss: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        let column = NSTableColumn(identifier: .init("background.sessions"))
        column.resizingMask = .autoresizingMask
        addTableColumn(column)
        columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        headerView = nil
        rowHeight = 48
        intercellSpacing = .zero
        style = .plain
        usesAutomaticRowHeights = false
        backgroundColor = .clear
        focusRingType = .none
        dataSource = self
        delegate = self
        target = self
        action = #selector(openClickedRow)
        setAccessibilityIdentifier("background.sessions.list")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func updateTrackingAreas() { super.updateTrackingAreas(); hover.update() }
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); hover.update() }
    override func viewDidHide() { super.viewDidHide(); hover.clear() }
    override func viewDidUnhide() { super.viewDidUnhide(); hover.didUnhide() }

    func update(_ items: [SessionRuntimeBackgroundItem], strings: SessionRuntimeLibraryStrings) {
        let next = SessionRuntimeBackgroundRow.rows(for: items, strings: strings)
        guard self.strings != strings || rows != next else { return }
        let previous = rows
        let languageChanged = self.strings != strings
        self.strings = strings
        rows = next
        if previous.map(\.item.id) == next.map(\.item.id) {
            let changed = IndexSet(next.indices.filter { languageChanged || previous[$0] != next[$0] })
            reloadData(forRowIndexes: changed, columnIndexes: [0])
        } else {
            let selectedID = previous.indices.contains(selectedRow) ? previous[selectedRow].item.id : nil
            let origin = visibleRect.origin
            let anchor = row(at: origin)
            let anchorID = previous.indices.contains(anchor) && origin.y > 0 ? previous[anchor].item.id : nil
            let offset = origin.y - CGFloat(max(anchor, 0)) * rowHeight
            reloadData()
            if let selectedID, let index = next.firstIndex(where: { $0.item.id == selectedID }) {
                selectRowIndexes([index], byExtendingSelection: false)
            } else {
                deselectAll(nil)
            }
            if let anchorID, let index = next.firstIndex(where: { $0.item.id == anchorID }) {
                scroll(NSPoint(x: 0, y: rect(ofRow: index).minY + offset))
            } else if origin.y > 0 {
                scroll(.zero)
            }
        }
        hover.update()
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        SessionLibrarySelectionRowView(isEndpointList: true)
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard rows.indices.contains(row) else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("background.session.row")
        let cell = makeView(withIdentifier: identifier, owner: self) as? BackgroundSessionCell ?? BackgroundSessionCell()
        cell.identifier = identifier
        cell.configure(rows[row], strings: strings)
        cell.onClose = { [weak self] item in self?.onClose?(item) }
        return cell
    }

    @objc private func openClickedRow() {
        guard rows.indices.contains(clickedRow) else { return }
        onOpen?(rows[clickedRow].item)
    }

    override func keyDown(with event: NSEvent) {
        if event.modifierFlags.isDisjoint(with: [.command, .option, .control, .shift]) {
            switch event.keyCode {
            case 36, 76:
                if rows.indices.contains(selectedRow) { onOpen?(rows[selectedRow].item) }
                return
            case 53:
                onDismiss?()
                return
            default: break
            }
        }
        super.keyDown(with: event)
    }
}

@MainActor
private final class BackgroundSessionCell: NSTableCellView, OMGNativeThemeApplying {
    private let icon = NSImageView()
    private let heading = NSTextField(labelWithString: "")
    private let shortID = NSTextField(labelWithString: "")
    private let directory = NSTextField(labelWithString: "")
    private let status = NSTextField(labelWithString: "")
    private let started = NSTextField(labelWithString: "")
    private let closeButton = NativeActionControl()
    private var isPaused = false
    var onClose: ((SessionRuntimeBackgroundItem) -> Void)?
    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        heading.font = .systemFont(ofSize: 12.5, weight: .medium)
        shortID.font = .monospacedSystemFont(ofSize: 10.5, weight: .regular)
        directory.font = .systemFont(ofSize: 11)
        status.font = .systemFont(ofSize: 10.5, weight: .medium)
        started.font = .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
        status.alignment = .right
        started.alignment = .right
        heading.lineBreakMode = .byTruncatingMiddle
        directory.lineBreakMode = .byTruncatingMiddle
        closeButton.restingSymbolAlpha = 0.55
        for child in [icon, heading, shortID, directory, status, started, closeButton] { addSubview(child) }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configure(_ row: SessionRuntimeBackgroundRow, strings: SessionRuntimeLibraryStrings) {
        let item = row.item
        isPaused = item.isPaused
        let symbol = isPaused ? "play.circle" : (item.agent != nil && item.agent != "terminal" ? "sparkles" : "terminal")
        icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 13, weight: .medium))
        heading.stringValue = row.title
        shortID.stringValue = row.shortID
        directory.stringValue = row.directory
        status.stringValue = row.status
        let date = Date(timeIntervalSince1970: TimeInterval(item.session.createdAt))
        let today = Calendar.current.isDateInToday(date)
        started.stringValue = date.formatted(date: today ? .omitted : .numeric, time: today ? .standard : .shortened)
        let action = isPaused ? strings.t("Restore Session", "恢复会话") : strings.openExisting
        toolTip = [action, row.title, item.workingDirectory, date.formatted(), item.session.id]
            .compactMap { $0 }.joined(separator: "\n")
        setAccessibilityLabel([row.title, row.shortID, row.directory, row.status, started.stringValue].joined(separator: " "))
        closeButton.configure(
            title: "", symbol: "xmark", help: isPaused ? strings.t("Remove Session…", "移除会话…") : strings.endSession,
            enabled: true, style: .plain, identifier: "background.session.close.\(item.session.id)"
        )
        closeButton.onPress = { [weak self] in self?.onClose?(item) }
        applyTheme(.resolve(for: self))
        needsLayout = true
    }

    override func layout() {
        super.layout()
        icon.frame = NSRect(x: 10, y: 15, width: 18, height: 18)
        closeButton.frame = NSRect(x: bounds.maxX - 30, y: 12, width: 24, height: 24)
        let trailing = closeButton.frame.minX - 6
        let statusWidth = ceil(status.intrinsicContentSize.width) + 4
        let timeWidth = ceil(started.intrinsicContentSize.width) + 4
        status.frame = NSRect(x: trailing - statusWidth, y: 8, width: statusWidth, height: 15)
        started.frame = NSRect(x: trailing - timeWidth, y: 25, width: timeWidth, height: 15)
        let idWidth = shortID.stringValue.isEmpty ? 0 : ceil(shortID.intrinsicContentSize.width) + 4
        let available = max(0, status.frame.minX - 44 - (idWidth > 0 ? idWidth + 6 : 0))
        let titleWidth = min(available, ceil(heading.intrinsicContentSize.width) + 5)
        heading.frame = NSRect(x: 36, y: 7, width: titleWidth, height: 17)
        shortID.frame = NSRect(x: heading.frame.maxX + 3, y: 9, width: idWidth, height: 15)
        directory.frame = NSRect(x: 36, y: 25, width: max(0, started.frame.minX - 44), height: 15)
    }

    func applyTheme(_ theme: OMGNativeTheme) {
        icon.contentTintColor = isPaused ? theme.accent : theme.foreground
        heading.textColor = theme.foreground
        for label in [shortID, directory, status, started] { label.textColor = theme.secondary }
        closeButton.applyTheme(theme)
    }
}
