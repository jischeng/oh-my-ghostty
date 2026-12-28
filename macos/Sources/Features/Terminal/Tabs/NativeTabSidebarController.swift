import AppKit
import Combine
import SwiftUI

private let tabPresentationDidChangeNotification = Notification.Name("GhosttyTabPresentationDidChange")

struct NativeTabSidebarConfiguration {
    let controller: TerminalController
    let layoutState: VerticalTabWindowLayoutState
    let statusStore: TabActivityStore
    let backgroundColor: NSColor
    var backgroundOpacity: Double = 1
    var iconProvider = AnyGhosttyTabIconProvider(CompositeGhosttyTabIconProvider(overrides: []))
}

/// The window container retains this view; the group retains it weakly.
/// Its controller survives moving between native tab windows.
final class NativeTabSidebarHostingView: NSView, OMGNativeThemeProviding {
    let sidebar: NativeTabSidebarController
    var theme: OMGNativeTheme { sidebar.theme }

    init(configuration: NativeTabSidebarConfiguration) {
        sidebar = NativeTabSidebarController(configuration: configuration)
        super.init(frame: .zero)
        wantsLayer = true
        let content = sidebar.view
        content.frame = bounds
        content.autoresizingMask = [.width, .height]
        addSubview(content)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if let newWindow { sidebar.bindTheme(to: newWindow) }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        syncContentFrame()
    }

    override func layout() {
        syncContentFrame()
        super.layout()
    }

    func syncContentFrame() {
        let content = sidebar.view
        guard content.frame != bounds else { return }
        content.frame = bounds
        content.needsLayout = true
    }

    func configure(_ configuration: NativeTabSidebarConfiguration) {
        sidebar.configure(configuration)
    }
}

private struct DisplayedInboxSnapshot {
    let grouping: GhosttyTabGroupingMode
    let ordering: GhosttyTabOrderingMode
    let rows: [TabInboxRows<ObjectIdentifier>]
}

final class NativeTabSidebarController: NSViewController, NSPopoverDelegate {
    private(set) var configuration: NativeTabSidebarConfiguration
    private(set) var list: NativeTabOutlineController!
    private(set) var inbox: NativeInboxViewController!
    private let workspaceButton = TerminalWorkspaceHeaderButton()
    private let backgroundButton = SessionRuntimeBackgroundHeaderButton()
    private let inboxButton = TabInboxHeaderButton()
    private let optionsButton = NativeOptionsControl()
    private lazy var header = NSStackView(views: [workspaceButton, NSView(), backgroundButton, inboxButton, optionsButton])
    private let backgroundPopover = NSPopover()
    private let organization = GhosttyTabOrganizationModel()
    private var subscriptions = Set<AnyCancellable>()
    private var controllerSubscription: AnyCancellable?
    private var metadataSubscriptions = Set<AnyCancellable>()
    private var inboxExpiryTimerSubscription: AnyCancellable?
    private var tabIDs: [ObjectIdentifier] = []
    private var scheduled = false
    private var workspaceWidth: NSLayoutConstraint?
    private var backgroundWidth: NSLayoutConstraint?
    private let themeObserver = OMGNativeThemeObserver()
    private(set) var theme = OMGNativeTheme(background: .windowBackgroundColor, foreground: .labelColor)
    private(set) var refreshCount = 0
    /// The inbox rows on screen. They can lag behind the fresh order while
    /// the pointer holds them in place.
    private var displayedInbox: DisplayedInboxSnapshot?
    /// Titles and icons of the groups on screen. A held group can have left
    /// the fresh order and keeps the header it had.
    private var inboxHeaders: [String: TabInboxHeader] = [:]
    private(set) var inboxOrderIsPending = false
    private var inboxReleaseWorkItem: DispatchWorkItem?

