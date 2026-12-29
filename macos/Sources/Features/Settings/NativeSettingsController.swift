import AppKit
import Combine
import GhosttyKit

@MainActor
final class NativeSettingsController: NSViewController, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate {
    let settings: OhMyGhosttySettings
    let registry: SSHHostRegistry
    let agents: AgentIntegrationManager
    let mobileAccessController: MobileAccessController
    var mobileDeviceProvisioner: MobileDeviceProvisioner = .shared
    let doctor: OMGDoctorService
    /// Seams of the AI page: where API keys are kept, how API connections are called
    /// and how the models of installed agents are discovered.
    var aiCredentials: AICredentialStore = .shared
    var aiHTTPClient = AIHTTPClient()
    var aiAgentCatalog: AIAgentModelCatalog = .shared
    /// Active modal sheet controller (also accessible in headless unit tests).
    var activeModalSheet: GitCommitSettingsPanelController?
    var hostChoices: @Sendable () async -> [SSHRegistrationChoice] = { await SSHConfigurationCatalog.choices(live: []) }
    private(set) var selection: OhMyGhosttySettingsTab
    private let sidebar = NSTableView()
    private let sidebarSurface = NativeSettingsCanvas()
    private let sidebarDivider = NSBox()
    private var searchTopConstraint: NSLayoutConstraint?
    private var headerTopConstraint: NSLayoutConstraint?
    private var palette: OMGThemePalette?
    var currentPalette: OMGThemePalette? { palette }
    private let search = NSSearchField()
    var searchField: NSSearchField { search }
    private let titleLabel = NSTextField(labelWithString: "")
    private let content = NSView()
    private let jump = NSPopUpButton(frame: .zero, pullsDown: true)
    private let back = SettingsActionButton("") {}
    private var page: NSViewController?
    private var subscriptions = Set<AnyCancellable>()
    private var history: [() -> Void] = []
    private var searchIndex: SettingsSearchIndex?
    private var positions: [OhMyGhosttySettingsTab: NSPoint] = [:]
    private var language: OhMyGhosttyLanguage
    private var selecting = false
    private var lastHosts: [String] = []
    private(set) var routeID = ""
    var strings: SettingsStrings { .init(language: settings.language) }
    func text(_ en: String, _ zh: String) -> String { strings.t(en, zh) }