    init(configuration: NativeTabSidebarConfiguration) {
        self.configuration = configuration
        super.init(nibName: nil, bundle: nil)
        backgroundPopover.behavior = .transient
        backgroundPopover.animates = false
        backgroundPopover.delegate = self
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func loadView() {
        let root = NSView()
        root.wantsLayer = true
        root.clipsToBounds = true
        root.setAccessibilityIdentifier("native.tab.sidebar")
        header.orientation = .horizontal
        header.distribution = .fill
        header.spacing = 4
        header.translatesAutoresizingMaskIntoConstraints = false
        backgroundButton.target = self
        backgroundButton.action = #selector(toggleBackgroundPopover)
        optionsButton.configure(
            title: "",
            symbol: "ellipsis",
            help: ChromeStrings.current.organizeTabs,
            enabled: true,
            style: .plain,
            identifier: "tabs.organize"
        )
        inboxButton.onPress = { [weak self] in self?.toggleInbox() }
        configureInboxButton(ChromeStrings.current)

        list = NativeTabOutlineController(outlineConfiguration())
        inbox = NativeInboxViewController(inboxConfiguration())
        inbox.pointerDidLeave = { [weak self] in self?.applyPendingInboxOrder() }
        addChild(list)
        addChild(inbox)

        root.addSubview(header)

        let width = workspaceButton.widthAnchor.constraint(equalToConstant: 160)
        width.priority = .defaultHigh
        workspaceWidth = width
        let bgWidth = backgroundButton.widthAnchor.constraint(equalToConstant: 26)
        backgroundWidth = bgWidth
        let headerTrailing = header.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -10)
        headerTrailing.priority = NSLayoutConstraint.Priority(999)
        NSLayoutConstraint.activate([
            header.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 10),
            headerTrailing,
            header.topAnchor.constraint(equalTo: root.topAnchor),
            header.heightAnchor.constraint(equalToConstant: 32),
            bgWidth,
            backgroundButton.heightAnchor.constraint(equalToConstant: 24),
            inboxButton.widthAnchor.constraint(equalToConstant: 24),
            inboxButton.heightAnchor.constraint(equalToConstant: 24),
            optionsButton.widthAnchor.constraint(equalToConstant: 24),
            optionsButton.heightAnchor.constraint(equalToConstant: 24),
            workspaceButton.heightAnchor.constraint(equalToConstant: 28),
            width,
        ])
        view = root
        themeObserver.onChange = { [weak self] theme in
            guard let self else { return }
            self.theme = theme
            self.scheduleRefresh()
        }
        bind()
        refresh(force: true)
    }

    func configure(_ next: NativeTabSidebarConfiguration) {
        guard !next.controller.workspaceCoordinator.isTerminating else { return }
        let changedController = configuration.controller !== next.controller
        let rebind = configuration.controller.workspaceCoordinator !== next.controller.workspaceCoordinator ||
            configuration.layoutState !== next.layoutState ||
            configuration.statusStore !== next.statusStore
        if changedController {
            optionsButton.dismiss()
            backgroundPopover.close()
            configuration.controller.workspacePopover.close()
        }
        if configuration.layoutState !== next.layoutState { forgetInboxOrder() }
        configuration = next
        guard isViewLoaded else { return }
        if rebind {
            bind()
        } else {
            if changedController { bindController() }
            let inboxMode = isInbox
            if changedController, tabIDs == tabs.map(ObjectIdentifier.init),
               next.layoutState.tabSnapshot.selectedID == ObjectIdentifier(next.controller),
               next.layoutState.pendingSelectedTabID == nil,
               inboxMode ? inbox.view.superview != nil && inbox.selectExistingTab(next.controller)
                   : list.view.superview != nil && list.selectExistingTab(next.controller) {
                updateWorkspaceButton()
                optionsButton.entries = inboxMode ? inboxEntries(.current) : organizationEntries(.current)
                view.layer?.backgroundColor = next.backgroundColor.withAlphaComponent(next.backgroundOpacity).cgColor
                (inboxMode ? inbox.commandMonitor : list.commandMonitor).syncFromCurrentModifiers()
                scheduleRefresh()
                return
            }
        }
        refresh(force: true)
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        let bgw = backgroundButton.preferredWidth
        backgroundWidth?.constant = bgw
        // Margins, the inbox and options buttons, and the header spacing.
        workspaceWidth?.constant = workspaceButton.fittingSize(
            proposedWidth: max(50, view.bounds.width - 84 - bgw)
        ).width
    }

    private var isInbox: Bool { OhMyGhosttySettings.shared.tabSidebarViewMode == .inbox }

    var isInboxExpiryTimerActive: Bool { inboxExpiryTimerSubscription != nil }

    private func updateInboxExpiryTimer() {
        let needsTimer = isInbox && OhMyGhosttySettings.shared.tabInboxGroupingMode == .date
        if needsTimer {
            guard inboxExpiryTimerSubscription == nil else { return }
            inboxExpiryTimerSubscription = Timer.publish(every: 30, on: .main, in: .common)
                .autoconnect()
                .sink { [weak self] _ in self?.scheduleRefresh() }
        } else {
            inboxExpiryTimerSubscription = nil
        }
    }

    /// Only the recency order depends on interaction and agent timestamps.
    private var followsRecency: Bool {
        isInbox
            ? OhMyGhosttySettings.shared.tabInboxOrderingMode == .recentlyUsed
            : configuration.layoutState.orderingMode == .recentlyUsed
    }

    /// Project groups follow each tab's directory. The inbox has its own grouping.
    private var groupsByProject: Bool {
        isInbox ? OhMyGhosttySettings.shared.tabInboxGroupingMode == .project
            : configuration.layoutState.groupingMode == .project
    }

    private func toggleInbox() {
        // Every sidebar observes the settings, so all windows switch together.
        let settings = OhMyGhosttySettings.shared
        let nextMode: GhosttyTabSidebarViewMode = settings.tabSidebarViewMode == .inbox ? .tabs : .inbox
        settings.tabSidebarViewMode = nextMode
        if nextMode == .tabs, configuration.layoutState.orderingMode == .recentlyUsed {
            configuration.controller.reconcileTabOrganization()
        }
    }

    private func configureInboxButton(_ strings: ChromeStrings) {
        let shown = isInbox
        // The inbox lists the waiting tabs itself; the dot is for the Tabs view.
        let attention = shown ? 0 : TabInboxModel.attentionCount(tabs: tabs, activities: configuration.statusStore)
        inboxButton.update(shown: shown, attention: attention, strings: strings)
    }

    private func applyPendingInboxOrder() {
        guard inboxOrderIsPending else { return }
        scheduleRefresh()
    }

    @objc private func toggleBackgroundPopover() {
        if backgroundPopover.isShown {
            backgroundPopover.close()
            backgroundButton.setPresentationActive(false)
            return
        }
        let content = SessionRuntimeBackgroundPopover(controller: configuration.controller) { [weak self] in
            self?.backgroundPopover.close()
        }
        content.onPreferredSizeChange = { [weak popover = backgroundPopover] size in
            popover?.contentSize = size
        }
        content.bindTheme(to: configuration.controller.window)
        backgroundPopover.contentViewController = content
        backgroundPopover.contentSize = content.fittingSize()
        backgroundButton.setPresentationActive(true)
        backgroundPopover.show(relativeTo: backgroundButton.bounds, of: backgroundButton, preferredEdge: .maxY)
    }

    func popoverDidClose(_ notification: Notification) {
        backgroundButton.setPresentationActive(false)
        backgroundPopover.contentViewController = nil
    }

    private var tabs: [TerminalController] {
        let current = configuration.layoutState.tabSnapshot.controllers
        return current.isEmpty ? [configuration.controller] : current
    }

    private func bind() {
        subscriptions.removeAll()
        metadataSubscriptions.removeAll()
        tabIDs = []
        let config = configuration
        let changes: [AnyPublisher<Void, Never>] = [
            config.layoutState.$groupingMode.dropFirst().map { _ in () }.eraseToAnyPublisher(),
            config.layoutState.$orderingMode.dropFirst().map { _ in () }.eraseToAnyPublisher(),
            config.layoutState.$collapsedGroupIDs.dropFirst().map { _ in () }.eraseToAnyPublisher(),
            config.layoutState.$isSidebarVisible.dropFirst().map { _ in () }.eraseToAnyPublisher(),
            config.layoutState.tabPresentation.objectWillChange.eraseToAnyPublisher(),
            config.statusStore.objectWillChange.eraseToAnyPublisher(),
            config.controller.workspaceCoordinator.store.objectWillChange.eraseToAnyPublisher(),
            config.controller.workspaceCoordinator.objectWillChange.eraseToAnyPublisher(),
            OhMyGhosttySettings.shared.objectWillChange.eraseToAnyPublisher(),
            SessionRuntimeBackgroundStore.shared.objectWillChange.eraseToAnyPublisher(),
            AgentConversationTitleStore.shared.objectWillChange.eraseToAnyPublisher(),
            AgentConversationTitleCoordinator.shared.generationStateChanges.eraseToAnyPublisher(),
            NotificationCenter.default.publisher(for: tabPresentationDidChangeNotification)
                .map { _ in () }
                .eraseToAnyPublisher(),
            NotificationCenter.default.publisher(for: .omgDockAttentionDidChange)
                .map { _ in () }
                .eraseToAnyPublisher(),
        ]
        Publishers.MergeMany(changes).sink { [weak self] _ in self?.scheduleRefresh() }.store(in: &subscriptions)
        // Today and Yesterday move at midnight without any tab changing.
        NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: DispatchQueue.main)
            .sink { [weak self] _ in if self?.isInbox == true { self?.scheduleRefresh() } }
            .store(in: &subscriptions)
        SessionRuntimeBackgroundStore.shared.startMonitoringIfNeeded()
        bindController()
    }

    private func bindController() {
        let controller = configuration.controller
        controllerSubscription = controller.objectWillChange.sink { [weak self] _ in self?.scheduleRefresh() }
        bindTheme(to: view.window ?? controller.window)
    }

    func bindTheme(to window: NSWindow?) {
        guard window == nil || themeObserver.sourceWindow !== window else { return }
        themeObserver.sourceWindow = window
        themeObserver.refresh()
    }

    private func observeMetadata() {
        let ids = tabs.map(ObjectIdentifier.init)
        guard ids != tabIDs else { return }
        tabIDs = ids
        SessionRuntimeBackgroundStore.shared.refresh()
        metadataSubscriptions.removeAll()
        for tab in tabs {
            tab.objectWillChange.sink { [weak self] _ in
                if self?.groupsByProject == true { self?.scheduleRefresh() }
            }.store(in: &metadataSubscriptions)
            tab.agentConversationTitleCoordinator.generationStateChanges.sink { [weak self] in
                self?.scheduleRefresh()
            }.store(in: &metadataSubscriptions)
            tab.tabLastInteractionAtPublisher.dropFirst().sink { [weak self] _ in
                if self?.followsRecency == true { self?.scheduleRefresh() }
            }.store(in: &metadataSubscriptions)
            tab.tabLastAgentActivityAtPublisher.dropFirst().sink { [weak self] _ in
                if self?.followsRecency == true { self?.scheduleRefresh() }
            }.store(in: &metadataSubscriptions)
            // Only a change of state moves a tab into or out of Continue, or
            // changes the inbox button's dot; progress and message updates of
            // a working agent do not.
            tab.$agentActivities.map { Set($0.values.map(\.state)) }.removeDuplicates().dropFirst()
                .sink { [weak self] _ in self?.scheduleRefresh() }
                .store(in: &metadataSubscriptions)
            tab.quickInputModel.hasContentPublisher.dropFirst()
                .sink { [weak self] _ in
                    if self?.isInbox == true { self?.scheduleRefresh() }
                }
                .store(in: &metadataSubscriptions)
            tab.$surfaceTree.dropFirst().sink { [weak self] _ in
                self?.tabIDs = []
                self?.scheduleRefresh()
            }.store(in: &metadataSubscriptions)
            for surface in tab.surfaceTree {
                surface.$pwd.dropFirst().sink { [weak self] _ in
                    if self?.groupsByProject == true { self?.scheduleRefresh() }
                }.store(in: &metadataSubscriptions)
                surface.$contextSignal.dropFirst().sink { [weak self] _ in
                    if self?.isInbox == true { self?.scheduleRefresh() }
                }.store(in: &metadataSubscriptions)
            }
        }
    }

    private func scheduleRefresh() {
        guard !scheduled, !configuration.controller.workspaceCoordinator.isTerminating,
              isActivePresentation else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduled = false
            guard !self.configuration.controller.workspaceCoordinator.isTerminating else { return }
            self.refresh()
        }
    }

    private var isActivePresentation: Bool {
        let controller = configuration.controller
        guard !controller.workspaceCoordinator.isTerminating,
              !TerminalWorkspacePresentation.isChanging, !controller.workspacePresentationIsParked,
              !controller.workspaceTabAttachmentIsPending, let window = controller.window else { return false }
        if controller.workspaceCoordinator.hasNonNativeFullscreen(in: controller.windowSessionID),
           !window.isVisible { return false }
        guard window.isSelectedInTabGroup else { return false }
        let selectedID = configuration.layoutState.tabSnapshot.selectedID
        return selectedID == nil || selectedID == ObjectIdentifier(controller)
    }

    private func updateWorkspaceButton() {
        let config = configuration
        workspaceButton.configure(
            .resolve(controller: config.controller, activities: config.statusStore),
            controller: config.controller
        ) { [weak controller = config.controller] in
            controller?.workspaceSwitcherIsPresented.toggle()
        }
    }

    private func refresh(force: Bool = false) {
        guard isViewLoaded else { return }
        guard !configuration.controller.workspaceCoordinator.isTerminating else { return }
        guard force || isActivePresentation else { return }
        refreshCount += 1
        observeMetadata()
        let config = configuration
        view.layer?.backgroundColor = config.backgroundColor.withAlphaComponent(config.backgroundOpacity).cgColor
        updateWorkspaceButton()
        let bgCount = SessionRuntimeBackgroundStore.shared.items(for: config.controller).count
        backgroundButton.update(count: bgCount, isPresented: backgroundPopover.isShown)
        backgroundWidth?.constant = backgroundButton.preferredWidth
        // Settings changes schedule this refresh, so the tooltip and menu
        // follow a language switch without rebuilding the sidebar.
        let strings = ChromeStrings.current
        optionsButton.configure(
            title: "",
            symbol: "ellipsis",
            help: strings.organizeTabs,
            enabled: true,
            style: .plain,
            identifier: "tabs.organize"
        )
        configureInboxButton(strings)
        let inboxMode = isInbox
        updateInboxExpiryTimer()
        optionsButton.entries = inboxMode ? inboxEntries(strings) : organizationEntries(strings)
        showList(inboxMode: inboxMode)
        if inboxMode {
            inbox.commandMonitor.syncFromCurrentModifiers()
            inbox.update(inboxConfiguration())
        } else {
            forgetInboxOrder()
            list.commandMonitor.syncFromCurrentModifiers()
            list.update(outlineConfiguration())
        }
        view.needsLayout = true
    }

    private func showList(inboxMode: Bool) {
        let incoming: NSView = inboxMode ? inbox.view : list.view
        guard incoming.superview == nil else { return }
        let outgoing: NSView = inboxMode ? list.view : inbox.view
        let switching = outgoing.superview != nil
        let focused = (view.window?.firstResponder as? NSView)?.isDescendant(of: outgoing) == true
        let key = "omg.sidebar.mode"
        outgoing.layer?.removeAnimation(forKey: key)
        outgoing.isHidden = true
        outgoing.removeFromSuperview()
        let padding: CGFloat = inboxMode ? 0 : 6
        incoming.wantsLayer = true
        incoming.translatesAutoresizingMaskIntoConstraints = false
        incoming.isHidden = false
        view.addSubview(incoming)
        let trailing = incoming.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -padding)
        trailing.priority = NSLayoutConstraint.Priority(999)
        NSLayoutConstraint.activate([
            incoming.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: padding),
            trailing,
            incoming.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 2),
            incoming.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -padding),
        ])
        if focused {
            view.window?.makeFirstResponder(inboxMode ? inbox.documentView : list.outline)
        }
        guard switching, view.window?.isVisible == true, !view.isHiddenOrHasHiddenAncestor,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let slide = CABasicAnimation(keyPath: "transform.translation.x")
        slide.fromValue = inboxMode ? 6 : -6
        slide.toValue = 0
        slide.isAdditive = true
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.72
        fade.toValue = 1
        let transition = CAAnimationGroup()
        slide.duration = TerminalChromeMotion.selectionDuration
        fade.duration = TerminalChromeMotion.selectionDuration
        transition.animations = [slide, fade]
        transition.duration = TerminalChromeMotion.selectionDuration
        transition.timingFunction = TerminalChromeMotion.timingFunction
        incoming.layer?.add(transition, forKey: key)
    }

    /// The Tabs view's grouping and ordering, which also arrange the native tabs.
    private func organizationEntries(_ strings: ChromeStrings) -> [NativeMenuEntry] {
        let config = configuration
        return organizationEntries(
            strings,
            grouping: config.layoutState.groupingMode,
            ordering: config.layoutState.orderingMode,
            includesAutoRename: false,
            setGrouping: { [weak controller = config.controller] in controller?.setTabGroupingMode($0) },
            setOrdering: { [weak controller = config.controller] in controller?.setTabOrderingMode($0) }
        )
    }

    /// The same choices for the inbox. They are its own settings and only
    /// change what the list displays.
    private func inboxEntries(_ strings: ChromeStrings) -> [NativeMenuEntry] {
        let settings = OhMyGhosttySettings.shared
        return organizationEntries(
            strings,
            grouping: settings.tabInboxGroupingMode,
            ordering: settings.tabInboxOrderingMode,
            includesAutoRename: true,
            setGrouping: { OhMyGhosttySettings.shared.tabInboxGroupingMode = $0 },
            setOrdering: { OhMyGhosttySettings.shared.tabInboxOrderingMode = $0 }
        )
    }

    private func organizationEntries(
        _ strings: ChromeStrings,
        grouping: GhosttyTabGroupingMode,
        ordering: GhosttyTabOrderingMode,
        includesAutoRename: Bool,
        setGrouping: @escaping (GhosttyTabGroupingMode) -> Void,
        setOrdering: @escaping (GhosttyTabOrderingMode) -> Void
    ) -> [NativeMenuEntry] {
        var entries: [NativeMenuEntry] = [.action(strings.groupHeader, enabled: false) {}]
        for mode in GhosttyTabGroupingMode.allCases {
            entries.append(.action(strings.groupingTitle(mode), checked: grouping == mode) { setGrouping(mode) })
        }
        entries.append(.separator)
        entries.append(.action(strings.orderHeader, enabled: false) {})
        for mode in GhosttyTabOrderingMode.allCases {
            entries.append(.action(strings.orderingTitle(mode), checked: ordering == mode) { setOrdering(mode) })
        }
        if includesAutoRename {
            entries.append(.separator)
            let isRenamingWorkspace = tabs.contains { $0.isManualRenamingTab }
            entries.append(.action(
                isRenamingWorkspace ? strings.renamingWorkspaceTabs : strings.autoRenameWorkspaceTabs,
                symbol: "sparkles",
                enabled: !isRenamingWorkspace
            ) { [weak self] in
                guard let self else { return }
                TerminalController.autoRenameWorkspaceTabs(self.tabs)
            })
        }
        return entries
    }

    private func outlineConfiguration() -> NativeTabOutlineConfiguration {
        let config = configuration
        let groups = organization.groups(
            tabs: tabs,
            grouping: config.layoutState.groupingMode,
            ordering: config.layoutState.orderingMode
        )
        return NativeTabOutlineConfiguration(
            groups: groups,
            selectedID: config.layoutState.pendingSelectedTabID ?? config.layoutState.tabSnapshot.selectedID,
            layoutState: config.layoutState,
            controller: config.controller,
            rowHeight: OhMyGhosttySettings.shared.tabRowDensity.rowHeight,
            presentation: { [weak self] in self?.presentation(for: $0, style: .chrome) }
        )
    }

    private func inboxConfiguration() -> NativeInboxConfiguration {
        let config = configuration
        let groups = isInbox ? inboxGroups() : []
        let includeHost = !groups.isEmpty && TerminalTabPresentationResolver.hasMultipleRemoteHosts(in: tabs)
        return NativeInboxConfiguration(
            groups: groups,
            selectedID: config.layoutState.pendingSelectedTabID ?? config.layoutState.tabSnapshot.selectedID,
            layoutState: config.layoutState,
            controller: config.controller,
            presentation: { [weak self] in self?.presentation(for: $0, style: .inbox, includeRemoteHost: includeHost) }
        )
    }

    private func inboxGroups() -> [GhosttyTabGroupPresentation] {
        let settings = OhMyGhosttySettings.shared
        let grouping = settings.tabInboxGroupingMode
        let ordering = settings.tabInboxOrderingMode
        let tabs = self.tabs
        let fresh = TabInboxModel.groups(
            tabs: tabs,
            grouping: grouping,
            ordering: ordering,
            organization: organization,
            activities: configuration.statusStore,
            activeWindow: TimeInterval(settings.tabInboxContinueMinutes * 60)
        )
        let freshRows = TabInboxModel.rows(fresh)
        var shown = freshRows
        // Rows must not jump under the pointer. An explicit change of the
        // grouping or ordering applies at once.
        if let displayedInbox,
           displayedInbox.grouping == grouping,
           displayedInbox.ordering == ordering,
           inbox?.isPointerHoldingOrder == true {
            shown = TabInboxModel.holding(fresh: freshRows, displayed: displayedInbox.rows)
        }
        let shownIDs = Set(shown.map(\.id))
        var headers = inboxHeaders.filter { shownIDs.contains($0.key) }
        for group in fresh { headers[group.id] = TabInboxHeader(title: group.title, icon: group.icon) }
        inboxHeaders = headers
        displayedInbox = DisplayedInboxSnapshot(grouping: grouping, ordering: ordering, rows: shown)
        inboxOrderIsPending = shown != freshRows
        inboxReleaseWorkItem?.cancel()
        inboxReleaseWorkItem = nil
        if inboxOrderIsPending {
            // The pointer may rest on the list instead of leaving it.
            let release = DispatchWorkItem { [weak self] in self?.applyPendingInboxOrder() }
            inboxReleaseWorkItem = release
            DispatchQueue.main.asyncAfter(
                deadline: .now() + NativeTabListPointer.restInterval + 0.1,
                execute: release
            )
        }
        let groups = inboxOrderIsPending ? TabInboxModel.groups(shown, headers: headers, of: tabs) : fresh
        let collapsed = configuration.layoutState.collapsedGroupIDs
        let visibleTabs = groups.flatMap { group -> [GhosttyOrganizedTab] in
            if group.title != nil, collapsed.contains(group.id) { return [] }
            return group.tabs
        }
        // `goto_tab` and row `⌘N` labels count the visible rows top-to-bottom.
        // A hidden sidebar shows none, so shortcuts stay native.
        let visible = configuration.layoutState.isSidebarVisible
        configuration.layoutState.publishInboxDisplayOrder(visible ? visibleTabs.map(\.controller) : [])
        return groups
    }

    private func forgetInboxOrder() {
        displayedInbox = nil
        inboxHeaders = [:]
        inboxOrderIsPending = false
        inboxReleaseWorkItem?.cancel()
        inboxReleaseWorkItem = nil
        configuration.layoutState.publishInboxDisplayOrder([])
    }

    /// The number `goto_tab` selects this row with: its visible place from the
    /// top in the inbox, or the native index in the Tabs view.
    private func shortcutIndex(for tab: GhosttyOrganizedTab, style: TerminalTabPresentationResolver.Style) -> Int {
        guard style == .inbox, configuration.controller.tabShortcutsFollowInbox else { return tab.actualIndex }
        return configuration.layoutState.inboxDisplayOrder.position(of: tab.id) ?? tab.actualIndex
    }

    private func presentation(
        for tab: GhosttyOrganizedTab,
        style: TerminalTabPresentationResolver.Style,
        includeRemoteHost: Bool = true
    ) -> GhosttyTabPresentation? {
        TerminalTabPresentationResolver.resolve(
            tab.controller,
            index: shortcutIndex(for: tab, style: style),
            selected: tab.id == configuration.layoutState.tabSnapshot.selectedID,
            activities: configuration.statusStore,
            icons: configuration.iconProvider,
            style: style,
            includeRemoteHost: includeRemoteHost
        )
    }
}