    init(settings: OhMyGhosttySettings, initialSelection: OhMyGhosttySettingsTab,
         registry: SSHHostRegistry = .shared, agents: AgentIntegrationManager = .shared,
         mobileAccessController: MobileAccessController = .shared,
         doctor: OMGDoctorService = .shared) {
        self.settings = settings
        self.selection = initialSelection
        self.registry = registry
        self.agents = agents
        self.mobileAccessController = mobileAccessController
        self.doctor = doctor
        language = settings.language
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func isShowing(_ route: String) -> Bool { routeID == route }

    override func loadView() {
        let rootCanvas = NativeSettingsCanvas()
        rootCanvas.onWindowDidChange = { [weak self] in self?.updateChromeInsets() }
        view = rootCanvas
        let side = sidebarSurface
        search.placeholderString = strings.settingsSearch
        search.setAccessibilityIdentifier("settings.search")
        search.setAccessibilityLabel(strings.settingsSearch)
        search.toolTip = strings.settingsSearch + " (⌘F)"
        search.delegate = self
        search.sendsSearchStringImmediately = true
        sidebar.headerView = nil
        sidebar.style = .plain
        sidebar.intercellSpacing = .zero
        sidebar.rowHeight = 32
        sidebar.floatsGroupRows = false
        sidebar.backgroundColor = .clear
        sidebar.addTableColumn(NSTableColumn(identifier: .init("category")))
        sidebar.dataSource = self
        sidebar.delegate = self
        sidebar.target = self
        sidebar.action = #selector(reopenCategory)
        sidebar.setAccessibilityIdentifier("settings.navigation")
        sidebar.setAccessibilityLabel(strings.windowTitle)
        let scroll = SettingsSidebarScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.documentView = sidebar
        side.addSubview(search)
        side.addSubview(scroll)
        sidebarDivider.boxType = .custom
        sidebarDivider.borderWidth = 0
        sidebarDivider.fillColor = NSColor.labelColor.withAlphaComponent(0.10)
        view.addSubview(side)
        view.addSubview(sidebarDivider)
        titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        content.wantsLayer = true
        back.image = NSImage(systemSymbolName: "chevron.left", accessibilityDescription: text("Back", "返回"))
        back.imagePosition = .imageOnly
        back.bezelStyle = .circular
        back.setAccessibilityIdentifier("settings.back")
        back.setAccessibilityLabel(text("Back", "返回"))
        back.widthAnchor.constraint(equalToConstant: 30).isActive = true
        back.heightAnchor.constraint(equalToConstant: 30).isActive = true
        back.invoke = { [weak self] in self?.goBack() }
        back.toolTip = text("Back", "返回") + " (⌘[)"
        jump.setAccessibilityIdentifier("settings.sections")
        jump.bezelStyle = .rounded
        jump.setContentCompressionResistancePriority(.required, for: .horizontal)
        let header = NSStackView(views: [back, titleLabel, NSView(), jump])
        header.orientation = .horizontal
        header.spacing = 8
        view.addSubview(header)
        view.addSubview(content)
        for child in [side, sidebarDivider, search, scroll, header, content] {
            child.translatesAutoresizingMaskIntoConstraints = false
        }
        let searchTop = search.topAnchor.constraint(equalTo: side.topAnchor, constant: 16)
        let headerTop = header.topAnchor.constraint(equalTo: view.topAnchor, constant: 14)
        searchTopConstraint = searchTop
        headerTopConstraint = headerTop
        SettingsFormStyle.constrainPageWidth(header, in: content)
        NSLayoutConstraint.activate([
            side.leadingAnchor.constraint(equalTo: view.leadingAnchor), side.topAnchor.constraint(equalTo: view.topAnchor),
            side.bottomAnchor.constraint(equalTo: view.bottomAnchor), side.widthAnchor.constraint(equalToConstant: 212),
            sidebarDivider.leadingAnchor.constraint(equalTo: side.trailingAnchor),
            sidebarDivider.topAnchor.constraint(equalTo: view.topAnchor),
            sidebarDivider.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            sidebarDivider.widthAnchor.constraint(equalToConstant: 1),
            searchTop,
            search.leadingAnchor.constraint(equalTo: side.leadingAnchor, constant: 12),
            search.trailingAnchor.constraint(equalTo: side.trailingAnchor, constant: -12),
            scroll.topAnchor.constraint(equalTo: search.bottomAnchor, constant: 8),
            scroll.leadingAnchor.constraint(equalTo: side.leadingAnchor, constant: 8),
            scroll.trailingAnchor.constraint(equalTo: side.trailingAnchor, constant: -8),
            scroll.bottomAnchor.constraint(equalTo: side.bottomAnchor, constant: -12),
            headerTop, header.heightAnchor.constraint(equalToConstant: 32),
            content.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 8),
            content.leadingAnchor.constraint(equalTo: side.trailingAnchor), content.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        NotificationCenter.default.publisher(for: .omgSelectSettingsTab).sink { [weak self] note in
            guard let tab = note.object as? OhMyGhosttySettingsTab else { return }
            self?.select(tab)
        }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: .omgSelectAgentIntegrationTarget).sink { [weak self] _ in
            self?.consumeAgentTarget()
        }.store(in: &subscriptions)
        settings.$language.dropFirst().receive(on: RunLoop.main).sink { [weak self] language in
            guard let self, self.language != language else { return }
            self.language = language
            self.searchIndex = nil
            self.search.placeholderString = self.strings.settingsSearch
            self.search.setAccessibilityLabel(self.strings.settingsSearch)
            self.search.toolTip = self.strings.settingsSearch + " (⌘F)"
            self.back.setAccessibilityLabel(self.text("Back", "返回"))
            self.back.toolTip = self.text("Back", "返回") + " (⌘[)"
            self.sidebar.setAccessibilityLabel(self.strings.windowTitle)
            self.view.window?.title = self.strings.windowTitle
            self.sidebar.reloadData()
            self.select(self.selection)
        }.store(in: &subscriptions)
        registry.$hosts.combineLatest(registry.$connections).receive(on: RunLoop.main).sink { [weak self] _, _ in
            guard let self else { return }
            let hosts = self.registry.hosts
            let connections = self.registry.connections
            let signature = hosts.flatMap { [$0.id, $0.name, $0.endpoint ?? "", connections[$0.id] == nil ? "saved" : "connected"] }
            guard signature != self.lastHosts else { return }
            self.lastHosts = signature
            if self.isShowing("ssh") {
                self.show(.ssh, position: self.scrollPosition)
            } else if self.routeID.hasPrefix("host:"),
                      self.registry.host(String(self.routeID.dropFirst(5))) == nil {
                self.select(.ssh)
            } else if self.routeID.hasPrefix("host:"),
                      let host = self.registry.host(String(self.routeID.dropFirst(5))) {
                self.titleLabel.stringValue = host.name
            } else if (self.routeID.hasPrefix("agents:ssh-host:") || self.routeID.hasPrefix("agent:ssh-host:")) &&
                        !hosts.contains(where: { self.routeID.hasPrefix("agents:" + $0.id) || self.routeID.hasPrefix("agent:" + $0.id + ":") }) {
                self.select(.ssh)
            }
        }.store(in: &subscriptions)
        select(selection)
    }

    private func consumeAgentTarget() {
        guard let target = SettingsNavigation.consumeAgentTarget() else { return }
        select(target == AgentIntegrationManager.localID ? .agents : .ssh)
        showAgents(target: target)
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        let items = SettingsSidebarItem.items
        guard !selecting, items.indices.contains(sidebar.selectedRow),
              let tab = items[sidebar.selectedRow].tab else { return }
        select(tab)
    }

    @objc private func reopenCategory() {
        let row = sidebar.clickedRow
        guard row >= 0, row == sidebar.selectedRow, let tab = SettingsSidebarItem.items[row].tab,
              !isShowing(tab.rawValue) else { return }
        select(tab)
    }

    private func updateSelection() {
        selecting = true
        defer { selecting = false }
        sidebar.allowsEmptySelection = isShowing("search")
        guard !isShowing("search"), let row = SettingsSidebarItem.items.firstIndex(of: .page(selection)) else {
            sidebar.deselectAll(nil)
            return
        }
        if sidebar.selectedRow != row {
            sidebar.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        }
        sidebar.scrollRowToVisible(row)
    }

    func focusSearch() {
        _ = view
        focus((page as? NativeThemeGallery)?.searchField ?? search)
    }

    private func focus(_ field: NSSearchField) {
        view.window?.makeFirstResponder(field)
        field.selectText(nil)
    }

    func controlTextDidChange(_ obj: Notification) {
        guard (search.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        showSearch()
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
        guard control === search, !textView.hasMarkedText(), let results = page as? SettingsResultsController else { return false }
        switch command {
        case #selector(NSResponder.moveDown(_:)): results.move(by: 1)
        case #selector(NSResponder.moveUp(_:)): results.move(by: -1)
        case #selector(NSResponder.insertNewline(_:)): results.openSelected()
        case #selector(NSResponder.cancelOperation(_:)): searchFor("")
        default: return false
        }
        return true
    }

    func searchFor(_ query: String) {
        _ = view
        search.stringValue = query
        showSearch()
    }

    private func showSearch() {
        let query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            if isShowing("search") { goBack() }
            return
        }
        if let results = page as? SettingsResultsController {
            results.update(query)
            return
        }
        rememberPage()
        routeID = "search"
        let index = searchIndex ?? SettingsSearchIndex(strings: strings)
        searchIndex = index
        let results = SettingsResultsController(strings: strings, index: index)
        results.onOpen = { [weak self] in self?.navigate(to: $0) }
        results.onClear = { [weak self] in
            guard let self else { return }
            self.searchFor("")
            self.focus(self.search)
        }
        present(results, title: strings.settingsResults)
        updateSelection()
        results.update(query)
    }

    private func rememberPage() {
        let tab = selection
        let position = scrollPosition
        if routeID == tab.rawValue {
            positions[tab] = position
            history.append { [weak self] in self?.show(tab, position: position) }
        } else if let previous = page {
            let route = routeID
            let title = titleLabel.stringValue
            let query = route == "search" ? search.stringValue : ""
            history.append { [weak self] in
                guard let self else { return }
                self.selection = tab
                self.routeID = route
                self.search.stringValue = query
                self.mount(previous, title: title)
                self.updateSelection()
                self.restoreScroll(position)
                if route == "search" { self.focusSearch() }
            }
        }
    }

    @discardableResult
    func goBack() -> Bool {
        guard let previous = history.popLast() else { return false }
        previous()
        TerminalChromeMotion.reveal(content, forward: false, key: "settings.detail")
        return true
    }

    func openSection(_ tab: OhMyGhosttySettingsTab, anchor: String) {
        rememberPage()
        if search.currentEditor() != nil { view.window?.makeFirstResponder(sidebar) }
        show(tab)
        reveal(anchor)
        TerminalChromeMotion.reveal(content, forward: true, key: "settings.detail")
    }

    private var scrollPosition: NSPoint {
        (page?.view as? NSScrollView)?.contentView.bounds.origin ?? .zero
    }

    private func restoreScroll(_ position: NSPoint) {
        guard position != .zero, let scroll = page?.view as? NSScrollView else { return }
        view.layoutSubtreeIfNeeded()
        scroll.contentView.scroll(to: position)
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    private func updateSections(_ form: NativeSettingsForm?) {
        jump.removeAllItems()
        let sections = form?.sectionTitles ?? []
        jump.isHidden = sections.count < 3
        guard !jump.isHidden else { return }
        jump.addItem(withTitle: strings.jumpToSection)
        for section in sections {
            let item = NSMenuItem(title: section, action: #selector(jumpToSection(_:)), keyEquivalent: "")
            item.target = self
            jump.menu?.addItem(item)
        }
        jump.setAccessibilityLabel(strings.jumpToSection)
    }

    @objc private func jumpToSection(_ item: NSMenuItem) {
        reveal(item.title)
    }

    private func reveal(_ anchor: String) {
        view.layoutSubtreeIfNeeded()
        (page as? NativeSettingsForm)?.scrollTo(anchor)
    }

    func present(_ controller: NSViewController, title: String) {
        _ = view
        if let form = controller as? NativeSettingsForm {
            if let palette { form.applyPalette(palette) }
            let token = settings.objectWillChange.receive(on: RunLoop.main).sink { [weak form] _ in
                form?.refreshers.forEach { $0() }
            }
            form.retained.append(token)
            let config = NotificationCenter.default.publisher(for: .ghosttyConfigDidChange)
                .filter { $0.object == nil }.receive(on: RunLoop.main).sink { [weak form] _ in
                    form?.refreshers.forEach { $0() }
                }
            form.retained.append(config)
        }
        mount(controller, title: title)
    }

    private func mount(_ controller: NSViewController, title: String) {
        if let first = view.window?.firstResponder as? NSView, first.isDescendant(of: content) {
            view.window?.makeFirstResponder(nil)
        }
        page?.view.removeFromSuperview()
        page?.removeFromParent()
        page = controller
        addChild(controller)
        content.addSubview(controller.view)
        controller.view.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            controller.view.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            controller.view.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            controller.view.topAnchor.constraint(equalTo: content.topAnchor),
            controller.view.bottomAnchor.constraint(equalTo: content.bottomAnchor)
        ])
        titleLabel.stringValue = title
        back.isHidden = history.isEmpty
        updateSections(controller as? NativeSettingsForm)
    }

    override func viewWillLayout() {
        super.viewWillLayout()
        updateChromeInsets()
    }

    func updateChromeInsets() {
        guard let window = view.window, window.styleMask.contains(.fullSizeContentView) else {
            searchTopConstraint?.constant = 16
            headerTopConstraint?.constant = 14
            return
        }
        let layoutRect = view.convert(window.contentLayoutRect, from: nil)
        let rawTitlebar = view.bounds.height > 0 ? view.bounds.maxY - layoutRect.maxY : 28
        let titlebarHeight = min(max(28, rawTitlebar), 52)
        let top = max(44, ceil(titlebarHeight) + 8)
        searchTopConstraint?.constant = top
        headerTopConstraint?.constant = top - 4
    }

    func applyPalette(_ palette: OMGThemePalette) {
        self.palette = palette
        (view as? NativeSettingsCanvas)?.background = palette.background
        sidebarSurface.background = palette.background.blended(withFraction: 0.035, of: palette.foreground)
        sidebarDivider.fillColor = palette.foreground.withAlphaComponent(0.10)
        (page as? NativeSettingsForm)?.applyPalette(palette)
    }

    func presentModalSheet(_ sheet: GitCommitSettingsPanelController, title: String, size: NSSize) {
        if let existing = activeModalSheet, !existing.finished {
            existing.closePanel { [weak self] in
                self?.presentModalSheetNow(sheet, title: title, size: size)
            }
            return
        }
        if let parent = view.window, let attached = parent.attachedSheet {
            parent.endSheet(attached)
            DispatchQueue.main.async { [weak self] in
                self?.presentModalSheetNow(sheet, title: title, size: size)
            }
            return
        }
        presentModalSheetNow(sheet, title: title, size: size)
    }

    private func presentModalSheetNow(_ sheet: GitCommitSettingsPanelController, title: String, size: NSSize) {
        activeModalSheet = sheet
        _ = sheet.view
        sheet.onSheetDidEnd = { [weak self, weak sheet] in
            if self?.activeModalSheet === sheet {
                self?.activeModalSheet = nil
            }
        }
        if let parent = view.window, parent.styleMask.contains(.titled) {
            GitCommitAISettingsPanel.present(sheet, title: title, size: size, from: parent)
        }
    }

    func setRoute(_ id: String) { routeID = id }

    /// Renames the page being shown, e.g. after its subject was renamed.
    func retitle(_ title: String) { titleLabel.stringValue = title }

    func validatedRuntimePolicy() throws -> SessionRuntimePolicy {
        let policy = settings.runtimePolicy
        if !settings.runtimeExpiration.isEmpty, policy.expiresAt == nil {
            throw NSError(domain: "OMGSettings", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: text("Choose a valid expiration date in Persistent Terminal Sessions.",
                                                                   "请在“持久终端会话”中选择有效的截止时间。")])
        }
        return policy
    }

    func push(_ title: String, route: String? = nil, previous: @escaping () -> Void, build: (NativeSettingsForm) -> Void) {
        routeID = route ?? "detail:" + title
        let previousPosition = scrollPosition
        history.append { [weak self] in
            previous()
            self?.restoreScroll(previousPosition)
        }
        let form = NativeSettingsForm()
        build(form)
        present(form, title: title)
        TerminalChromeMotion.reveal(content, forward: true, key: "settings.detail")
    }

    func select(_ tab: OhMyGhosttySettingsTab) {
        _ = view
        if isShowing(selection.rawValue) { positions[selection] = scrollPosition }
        content.layer?.removeAnimation(forKey: "settings.detail")
        history.removeAll()
        show(tab, position: positions[tab] ?? .zero)
    }

    func show(_ tab: OhMyGhosttySettingsTab, position: NSPoint = .zero) {
        search.stringValue = ""
        selection = tab
        routeID = tab.rawValue
        let form = NativeSettingsForm()
        build(tab, into: form)
        present(form, title: strings.tabTitle(tab))
        updateSelection()
        restoreScroll(position)
    }

    func openThemes(light: Bool) {
        rememberPage()
        routeID = "themes"
        present(NativeThemeGallery(settings: settings, light: light), title: text("Theme Gallery", "主题库"))
        TerminalChromeMotion.reveal(content, forward: true, key: "settings.detail")
    }

    func toggle(_ form: NativeSettingsForm, _ title: String, _ key: ReferenceWritableKeyPath<OhMyGhosttySettings, Bool>,
                help: String? = nil) {
        let control = SettingsSwitch(value: settings[keyPath: key]) { [weak settings] in settings?[keyPath: key] = $0 }
        form.row(title, control: control, help: help)
        form.refreshers.append { [weak settings, weak control] in
            if let settings { control?.state = settings[keyPath: key] ? .on : .off }
        }
    }
    @discardableResult
    func picker<Value: Equatable>(_ form: NativeSettingsForm, _ title: String,
                                  _ key: ReferenceWritableKeyPath<OhMyGhosttySettings, Value>, _ options: [(Value, String)],
                                  enabledBy: KeyPath<OhMyGhosttySettings, Bool>? = nil) -> NativeSettingsRow? {
        let control = SettingsPopup(titles: options.map(\.1), selected: options.firstIndex { $0.0 == settings[keyPath: key] } ?? 0) { [weak settings] index in guard options.indices.contains(index) else { return }; settings?[keyPath: key] = options[index].0
        }
        let row = form.row(title, control: control)
        let refresh = { [weak settings, weak control] in
            guard let settings, let control else { return }
            control.isEnabled = enabledBy.map { settings[keyPath: $0] } ?? true
            control.selectItem(at: options.firstIndex { $0.0 == settings[keyPath: key] } ?? 0)
        }
        form.refreshers.append(refresh)
        refresh()
        return row
    }
    func number(_ form: NativeSettingsForm, _ title: String, _ key: ReferenceWritableKeyPath<OhMyGhosttySettings, Double>,
                range: ClosedRange<Double>, step: Double = 1, help: String? = nil,
                enabledBy: KeyPath<OhMyGhosttySettings, Bool>? = nil) {
        let control = SettingsNumberField(value: settings[keyPath: key], range: range, step: step) { [weak settings] in settings?[keyPath: key] = $0
        }
        form.row(title, control: control, help: help)
        let refresh = { [weak settings, weak control] in
            guard let settings, let control else { return }
            let enabled = enabledBy.map { settings[keyPath: $0] } ?? true
            control.field.isEnabled = enabled
            control.stepper.isEnabled = enabled
            guard control.field.currentEditor() == nil else { return }
            control.field.doubleValue = settings[keyPath: key]
            control.stepper.doubleValue = settings[keyPath: key]
        }
        form.refreshers.append(refresh)
        refresh()
    }
    func core(_ group: CoreSetting.Group, in form: NativeSettingsForm) {
        form.section(group.title(strings))
        for field in CoreSetting.all where field.group == group { core(field, in: form) }
    }
    func core(_ key: String, in form: NativeSettingsForm) {
        if let field = CoreSetting.find(key) { core(field, in: form) }
    }
    func coreRow(_ key: String, in form: NativeSettingsForm) {
        if let field = CoreSetting.find(key) { core(field, in: form) }
    }
    private func core(_ field: CoreSetting, in form: NativeSettingsForm) {
        let values = [""] + field.values
        form.row(field.title(strings), control: SettingsPopup(
            titles: [inheritedTitle(field)] + field.values.map { field.valueTitle($0, strings: strings) },
            selected: values.firstIndex(of: settings.coreOverrides[field.key] ?? "") ?? 0) { [weak settings] index in
                _ = settings?.setCoreOverride(field.key, value: values[index])
            }, help: field.help(strings))
    }
    /// "Default" alone hides what the terminal config currently resolves to.
    private func inheritedTitle(_ field: CoreSetting) -> String {
        let base = text("Default", "默认")
        guard field.values == ["true", "false"],
              let config = (NSApp.delegate as? AppDelegate)?.ghostty.inheritedConfig.config else { return base }
        var value = false
        guard ghostty_config_get(config, &value, field.key, UInt(field.key.utf8.count)) else { return base }
        return base + text(value ? " (On)" : " (Off)", value ? "（开启）" : "（关闭）")
    }

    func navigate(to entry: SettingsSearchEntry) {
        if isShowing("search") {
            openSection(entry.tab, anchor: entry.anchor)
        } else {
            select(entry.tab)
            reveal(entry.anchor)
        }
    }
}
