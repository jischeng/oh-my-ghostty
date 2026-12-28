import AppKit
import Combine
import Darwin
import Foundation
import GhosttyKit

struct SessionRuntimeLibraryStrings: Equatable, Sendable {
    private let settings: SettingsStrings

    init(language: OhMyGhosttyLanguage) {
        settings = SettingsStrings(language: language)
    }

    func t(_ english: String, _ chinese: String) -> String {
        settings.t(english, chinese)
    }

    var windowTitle: String { t("Session Library", "会话库") }
    var endpointsHeader: String { t("ENDPOINTS", "连接目标") }
    var sessionsTitle: String { t("Sessions", "会话") }
    var refresh: String { t("Refresh", "刷新") }
    var cancel: String { t("Cancel", "取消") }
    var openExisting: String { t("Open Existing", "打开现有会话") }
    var endSession: String { t("End Session…", "结束会话…") }
    var thisMac: String { t("This Mac", "本机") }
    var running: String { t("Running", "运行中") }
    var starting: String { t("Starting", "启动中") }
    var sessionColumn: String { t("Session", "会话 ID") }
    var agentColumn: String { "Agent" }
    var conversationColumn: String { t("Conversation", "对话 ID") }
    var statusColumn: String { t("Status", "状态") }
    var workingDirectoryColumn: String { t("Working Directory", "工作目录") }
    var pidColumn: String { "PID" }
    var updatedColumn: String { t("Updated", "更新时间") }
    var openErrorTitle: String { t("Session Could Not Be Opened", "无法打开会话") }
    var endConfirmationTitle: String { t("End this session?", "结束此会话？") }
    var endConfirmationAction: String { t("End Session", "结束会话") }
    var cancelAction: String { t("Cancel", "取消") }
    var okAction: String { t("OK", "好") }
    var endErrorTitle: String { t("Could Not End Session", "无法结束会话") }
    var enqueueCloseError: String { t("Could not queue the close request.", "无法将关闭请求加入队列。") }

    func emptyCatalog(_ hasEndpoints: Bool) -> String {
        hasEndpoints
            ? t("Select an endpoint to view its sessions.", "选择一个连接目标以查看会话。")
            : t("Start a local or SSH session to add its endpoint here.",
                "先启动本地或 SSH 会话，之后会在这里显示连接目标。")
    }

    var refreshHint: String { t("Select Refresh to query this endpoint.", "选择“刷新”查询此连接目标。") }
    var connecting: String { t("Connecting and loading sessions…", "正在连接并加载会话…") }
    var noSessions: String { t("No retained sessions were found on this endpoint.", "此连接目标没有可恢复的会话。") }
    var loadFailure: String { t("Could not load sessions.", "无法加载会话。") }

    func sessionCount(_ count: Int) -> String {
        t("\(count) retained session\(count == 1 ? "" : "s")", "\(count) 个会话")
    }

    func endReason(_ value: String) -> String {
        guard settings.isChinese else { return value.replacingOccurrences(of: "_", with: " ") }
        return switch value {
        case "process_exited": "进程已退出"
        case "explicit_close": "已关闭"
        case "detached_timeout": "保留期限已到"
        case "deadline": "已到期"
        case "agent_completed": "Agent 已完成"
        case "lost": "会话已丢失"
        default: value
        }
    }

    func localizedError(_ message: String) -> String {
        let prefixes: [(String, String)] = [
            ("Could not read the saved session endpoints:", "无法读取已保存的连接目标："),
            ("Could not save the session endpoint:", "无法保存连接目标："),
            ("The session runtime helper exited with code ", "会话运行时辅助进程退出，代码为 ")
        ]
        for (english, chinese) in prefixes where message.hasPrefix(english) {
            let suffix = String(message.dropFirst(english.count))
            return t(english, chinese) + suffix
        }
        switch message {
        case "Session query timed out.":
            return t("Session query timed out.", "查询会话超时。")
        case "The endpoint returned too much session data.":
            return t("The endpoint returned too much session data.", "连接目标返回的会话数据过多。")
        case "The endpoint returned invalid session data.":
            return t("The endpoint returned invalid session data.", "连接目标返回了无效的会话数据。")
        case "Could not load sessions.":
            return t("Could not load sessions.", "无法加载会话。")
        case "This session has already ended and cannot be attached.":
            return t("This session has already ended and cannot be attached.", "此会话已结束，无法重新附加。")
        case "Could not attach the existing session in a native terminal tab.":
            return t("Could not attach the existing session in a native terminal tab.",
                     "无法在原生终端标签中附加现有会话。")
        case "The runtime version for this session is unavailable. Its remote process has not been restarted.":
            return t("The runtime version for this session is unavailable. Its remote process has not been restarted.",
                     "此会话对应的运行时版本不可用，其后台进程仍在运行且未被重启。")
        case "This session uses an incompatible terminal snapshot version. Its remote process is preserved; reopen it with the matching app version.":
            return t(
                "This session uses an incompatible terminal snapshot version. Its remote process is preserved; reopen it with the matching app version.",
                "此会话使用了不兼容的终端快照版本，其后台进程已保留，请使用匹配的应用版本重新打开。"
            )
        default:
            return settings.isChinese ? "详细信息：\(message)" : message
        }
    }

    @MainActor
    func endpointName(
        _ endpoint: SessionRuntimeCatalogEndpoint,
        registry: SSHHostRegistry = .shared
    ) -> String {
        if endpoint.descriptor.isLocal { return thisMac }
        if let connection = endpoint.descriptor.connection,
           let host = registry.host(registry.targetID(for: connection)) {
            return host.name
        }
        return endpoint.descriptor.displayEndpoint
    }
}

@MainActor
enum SessionRuntimeLibrary {
    private static var windowController: SessionRuntimeLibraryWindowController?

    static func show() {
        show(from: TerminalController.preferredParent?.window)
    }

    static func show(from parent: NSWindow?) {
        let controller = windowController ?? SessionRuntimeLibraryWindowController()
        windowController = controller
        controller.showWindow(nil)
        if let window = controller.window {
            window.title = SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language).windowTitle
            if !window.isVisible {
                if let parent, parent.isVisible {
                    window.setFrameOrigin(NSPoint(
                        x: parent.frame.midX - window.frame.width / 2,
                        y: parent.frame.midY - window.frame.height / 2
                    ))
                } else {
                    window.center()
                }
            }
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
        if controller.model.selectedEndpointID == nil {
            controller.model.selectedEndpointID = controller.model.endpoints.first?.id
        } else {
            controller.model.refreshIfSelected()
        }
    }

    @discardableResult
    static func focusExisting(
        paneID: UUID,
        in controllers: [TerminalController]? = nil
    ) -> Bool {
        let candidates = controllersIncludingParked(controllers ?? TerminalController.all)
        guard let owner = candidates.first(where: { controller in
            controller.isAvailableForWorkspace &&
                controller.surfaceTree.contains(where: { $0.id == paneID || $0.runtimeInlineSession?.pane == paneID })
        }), let surface = owner.surfaceTree.first(where: { $0.id == paneID || $0.runtimeInlineSession?.pane == paneID }) else {
            return false
        }

        let coordinator = owner.workspaceCoordinator
        if owner.workspacePresentationIsParked {
            if let current = coordinator.liveControllers.first(where: {
                $0.windowSessionID == owner.windowSessionID && !$0.workspacePresentationIsParked
            }) {
                coordinator.requestWorkspaceSwitch(to: owner.workspaceID, from: current) { outcome in
                    guard outcome == .committed else { return }
                    _ = SessionRuntimeLibrary.focusExisting(paneID: paneID, in: [owner])
                }
                return true
            }
            owner.window?.makeKeyAndOrderFront(nil)
            coordinator.didActivate(owner)
            if owner.workspacePresentationIsParked {
                if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
                owner.focusedSurface = surface
                Ghostty.moveFocus(to: surface)
                return true
            }
        }
        if coordinator.hasNonNativeFullscreen(in: owner.windowSessionID) {
            _ = coordinator.selectNonNativeTab(owner)
        } else if let window = owner.window,
                  window.tabGroup?.selectedWindow !== window {
            if owner.tabLayout == .vertical {
                owner.selectVerticalTab(owner)
            } else {
                window.tabGroup?.selectedWindow = window
                owner.markTabActivated()
                window.makeKeyAndOrderFront(nil)
            }
        }
        owner.window?.makeKeyAndOrderFront(nil)
        if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
        owner.focusedSurface = surface
        Ghostty.moveFocus(to: surface)
        return true
    }

    private static func controllersIncludingParked(_ controllers: [TerminalController]) -> [TerminalController] {
        var seen = Set<ObjectIdentifier>()
        var coordinators = Set<ObjectIdentifier>()
        let parked = controllers.compactMap { controller -> TerminalWorkspaceCoordinator? in
            let coordinator = controller.workspaceCoordinator
            return coordinators.insert(ObjectIdentifier(coordinator)).inserted ? coordinator : nil
        }.flatMap { Array($0.parked.values) }
        return (controllers + parked + Array(TerminalWorkspaceCoordinator.shared.parked.values))
            .filter { seen.insert(ObjectIdentifier($0)).inserted }
    }

    static func openPaneOwners(in controllers: [TerminalController]? = nil) -> [UUID: TerminalController] {
        let candidates = controllersIncludingParked(controllers ?? TerminalController.all)
        var result: [UUID: TerminalController] = [:]
        for candidate in candidates where candidate.isAvailableForWorkspace {
            for surface in candidate.surfaceTree {
                result[surface.id] = candidate
                if let inlinePane = surface.runtimeInlineSession?.pane {
                    result[inlinePane] = candidate
                }
            }
        }
        return result
    }

    static func occupiedPaneIDs() -> Set<UUID> {
        Set(openPaneOwners().keys).union(TerminalWorkspaceSessionStore.shared.pendingPaneIDs)
    }

    @discardableResult
    static func openExisting(
        _ session: SessionRuntimeCatalogSession,
        descriptor: SessionRuntimeDescriptor,
        from parent: NSWindow? = nil,
        controllers: [TerminalController]? = nil
    ) throws -> TerminalController? {
        let parentWindow = parent ?? TerminalController.preferredParent?.window
        guard session.isAttachable(isLocalEndpoint: descriptor.isLocal), let paneID = session.paneID else {
            throw NSError(
                domain: "OMGSessionRuntime",
                code: 10,
                userInfo: [NSLocalizedDescriptionKey: "This session has already ended and cannot be attached."]
            )
        }
        if focusExisting(paneID: paneID, in: controllers) { return nil }
        if controllers == nil, TerminalWorkspaceSessionStore.shared.revealPendingPane(paneID) { return nil }
        let inlineOwner = SessionRuntimeHandoff.shared.inlineOwner(for: paneID)
        let attachedPane = inlineOwner?.localPane ?? paneID
        if attachedPane != paneID, focusExisting(paneID: attachedPane, in: controllers) { return nil }
        var attachedDescriptor = inlineOwner?.localDescriptor ?? descriptor
        if attachedDescriptor.isLocal {
            attachedDescriptor = SessionRuntimeCatalog.resolveLocalRevisionDescriptor(
                forPaneID: attachedPane,
                fallback: attachedDescriptor
            )
        } else if attachedDescriptor.usesUnifiedRemoteHost {
            let normalization = SessionRuntimeConnections.restoreNormalization(attachedDescriptor)
            if normalization.handoffSourceDescriptor == nil {
                attachedDescriptor = normalization.descriptor
            }
        }

        guard let delegate = NSApp.delegate as? AppDelegate,
              let nativeApp = delegate.ghostty.app else {
            throw CocoaError(.featureUnsupported)
        }
        var config = Ghostty.SurfaceConfiguration()
        try attachedDescriptor.configureAttachExisting(&config)
        let targetWorkingDirectory = inlineOwner?.localDescriptor?.launchWorkingDirectory
            ?? session.workingDirectory ?? descriptor.launchWorkingDirectory
        config.workingDirectory = targetWorkingDirectory
        if attachedDescriptor.isLocal,
           let savedWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(targetWorkingDirectory) {
            config.environmentVariables[
                SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey
            ] = savedWorkingDirectory
        }
        let surface = Ghostty.SurfaceView(nativeApp, baseConfig: config, uuid: attachedPane)
        let tree = SplitTree<Ghostty.SurfaceView>(view: surface)
        if let controller = TerminalController.newTab(
            delegate.ghostty,
            from: parentWindow,
            withSurfaceTree: tree
        ) {
            return controller
        }
        if parentWindow == nil {
            return TerminalController.newWindow(delegate.ghostty, tree: tree)
        }
        throw NSError(
            domain: "OMGSessionRuntime",
            code: 11,
            userInfo: [NSLocalizedDescriptionKey: "Could not attach the existing session in a native terminal tab."]
        )
    }
}

@MainActor
private final class SessionRuntimeLibraryWindowController: NSWindowController, NSWindowDelegate {
    let model = SessionRuntimeLibraryModel()

    init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1_040, height: 650),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language).windowTitle
        window.isOpaque = true
        window.backgroundColor = .windowBackgroundColor
        window.minSize = NSSize(width: 780, height: 440)
        window.center()
        super.init(window: window)
        window.delegate = self
        window.contentViewController = SessionRuntimeLibraryViewController(model: model)
        window.isReleasedWhenClosed = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func windowWillClose(_ notification: Notification) {
        model.cancelRefresh()
    }
}

@MainActor
private final class SessionRuntimeLibraryViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    private let model: SessionRuntimeLibraryModel
    private let split = NSSplitView()
    private let endpointTable = NSTableView()
    private let sessionTable = NSTableView()
    private let endpointScroll = NSScrollView()
    private let sessionScroll = NSScrollView()
    private let endpointHeader = NSTextField(labelWithString: "ENDPOINTS")
    private let titleLabel = NSTextField(labelWithString: "Sessions")
    private let selectedEndpointLabel = NSTextField(labelWithString: "")
    private let statusLabel = NSTextField(labelWithString: "")
    private let refreshButton = NSButton(title: "Refresh", target: nil, action: nil)
    private let openButton = NSButton(title: "Open Existing", target: nil, action: nil)
    private let endButton = NSButton(title: "End Session…", target: nil, action: nil)
    private var observers: Set<AnyCancellable> = []
    private var selectingEndpoint = false
    private var refreshScheduled = false
    private var renderedEndpointKeys: [String] = []
    private var renderedSessions: [SessionRuntimeCatalogSession] = []
    private var renderedLanguage: OhMyGhosttyLanguage?
    private var strings: SessionRuntimeLibraryStrings {
        SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language)
    }

    init(model: SessionRuntimeLibraryModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func loadView() {
        let root = NativeSettingsCanvas()
        view = root

        configureEndpointTable()
        configureSessionTable()
        configureControls()

        split.isVertical = true
        split.dividerStyle = .thin
        split.addArrangedSubview(makeEndpointPane())
        split.addArrangedSubview(makeSessionPane())
        split.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(split)
        NSLayoutConstraint.activate([
            split.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            split.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            split.topAnchor.constraint(equalTo: root.topAnchor),
            split.bottomAnchor.constraint(equalTo: root.bottomAnchor)
        ])
        split.setHoldingPriority(.defaultHigh, forSubviewAt: 0)
        split.setPosition(230, ofDividerAt: 0)
        bindModel()
        refreshViews()
    }

    private func configureEndpointTable() {
        endpointHeader.stringValue = strings.endpointsHeader
        endpointTable.headerView = nil
        endpointTable.style = .plain
        endpointTable.selectionHighlightStyle = .regular
        endpointTable.focusRingType = .none
        endpointTable.rowHeight = 36
        endpointTable.intercellSpacing = NSSize(width: 0, height: 2)
        endpointTable.backgroundColor = .clear
        endpointTable.allowsEmptySelection = true
        endpointTable.allowsMultipleSelection = false
        endpointTable.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        endpointTable.dataSource = self
        endpointTable.delegate = self
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("endpoint"))
        column.resizingMask = .autoresizingMask
        endpointTable.addTableColumn(column)
    }

    private func configureSessionTable() {
        sessionTable.style = .plain
        sessionTable.selectionHighlightStyle = .regular
        sessionTable.focusRingType = .none
        sessionTable.rowHeight = 32
        sessionTable.intercellSpacing = NSSize(width: 0, height: 1)
        sessionTable.backgroundColor = .clear
        sessionTable.usesAlternatingRowBackgroundColors = false
        sessionTable.gridStyleMask = []
        sessionTable.allowsEmptySelection = true
        sessionTable.allowsMultipleSelection = false
        sessionTable.doubleAction = #selector(openSelectedSession)
        sessionTable.target = self
        sessionTable.dataSource = self
        sessionTable.delegate = self
        for (identifier, title, width) in [
            ("session", strings.sessionColumn, CGFloat(100)),
            ("agent", strings.agentColumn, CGFloat(96)),
            ("conversation", strings.conversationColumn, CGFloat(190)),
            ("status", strings.statusColumn, CGFloat(120)),
            ("cwd", strings.workingDirectoryColumn, CGFloat(310)),
            ("pid", strings.pidColumn, CGFloat(68)),
            ("updated", strings.updatedColumn, CGFloat(140))
        ] {
            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(identifier))
            column.title = title
            column.width = width
            sessionTable.addTableColumn(column)
        }
    }

    private func configureControls() {
        titleLabel.stringValue = strings.sessionsTitle
        endpointHeader.font = .systemFont(ofSize: 11, weight: .semibold)
        endpointHeader.textColor = .secondaryLabelColor
        titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
        selectedEndpointLabel.font = .systemFont(ofSize: 12, weight: .medium)
        selectedEndpointLabel.textColor = .secondaryLabelColor
        statusLabel.font = .systemFont(ofSize: 12)
        statusLabel.textColor = .secondaryLabelColor
        refreshButton.bezelStyle = .rounded
        refreshButton.target = self
        refreshButton.action = #selector(refreshOrCancel)
        openButton.bezelStyle = .rounded
        openButton.keyEquivalent = "\r"
        openButton.target = self
        openButton.action = #selector(openSelectedSession)
        endButton.bezelStyle = .rounded
        endButton.target = self
        endButton.action = #selector(endSelectedSession)
    }

    private func makeEndpointPane() -> NSView {
        let pane = NSView()
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        pane.addSubview(stack)
        endpointScroll.documentView = endpointTable
        endpointScroll.hasVerticalScroller = true
        endpointScroll.autohidesScrollers = true
        endpointScroll.drawsBackground = false
        endpointScroll.borderType = .noBorder
        endpointScroll.focusRingType = .none
        endpointScroll.translatesAutoresizingMaskIntoConstraints = false
        endpointHeader.translatesAutoresizingMaskIntoConstraints = false
        let headerContainer = NSView()
        headerContainer.translatesAutoresizingMaskIntoConstraints = false
        headerContainer.addSubview(endpointHeader)
        stack.addArrangedSubview(headerContainer)
        stack.addArrangedSubview(endpointScroll)
        NSLayoutConstraint.activate([
            headerContainer.heightAnchor.constraint(equalToConstant: 20),
            endpointHeader.leadingAnchor.constraint(equalTo: headerContainer.leadingAnchor, constant: 6),
            endpointHeader.trailingAnchor.constraint(equalTo: headerContainer.trailingAnchor),
            endpointHeader.centerYAnchor.constraint(equalTo: headerContainer.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 10),
            stack.trailingAnchor.constraint(equalTo: pane.trailingAnchor, constant: -10),
            stack.topAnchor.constraint(equalTo: pane.topAnchor, constant: 14),
            stack.bottomAnchor.constraint(equalTo: pane.bottomAnchor, constant: -12),
            headerContainer.widthAnchor.constraint(equalTo: stack.widthAnchor),
            endpointScroll.widthAnchor.constraint(equalTo: stack.widthAnchor),
            endpointScroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 180)
        ])
        return pane
    }

    private func makeSessionPane() -> NSView {
        let pane = NSView()
        let titleRow = NSStackView(views: [titleLabel, selectedEndpointLabel, NSView(), refreshButton])
        titleRow.orientation = .horizontal
        titleRow.alignment = .firstBaseline
        titleRow.spacing = 10
        titleRow.translatesAutoresizingMaskIntoConstraints = false

        statusLabel.maximumNumberOfLines = 1
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        sessionScroll.documentView = sessionTable
        sessionScroll.hasVerticalScroller = true
        sessionScroll.hasHorizontalScroller = true
        sessionScroll.autohidesScrollers = true
        sessionScroll.drawsBackground = false
        sessionScroll.borderType = .noBorder
        sessionScroll.focusRingType = .none
        sessionScroll.translatesAutoresizingMaskIntoConstraints = false

        let actionRow = NSStackView(views: [NSView(), endButton, openButton])
        actionRow.orientation = .horizontal
        actionRow.alignment = .centerY
        actionRow.spacing = 8
        actionRow.translatesAutoresizingMaskIntoConstraints = false

        pane.addSubview(titleRow)
        pane.addSubview(statusLabel)
        pane.addSubview(sessionScroll)
        pane.addSubview(actionRow)
        NSLayoutConstraint.activate([
            titleRow.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 20),
            titleRow.trailingAnchor.constraint(equalTo: pane.trailingAnchor, constant: -20),
            titleRow.topAnchor.constraint(equalTo: pane.topAnchor, constant: 15),
            statusLabel.leadingAnchor.constraint(equalTo: titleRow.leadingAnchor),
            statusLabel.trailingAnchor.constraint(equalTo: titleRow.trailingAnchor),
            statusLabel.topAnchor.constraint(equalTo: titleRow.bottomAnchor, constant: 6),
            statusLabel.heightAnchor.constraint(equalToConstant: 18),
            sessionScroll.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 20),
            sessionScroll.trailingAnchor.constraint(equalTo: pane.trailingAnchor, constant: -20),
            sessionScroll.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 10),
            actionRow.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 20),
            actionRow.trailingAnchor.constraint(equalTo: pane.trailingAnchor, constant: -20),
            actionRow.topAnchor.constraint(equalTo: sessionScroll.bottomAnchor, constant: 12),
            actionRow.bottomAnchor.constraint(equalTo: pane.bottomAnchor, constant: -16)
        ])
        return pane
    }

    private func bindModel() {
        model.objectWillChange.sink { [weak self] _ in self?.scheduleRefreshViews() }.store(in: &observers)
        SSHHostRegistry.shared.objectWillChange.sink { [weak self] _ in self?.scheduleRefreshViews() }.store(in: &observers)
        OhMyGhosttySettings.shared.$language.sink { [weak self] _ in self?.scheduleRefreshViews() }.store(in: &observers)
    }

    private func scheduleRefreshViews() {
        guard isViewLoaded, !refreshScheduled else { return }
        refreshScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.refreshScheduled = false
            self.refreshViews()
        }
    }

    private func refreshViews() {
        guard isViewLoaded else { return }
        let language = OhMyGhosttySettings.shared.language
        let languageChanged = renderedLanguage != language
        renderedLanguage = language

        let endpointKeys = model.endpoints.map { "\($0.id):\(strings.endpointName($0))" }
        if endpointKeys != renderedEndpointKeys || languageChanged {
            renderedEndpointKeys = endpointKeys
            endpointTable.reloadData()
        }
        endpointHeader.stringValue = strings.endpointsHeader
        titleLabel.stringValue = strings.sessionsTitle
        if languageChanged {
            for (identifier, title) in [
                ("session", strings.sessionColumn),
                ("agent", strings.agentColumn),
                ("conversation", strings.conversationColumn),
                ("status", strings.statusColumn),
                ("cwd", strings.workingDirectoryColumn),
                ("pid", strings.pidColumn),
                ("updated", strings.updatedColumn)
            ] {
                sessionTable.tableColumn(withIdentifier: NSUserInterfaceItemIdentifier(identifier))?.title = title
            }
        }
        if model.sessions != renderedSessions || languageChanged {
            renderedSessions = model.sessions
            sessionTable.reloadData()
        }
        selectingEndpoint = true
        if let id = model.selectedEndpointID,
           let row = model.endpoints.firstIndex(where: { $0.id == id }) {
            if endpointTable.selectedRow != row {
                endpointTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            }
        } else if endpointTable.selectedRow >= 0 {
            endpointTable.deselectAll(nil)
        }
        selectingEndpoint = false

        selectedEndpointLabel.stringValue = model.selectedEndpoint.map { strings.endpointName($0) } ?? ""
        refreshButton.title = model.isLoading ? strings.cancel : strings.refresh
        openButton.title = strings.openExisting
        endButton.title = strings.endSession
        let selectedSession = model.sessions.first { $0.id == model.selectedSessionID }
        let isLocalEndpoint = model.selectedEndpoint?.descriptor.isLocal == true
        let canActOnSession: Bool
        if case .loaded = model.loadState { canActOnSession = true } else { canActOnSession = false }
        openButton.isEnabled = canActOnSession &&
            selectedSession?.isAttachable(isLocalEndpoint: isLocalEndpoint) == true
        endButton.isEnabled = canActOnSession &&
            selectedSession?.isClosable(isLocalEndpoint: isLocalEndpoint) == true

        var statusText = ""
        var isError = false
        switch model.loadState {
        case .idle:
            if model.selectedEndpoint == nil {
                statusText = strings.emptyCatalog(model.endpoints.isEmpty)
            } else {
                statusText = strings.refreshHint
            }
        case .loading:
            statusText = strings.connecting
        case .loaded:
            statusText = model.sessions.isEmpty
                ? strings.noSessions
                : strings.sessionCount(model.sessions.count)
        case .failed(let message):
            statusText = "\(strings.loadFailure) \(strings.localizedError(message))"
            isError = true
        }
        if !isError, let persistenceError = model.persistenceError {
            statusText = strings.localizedError(persistenceError)
            isError = true
        }
        statusLabel.stringValue = statusText
        statusLabel.toolTip = statusText
        statusLabel.textColor = isError ? .systemRed : .secondaryLabelColor
        view.window?.title = strings.windowTitle
    }

    func numberOfRows(in tableView: NSTableView) -> Int {
        tableView === endpointTable ? model.endpoints.count : model.sessions.count
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        SessionLibrarySelectionRowView(isEndpointList: tableView === endpointTable)
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard let identifier = tableColumn?.identifier.rawValue else { return nil }
        if tableView === endpointTable {
            guard model.endpoints.indices.contains(row) else { return nil }
            let endpoint = model.endpoints[row]
            return makeEndpointCell(endpoint: endpoint)
        }
        guard model.sessions.indices.contains(row) else { return nil }
        let session = model.sessions[row]
        switch identifier {
        case "session":
            return makeSessionTextCell(
                identifier: identifier,
                text: String(session.id.prefix(8)),
                font: .monospacedSystemFont(ofSize: 12, weight: .medium),
                color: .labelColor
            )
        case "agent":
            return makeSessionTextCell(
                identifier: identifier,
                text: session.agentLabel ?? "—",
                font: .systemFont(ofSize: 12.5, weight: session.agentLabel != nil ? .medium : .regular),
                color: session.agentLabel != nil ? .labelColor : .tertiaryLabelColor
            )
        case "conversation":
            return makeSessionTextCell(
                identifier: identifier,
                text: session.resume?.conversationID ?? "—",
                font: .systemFont(ofSize: 12),
                color: session.resume?.conversationID != nil ? .secondaryLabelColor : .tertiaryLabelColor
            )
        case "status":
            return makeSessionStatusCell(session: session)
        case "cwd":
            return makeSessionTextCell(
                identifier: identifier,
                text: session.workingDirectory ?? "—",
                font: .systemFont(ofSize: 12),
                color: session.workingDirectory != nil ? .secondaryLabelColor : .tertiaryLabelColor,
                lineBreakMode: .byTruncatingMiddle
            )
        case "pid":
            return makeSessionTextCell(
                identifier: identifier,
                text: session.pid.map(String.init) ?? "—",
                font: .monospacedDigitSystemFont(ofSize: 12, weight: .regular),
                color: .secondaryLabelColor
            )
        case "updated":
            return makeSessionTextCell(
                identifier: identifier,
                text: Self.dateFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(session.updatedAt))),
                font: .monospacedDigitSystemFont(ofSize: 12, weight: .regular),
                color: .secondaryLabelColor
            )
        default:
            return nil
        }
    }

    private func makeEndpointCell(endpoint: SessionRuntimeCatalogEndpoint) -> NSView {
        let cell = NSTableCellView()
        let iconView = NSImageView()
        let symbol = endpoint.descriptor.isLocal ? "laptopcomputer" : "server.rack"
        iconView.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            .flatMap { $0.withSymbolConfiguration(.init(pointSize: 13, weight: .medium)) }
        iconView.contentTintColor = .secondaryLabelColor
        iconView.imageScaling = .scaleProportionallyDown

        let label = NSTextField(labelWithString: strings.endpointName(endpoint))
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingTail

        let row = NSStackView(views: [iconView, label])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 8
        row.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(row)
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 18),
            iconView.heightAnchor.constraint(equalToConstant: 18),
            row.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 10),
            row.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -10),
            row.centerYAnchor.constraint(equalTo: cell.centerYAnchor)
        ])
        return cell
    }

    private func makeSessionTextCell(
        identifier: String,
        text: String,
        font: NSFont,
        color: NSColor,
        lineBreakMode: NSLineBreakMode = .byTruncatingTail
    ) -> NSView {
        let cell = NSTableCellView()
        let label = NSTextField(labelWithString: text)
        label.font = font
        label.textColor = color
        label.lineBreakMode = lineBreakMode
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
            label.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -4),
            label.centerYAnchor.constraint(equalTo: cell.centerYAnchor)
        ])
        return cell
    }

    private func makeSessionStatusCell(session: SessionRuntimeCatalogSession) -> NSView {
        let isLocalEndpoint = model.selectedEndpoint?.descriptor.isLocal == true
        let isResumableLocal = isLocalEndpoint && session.ended == "lost"
        let isActiveOrResumable = session.ended == nil || isResumableLocal
        let cell = NSTableCellView()
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3.5
        let dotColor: NSColor = if session.ended == nil {
            .systemGreen
        } else if isResumableLocal {
            .systemOrange
        } else {
            .tertiaryLabelColor
        }
        dot.layer?.backgroundColor = dotColor.cgColor
        dot.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(
            labelWithString: session.statusLabel(using: strings, isLocalEndpoint: isLocalEndpoint)
        )
        if let pane = session.paneID, let owner = SessionRuntimeLibrary.openPaneOwners()[pane] {
            let workspace = owner.workspaceCoordinator.store.workspace(owner.workspaceID).name
            label.stringValue = strings.t("Open · \(workspace)", "已打开 · \(workspace)")
            label.toolTip = strings.t("Go to the original pane in \(workspace)", "跳转到“\(workspace)”中的原窗格")
        }
        label.font = .systemFont(ofSize: 12, weight: isActiveOrResumable ? .medium : .regular)
        label.textColor = isActiveOrResumable ? .labelColor : .secondaryLabelColor
        label.lineBreakMode = .byTruncatingTail

        let row = NSStackView(views: [dot, label])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 6
        row.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(row)
        NSLayoutConstraint.activate([
            dot.widthAnchor.constraint(equalToConstant: 7),
            dot.heightAnchor.constraint(equalToConstant: 7),
            row.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
            row.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -4),
            row.centerYAnchor.constraint(equalTo: cell.centerYAnchor)
        ])
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard let table = notification.object as? NSTableView else { return }
        if table === endpointTable, !selectingEndpoint {
            let row = endpointTable.selectedRow
            model.selectedEndpointID = model.endpoints.indices.contains(row) ? model.endpoints[row].id : nil
        } else if table === sessionTable {
            let row = sessionTable.selectedRow
            model.selectSession(model.sessions.indices.contains(row) ? model.sessions[row] : nil)
        }
    }

    @objc private func refreshOrCancel() {
        if model.isLoading { model.cancelRefresh() } else { model.refresh() }
    }

    @objc private func openSelectedSession() {
        guard let endpoint = model.selectedEndpoint,
              let session = model.sessions.first(where: { $0.id == model.selectedSessionID }) else { return }
        do {
            _ = try SessionRuntimeLibrary.openExisting(
                session,
                descriptor: endpoint.descriptor,
                from: TerminalController.preferredParent?.window
            )
        } catch {
            showError(strings.openErrorTitle, message: strings.localizedError(error.localizedDescription))
        }
    }

    @objc private func endSelectedSession() {
        guard let endpoint = model.selectedEndpoint,
              let session = model.sessions.first(where: { $0.id == model.selectedSessionID }),
              session.isClosable(isLocalEndpoint: endpoint.descriptor.isLocal) else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = strings.endConfirmationTitle
        let endpointName = strings.endpointName(endpoint)
        alert.informativeText = strings.t(
            "This ends session \(session.id) on \(endpointName). If the endpoint is disconnected, the request will wait until it reconnects.",
            "这会结束 \(endpointName) 上的会话 \(session.id)。如果连接断开，请求会在连接恢复后发送。"
        )
        alert.addButton(withTitle: strings.endConfirmationAction)
        alert.addButton(withTitle: strings.cancelAction)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        do {
            try model.end(session)
        } catch {
            showError(strings.endErrorTitle, message: "\(strings.enqueueCloseError) \(error.localizedDescription)")
        }
    }

    private func showError(_ title: String, message: String) {
        guard let window = view.window else { return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: strings.okAction)
        alert.beginSheetModal(for: window)
    }

    private static let dateFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter
    }()
}

final class SessionLibrarySelectionRowView: NativeHoverRowView {
    private let isEndpointList: Bool

    init(isEndpointList: Bool) {
        self.isEndpointList = isEndpointList
        super.init(frame: .zero)
        wantsLayer = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var interiorBackgroundStyle: NSView.BackgroundStyle { .normal }

    override func drawSelection(in dirtyRect: NSRect) {
        guard selectionHighlightStyle != .none else { return }
        let theme = OMGNativeTheme.resolve(for: self)
        theme.selectedFill.setFill()
        let insetX: CGFloat = isEndpointList ? 2 : 0
        let radius: CGFloat = isEndpointList ? 7 : 5
        NSBezierPath(roundedRect: bounds.insetBy(dx: insetX, dy: 1), xRadius: radius, yRadius: radius).fill()
    }
}

struct SessionRuntimeBackgroundItem: Equatable, Identifiable, Sendable {
    let id: String
    let session: SessionRuntimeCatalogSession
    let descriptor: SessionRuntimeDescriptor
    let workspaceID: String?
    let agent: String?
    let sshDestination: String?
    let workingDirectory: String?
    let isMobileCreated: Bool

    var isRunning: Bool { session.ended == nil && session.pid != nil }
    var isPaused: Bool { descriptor.isLocal && session.isPausedLocalCandidate }

    @MainActor
    func closeConfirmation(using strings: SessionRuntimeLibraryStrings) -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = isPaused
            ? strings.t("Remove this paused session?", "移除此暂停的会话？")
            : strings.endConfirmationTitle
        let endpoint = descriptor.isLocal ? strings.thisMac : descriptor.displayEndpoint
        let effect = isPaused
            ? strings.t("Its saved history will be removed. You won't be able to restore this session.",
                        "这会删除保存的历史记录，此会话将无法恢复。")
            : strings.t("This stops the session and its running processes. It cannot be undone.",
                        "这会结束会话和其中正在运行的进程，此操作无法撤销。")
        let delay = descriptor.isLocal ? "" : strings.t(
            " If disconnected, the request will be sent on reconnection.",
            "如果连接断开，请求会在连接恢复后发送。"
        )
        let identity = [endpoint, sshDestination, workingDirectory, String(session.id.prefix(8))]
            .compactMap { $0 }.joined(separator: " · ")
        alert.informativeText = "\(identity)\n\n\(effect)\(delay)"
        alert.addButton(withTitle: strings.cancelAction)
        let action = isPaused ? strings.t("Remove Session", "移除会话") : strings.endConfirmationAction
        alert.addButton(withTitle: action).hasDestructiveAction = true
        return alert
    }
}

@MainActor
final class SessionRuntimeBackgroundStore: ObservableObject {
    static let shared = SessionRuntimeBackgroundStore()

    @Published private(set) var items: [SessionRuntimeBackgroundItem] = []
    var isEnabledInTests = false
    private var monitoringConfigured = false
    private var timer: Timer?
    private var activeUIObservers: Set<UUID> = []
    private var directoryWatchers: [String: (fd: Int32, source: DispatchSourceFileSystemObject)] = [:]
    private var directoryRefreshWork: DispatchWorkItem?
    private var refreshScheduled = false
    private var refreshTask: Task<Void, Never>?
    private var suppressedSessionIDs: Set<String> = []
    private var observers: Set<AnyCancellable> = []

    var activeSubscriberCount: Int { activeUIObservers.count }
    var isPollingTimerRunning: Bool { timer != nil }

    private struct MobileSessionMeta: Decodable, Sendable {
        let generation: String
        let workspace: String
        let agent: String
        let project: String?
    }

    init(enabledInTests: Bool = false) {
        self.isEnabledInTests = enabledInTests
        guard !OMGApplicationEnvironment.isRunningTests || enabledInTests else { return }
        startMonitoringIfNeeded()
    }

    func startMonitoringIfNeeded() {
        guard !OMGApplicationEnvironment.isRunningTests || isEnabledInTests else { return }
        guard !monitoringConfigured else { return }
        monitoringConfigured = true
        startMonitoring()
    }

    func beginUIObservation() -> UUID {
        let token = UUID()
        activeUIObservers.insert(token)
        startMonitoringIfNeeded()
        updatePollingTimerState()
        refresh()
        return token
    }

    func endUIObservation(_ token: UUID) {
        guard activeUIObservers.remove(token) != nil else { return }
        updatePollingTimerState()
    }

    private func updatePollingTimerState() {
        guard !OMGApplicationEnvironment.isRunningTests || isEnabledInTests else {
            timer?.invalidate()
            timer = nil
            return
        }
        if activeUIObservers.isEmpty {
            timer?.invalidate()
            timer = nil
        } else if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.refresh()
                }
            }
        }
    }

    private func scheduleDirectoryEventRefresh() {
        guard directoryRefreshWork == nil else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.directoryRefreshWork = nil
            self.refresh()
        }
        directoryRefreshWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    private func updateWatchedDirectories(_ paths: Set<String>) {
        guard !OMGApplicationEnvironment.isRunningTests || isEnabledInTests else { return }
        for (path, entry) in directoryWatchers where !paths.contains(path) {
            directoryWatchers.removeValue(forKey: path)
            entry.source.cancel()
        }
        for path in paths where directoryWatchers[path] == nil {
            let fd = Darwin.open(path, O_EVTONLY)
            guard fd >= 0 else { continue }
            let source = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: fd,
                eventMask: [.write, .rename, .delete],
                queue: .main
            )
            source.setEventHandler { [weak self] in
                self?.scheduleDirectoryEventRefresh()
            }
            source.setCancelHandler {
                Darwin.close(fd)
            }
            directoryWatchers[path] = (fd, source)
            source.resume()
        }
    }

    private func startMonitoring() {
        SessionRuntimeCatalog.shared.$endpoints
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &observers)
        SessionRuntimeCloseQueue.shared.$requests
            .sink { [weak self] requests in
                guard let self else { return }
                let paneIDs = requests.map(\.pane)
                if !paneIDs.isEmpty {
                    self.suppressClosing(paneIDs: paneIDs)
                }
                self.refresh()
            }
            .store(in: &observers)
        NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
            .sink { [weak self] _ in self?.refresh() }
            .store(in: &observers)
        NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)
            .sink { [weak self] notification in
                guard (notification.object as? NSWindow)?.windowController is TerminalController else { return }
                self?.refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                    self?.refresh()
                }
            }
            .store(in: &observers)
        refresh()
    }

    func markOpened(paneID: UUID) {
        objectWillChange.send()
    }

    /// Synchronously hides sessions that are being explicitly closed so they
    /// never flash as detached background sessions while `omgd close-local`
    /// finishes asynchronously.
    func suppressClosing(paneIDs: [UUID]) {
        guard !paneIDs.isEmpty else { return }
        let rawIDs = Set(paneIDs.map { $0.uuidString.lowercased() })
        suppressedSessionIDs.formUnion(rawIDs)
        let filtered = items.filter { !rawIDs.contains($0.session.id.lowercased()) }
        if filtered.count != items.count {
            items = filtered
        }
    }

    func unsuppressClosing(paneIDs: [UUID]) {
        guard !paneIDs.isEmpty else { return }
        let rawIDs = Set(paneIDs.map { $0.uuidString.lowercased() })
        suppressedSessionIDs.subtract(rawIDs)
    }

    func replaceItemsForTesting(_ newItems: [SessionRuntimeBackgroundItem]) {
        items = newItems
    }

    func close(_ item: SessionRuntimeBackgroundItem, queue: SessionRuntimeCloseQueue? = nil) throws -> Bool {
        let queue = queue ?? .shared
        guard let paneID = item.session.paneID,
              item.session.isClosable(isLocalEndpoint: item.descriptor.isLocal),
              !SessionRuntimeLibrary.occupiedPaneIDs().contains(paneID),
              !SessionRuntimeDeferredCloseRegistry.shared.pendingPaneIDs.contains(paneID),
              !queue.requests.contains(where: { $0.pane == paneID }),
              !item.descriptor.isLocal || items.contains(where: {
                  $0.id == item.id && $0.isPaused == item.isPaused
              }) else { return false }
        try queue.enqueue([SessionRuntimeCloseRequest(pane: paneID, descriptor: item.descriptor)])
        suppressClosing(paneIDs: [paneID])
        queue.retry()
        return true
    }

    nonisolated private static func processArgv(_ pid: Int32) -> [String]? {
        guard pid > 1 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size: Int = 32 * 1024
        var buf = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size >= 4 else { return nil }
        let argc = buf.withUnsafeBytes { $0.load(as: Int32.self) }
        guard argc > 0, argc <= 512 else { return nil }
        var cursor = 4
        while cursor < size && buf[cursor] != 0 { cursor += 1 }
        while cursor < size && buf[cursor] == 0 { cursor += 1 }
        var args: [String] = []
        args.reserveCapacity(min(Int(argc), 64))
        for _ in 0..<argc {
            guard cursor < size else { break }
            let start = cursor
            while cursor < size && buf[cursor] != 0 { cursor += 1 }
            guard let arg = String(bytes: buf[start..<cursor], encoding: .utf8) else { return nil }
            args.append(arg)
            cursor += 1
        }
        return args.isEmpty ? nil : args
    }

    nonisolated private static func parseSSHDestination(_ argv: [String]) -> String? {
        guard let first = argv.first else { return nil }
        let exe = URL(fileURLWithPath: first).lastPathComponent
        guard exe == "ssh" else { return nil }
        let flags = Set("46AaCfGgKkMNnqsTtVvXxYy")
        let values = Set("BbcDEeFIiJLlmOoPpQRSWw")
        let nonInteractive = Set("GNOQTVWfns")
        let args = Array(argv.dropFirst())
        var idx = 0
        var forcedTTY = false
        while idx < args.count {
            let arg = args[idx]
            if arg == "--" {
                idx += 1
                break
            }
            if !arg.hasPrefix("-") || arg == "-" {
                break
            }
            var chars = arg.dropFirst()[...]
            while let ch = chars.popFirst() {
                if nonInteractive.contains(ch) { return nil }
                if ch == "t" { forcedTTY = true }
                if values.contains(ch) {
                    let value: String
                    if chars.isEmpty {
                        idx += 1
                        guard idx < args.count else { return nil }
                        value = args[idx]
                    } else {
                        value = String(chars)
                    }
                    if ch == "o" {
                        let lower = value.trimmingCharacters(in: .whitespaces).lowercased()
                        if lower.hasPrefix("batchmode=yes") ||
                            lower.hasPrefix("controlmaster=check") ||
                            (lower.hasPrefix("remotecommand=") && lower != "remotecommand=none") {
                            return nil
                        }
                    }
                    break
                }
                if !flags.contains(ch) { return nil }
            }
            idx += 1
        }
        guard idx < args.count else { return nil }
        let destination = args[idx].trimmingCharacters(in: .whitespaces)
        guard !destination.isEmpty, !destination.hasPrefix("-") else { return nil }
        let trailing = args[(idx + 1)...]
        if !trailing.isEmpty && !forcedTTY {
            return nil
        }
        return destination
    }

    nonisolated private static func listScopedPIDs(type: Int32, typeInfo: UInt32, limit: Int = 64) -> [Int32] {
        var buffer = [Int32](repeating: 0, count: limit)
        let bytes = proc_listpids(
            UInt32(type),
            typeInfo,
            &buffer,
            Int32(limit * MemoryLayout<Int32>.size)
        )
        guard bytes > 0 else { return [] }
        let count = min(limit, Int(bytes) / MemoryLayout<Int32>.size)
        return buffer.prefix(count).filter { $0 > 1 }
    }

    nonisolated static func activeSSHDestinations(forLeaderPIDs leaders: Set<Int>) -> [Int: String] {
        guard !leaders.isEmpty else { return [:] }
        let bsdSize = Int32(MemoryLayout<proc_bsdinfo>.size)
        var result: [Int: String] = [:]
        for leader in leaders {
            guard leader > 1, let leaderPID = Int32(exactly: leader) else { continue }
            var candidates: [Int32] = []
            var seen = Set<Int32>()
            func appendCandidate(_ pid: Int32) {
                if pid > 1, seen.insert(pid).inserted {
                    candidates.append(pid)
                }
            }

            var bsdInfo = proc_bsdinfo()
            if proc_pidinfo(leaderPID, PROC_PIDTBSDINFO, 0, &bsdInfo, bsdSize) == bsdSize {
                let fgPgid = Int32(bitPattern: bsdInfo.e_tpgid)
                if fgPgid > 1 && fgPgid != leaderPID {
                    appendCandidate(fgPgid)
                    for pid in listScopedPIDs(type: PROC_PGRP_ONLY, typeInfo: UInt32(fgPgid)).sorted(by: >) {
                        appendCandidate(pid)
                    }
                }
            }

            appendCandidate(leaderPID)
            let directChildren = listScopedPIDs(type: PROC_PPID_ONLY, typeInfo: UInt32(leaderPID)).sorted(by: >)
            for child in directChildren {
                appendCandidate(child)
                for grandChild in listScopedPIDs(type: PROC_PPID_ONLY, typeInfo: UInt32(child), limit: 16).sorted(by: >) {
                    appendCandidate(grandChild)
                }
            }

            for pid in candidates {
                if let argv = processArgv(pid), let dest = parseSSHDestination(argv) {
                    result[leader] = dest
                    break
                }
            }
        }
        return result
    }

    func refresh() {
        guard !OMGApplicationEnvironment.isRunningTests || isEnabledInTests else { return }
        guard !refreshScheduled else { return }
        refreshScheduled = true
        refreshTask?.cancel()
        DispatchQueue.main.async { [weak self] in self?.scanBackgroundSessions() }
    }

    private func scanBackgroundSessions() {
        refreshScheduled = false
        let fallback = SessionRuntimeCatalog.shared.endpoints.first(where: { $0.descriptor.isLocal })?.descriptor
        let supportURL = OMGApplicationEnvironment.applicationSupportURL()
        refreshTask = Task.detached(priority: .utility) { [weak self] in
            let root = SessionRuntimeConnections.localChannelStateDirectory(applicationSupportRoot: supportURL)
            let sessions = root.appendingPathComponent("sessions", isDirectory: true)
            let watchPaths = Set([root.deletingLastPathComponent(), root, sessions]
                .filter { FileManager.default.fileExists(atPath: $0.path) }.map(\.path))
            let descriptor = SessionRuntimeCatalog.compatibleLocalDescriptors(
                policy: SessionRuntimePolicy(), applicationSupportRoot: supportURL
            ).first ?? fallback
            let items = descriptor.map {
                Self.readSessions(in: sessions, descriptor: $0, supportURL: supportURL)
            } ?? []
            guard !Task.isCancelled else { return }
            await self?.publish(items, watchPaths: watchPaths)
        }
    }

    nonisolated private static func readSessions(
        in directory: URL, descriptor: SessionRuntimeDescriptor, supportURL: URL
    ) -> [SessionRuntimeBackgroundItem] {
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
        ) else { return [] }
        let currentBoot = SessionRuntimeCatalogSession.currentBootTime
        let decoder = JSONDecoder()
        let mobileFile = supportURL.appendingPathComponent("mobile-sessions.json")
        let mobileMap = (try? Data(contentsOf: mobileFile))
            .flatMap { try? decoder.decode([String: MobileSessionMeta].self, from: $0) } ?? [:]
        var sessions: [SessionRuntimeCatalogSession] = []
        var seen = Set<String>()
        for entry in entries where entry.pathExtension == "json" {
            guard !Task.isCancelled else { return [] }
            let closed = entry.deletingPathExtension().appendingPathExtension("closed")
            guard !FileManager.default.fileExists(atPath: closed.path),
                  let data = try? Data(contentsOf: entry), data.count <= 65_536,
                  let record = try? decoder.decode(SessionRuntimeCatalogSession.self, from: data),
                  let session = record.localBackgroundSession(
                      currentBoot: currentBoot, isRunning: { kill($0, 0) == 0 }
                  ), seen.insert("\(session.id.lowercased()):\(session.generation)").inserted else { continue }
            sessions.append(session)
        }
        guard !Task.isCancelled else { return [] }
        let leaders = Set(sessions.compactMap { $0.ssh == nil ? $0.pid : nil })
        let destinations = activeSSHDestinations(forLeaderPIDs: leaders)
        let endpointID = descriptor.identity
        return sessions.map { session in
            let meta = mobileMap[session.id].flatMap { $0.generation == session.generation ? $0 : nil }
            return SessionRuntimeBackgroundItem(
                id: "\(endpointID)/\(session.id)/\(session.generation)",
                session: session,
                descriptor: descriptor,
                workspaceID: meta?.workspace,
                agent: meta?.agent ?? session.resume?.agent,
                sshDestination: session.ssh?.destination ?? session.pid.flatMap { destinations[$0] },
                workingDirectory: session.ssh?.remoteCwd ?? session.workingDirectory,
                isMobileCreated: meta != nil
            )
        }.sorted { lhs, rhs in
            if lhs.isMobileCreated != rhs.isMobileCreated { return lhs.isMobileCreated }
            if lhs.session.updatedAt != rhs.session.updatedAt { return lhs.session.updatedAt > rhs.session.updatedAt }
            return lhs.session.id < rhs.session.id
        }
    }

    private func publish(_ snapshot: [SessionRuntimeBackgroundItem], watchPaths: Set<String>) {
        guard !Task.isCancelled else { return }
        updateWatchedDirectories(watchPaths)
        let pending = Set(SessionRuntimeCloseQueue.shared.requests.map { $0.pane.uuidString.lowercased() })
        let live = Set(snapshot.map { $0.session.id.lowercased() })
        suppressedSessionIDs.formIntersection(live.union(pending))
        let next = snapshot.filter { item in
            let raw = item.session.id.lowercased()
            return !suppressedSessionIDs.contains(raw) && !pending.contains(raw)
        }
        if items != next { items = next }
    }

    func items(for controller: TerminalController) -> [SessionRuntimeBackgroundItem] {
        guard !items.isEmpty else { return [] }
        let openPanes = SessionRuntimeLibrary.occupiedPaneIDs()
        let pendingClosePanes = Set(SessionRuntimeCloseQueue.shared.requests.map(\.pane))
        let knownWorkspaces = Set(controller.workspaceCoordinator.store.workspaces.map { $0.id.uuidString.lowercased() })
        let currentWorkspaceID = controller.workspaceID.uuidString.lowercased()
        return items.filter { item in
            let rawID = item.session.id.lowercased()
            if suppressedSessionIDs.contains(rawID) {
                return false
            }
            if let paneID = item.session.paneID,
               openPanes.contains(paneID) || pendingClosePanes.contains(paneID) {
                return false
            }
            guard let ws = item.workspaceID?.lowercased(), knownWorkspaces.contains(ws) else { return true }
            return ws == currentWorkspaceID
        }
    }
}

@MainActor
final class SessionRuntimeBackgroundHeaderButton: NativeActionControl {
    private let symbolView = NSImageView()
    private let countLabel = NSTextField(labelWithString: "")
    private var currentCount = -1
    private var currentLanguage: OhMyGhosttyLanguage?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = ""
        bezelStyle = .recessed
        isBordered = false
        setButtonType(.momentaryPushIn)
        wantsLayer = true
        symbolView.imageScaling = .scaleProportionallyDown
        countLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        countLabel.alignment = .center
        let row = NSStackView(views: [symbolView, countLabel])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 3
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            symbolView.widthAnchor.constraint(equalToConstant: 14),
            symbolView.heightAnchor.constraint(equalToConstant: 14),
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            row.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
        countLabel.isHidden = true
        setAccessibilityIdentifier("tabs.background.sessions")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let superview, bounds.contains(convert(point, from: superview)) else { return nil }
        return self
    }

    func update(count: Int, isPresented: Bool) {
        setPresentationActive(isPresented)
        let language = OhMyGhosttySettings.shared.language
        guard count != currentCount || language != currentLanguage else { return }
        currentLanguage = language
        currentCount = count
        let symbol = count > 0 ? "rectangle.stack.fill" : "rectangle.stack"
        symbolView.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            .flatMap { $0.withSymbolConfiguration(.init(pointSize: 12, weight: .medium)) }
        countLabel.stringValue = count > 0 ? "\(count)" : ""
        countLabel.isHidden = count == 0
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        let tip = count > 0
            ? strings.t("Background Sessions (\(count))", "后台会话 (\(count))")
            : strings.t("Background Sessions", "后台会话")
        toolTip = tip
        setAccessibilityLabel(tip)
        needsLayout = true
        invalidateIntrinsicContentSize()
    }

    override func applyTheme(_ theme: OMGNativeTheme) {
        super.applyTheme(theme)
        symbolView.contentTintColor = currentCount > 0 ? theme.foreground : theme.secondary
        countLabel.textColor = theme.foreground
    }

    var preferredWidth: CGFloat {
        guard currentCount > 0 else { return 26 }
        let textWidth = ceil((countLabel.stringValue as NSString).size(
            withAttributes: [.font: countLabel.font ?? .systemFont(ofSize: 11)]
        ).width)
        return 12 + 14 + 3 + max(8, textWidth)
    }
}

@MainActor
final class SessionRuntimeBackgroundPopover: NSViewController {
    private static let popoverWidth: CGFloat = 356

    private weak var controller: TerminalController?
    private let onDismiss: () -> Void
    private let libraryModel: SessionRuntimeLibraryModel
    private let root = OMGNativeSurfaceView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let refreshButton = NativeActionControl()
    private let targetStack = NSStackView()
    private let localButton = NativeActionControl()
    private let remoteButton = NativeActionControl()
    private let list = SessionRuntimeBackgroundList()
    private let scroll = NSScrollView()
    private let emptyContainer = NSView()
    private let emptyIconView = NSImageView()
    private let emptyLabel = NSTextField(labelWithString: "")
    private let emptyHintLabel = NSTextField(wrappingLabelWithString: "")
    private let pendingLabel = NSTextField(labelWithString: "")
    private var scrollHeightConstraint: NSLayoutConstraint?
    private var subscriptions = Set<AnyCancellable>()
    private var selectedTargetID = "local"
    private var renderScheduled = false
    private var backgroundObservationToken: UUID?
    var onPreferredSizeChange: ((NSSize) -> Void)?

    init(
        controller: TerminalController, libraryModel: SessionRuntimeLibraryModel? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.controller = controller
        self.libraryModel = libraryModel ?? SessionRuntimeLibraryModel()
        self.onDismiss = onDismiss
        super.init(nibName: nil, bundle: nil)
    }

    deinit {
        if let token = backgroundObservationToken {
            Task { @MainActor in
                SessionRuntimeBackgroundStore.shared.endUIObservation(token)
            }
        }
    }

    override func viewWillAppear() {
        super.viewWillAppear()
        if backgroundObservationToken == nil {
            backgroundObservationToken = SessionRuntimeBackgroundStore.shared.beginUIObservation()
        }
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        if !scroll.isHidden { view.window?.makeFirstResponder(list) }
    }

    override func viewDidDisappear() {
        super.viewDidDisappear()
        libraryModel.cancelRefresh()
        if let token = backgroundObservationToken {
            backgroundObservationToken = nil
            SessionRuntimeBackgroundStore.shared.endUIObservation(token)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func bindTheme(to window: NSWindow?) {
        _ = view
        root.bindTheme(to: window)
    }

    override func loadView() {
        root.wantsLayer = true
        root.setAccessibilityIdentifier("background.sessions.popover")

        let header = NSStackView()
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 8
        header.translatesAutoresizingMaskIntoConstraints = false
        header.heightAnchor.constraint(equalToConstant: 26).isActive = true

        titleLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        refreshButton.configure(
            title: "",
            symbol: "arrow.clockwise",
            help: SettingsStrings(language: OhMyGhosttySettings.shared.language).t("Refresh", "刷新"),
            enabled: true,
            style: .plain,
            identifier: "background.sessions.refresh"
        )
        refreshButton.widthAnchor.constraint(equalToConstant: 24).isActive = true
        refreshButton.heightAnchor.constraint(equalToConstant: 24).isActive = true
        refreshButton.target = self
        refreshButton.action = #selector(refreshTapped)

        header.addArrangedSubview(titleLabel)
        header.addArrangedSubview(NSView())
        header.addArrangedSubview(refreshButton)

        targetStack.orientation = .horizontal
        targetStack.alignment = .centerY
        targetStack.spacing = 6
        targetStack.translatesAutoresizingMaskIntoConstraints = false
        targetStack.heightAnchor.constraint(equalToConstant: 26).isActive = true

        targetStack.addArrangedSubview(localButton)
        targetStack.addArrangedSubview(remoteButton)
        targetStack.addArrangedSubview(NSView())
        localButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        list.onOpen = { [weak self] in self?.open($0) }
        list.onClose = { [weak self] in self?.confirmClose($0) }
        list.onDismiss = onDismiss

        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.focusRingType = .none
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.documentView = list
        scroll.translatesAutoresizingMaskIntoConstraints = false
        let heightConstraint = scroll.heightAnchor.constraint(equalToConstant: 120)
        scrollHeightConstraint = heightConstraint
        heightConstraint.isActive = true

        emptyIconView.image = NSImage(systemSymbolName: "rectangle.stack", accessibilityDescription: nil)
            .flatMap { $0.withSymbolConfiguration(.init(pointSize: 18, weight: .regular)) }
        emptyIconView.imageScaling = .scaleProportionallyDown
        emptyIconView.translatesAutoresizingMaskIntoConstraints = false

        emptyLabel.font = .systemFont(ofSize: 12.5, weight: .medium)
        emptyLabel.alignment = .center

        emptyHintLabel.font = .systemFont(ofSize: 11)
        emptyHintLabel.alignment = .center
        emptyHintLabel.maximumNumberOfLines = 3

        let emptyStack = NSStackView(views: [emptyIconView, emptyLabel, emptyHintLabel])
        emptyStack.orientation = .vertical
        emptyStack.alignment = .centerX
        emptyStack.spacing = 4
        emptyStack.setCustomSpacing(6, after: emptyIconView)
        emptyStack.translatesAutoresizingMaskIntoConstraints = false

        emptyContainer.translatesAutoresizingMaskIntoConstraints = false
        emptyContainer.addSubview(emptyStack)
        NSLayoutConstraint.activate([
            emptyContainer.heightAnchor.constraint(equalToConstant: 96),
            emptyIconView.widthAnchor.constraint(equalToConstant: 22),
            emptyIconView.heightAnchor.constraint(equalToConstant: 22),
            emptyStack.centerXAnchor.constraint(equalTo: emptyContainer.centerXAnchor),
            emptyStack.centerYAnchor.constraint(equalTo: emptyContainer.centerYAnchor),
            emptyStack.leadingAnchor.constraint(greaterThanOrEqualTo: emptyContainer.leadingAnchor, constant: 8),
            emptyStack.trailingAnchor.constraint(lessThanOrEqualTo: emptyContainer.trailingAnchor, constant: -8),
        ])

        pendingLabel.font = .systemFont(ofSize: 11)
        pendingLabel.lineBreakMode = .byTruncatingTail
        pendingLabel.setAccessibilityIdentifier("background.sessions.pending")
        pendingLabel.heightAnchor.constraint(equalToConstant: 16).isActive = true
        let mainStack = NSStackView(views: [header, targetStack, scroll, emptyContainer, pendingLabel])
        mainStack.orientation = .vertical
        mainStack.distribution = .fill
        mainStack.alignment = .leading
        mainStack.spacing = 8
        mainStack.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(mainStack)
        NSLayoutConstraint.activate([
            mainStack.topAnchor.constraint(equalTo: root.topAnchor, constant: 12),
            mainStack.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 14),
            mainStack.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -14),
            mainStack.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -12),
            header.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            targetStack.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            scroll.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            emptyContainer.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            pendingLabel.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
        ])

        root.onThemeChange = { [weak self] theme in
            self?.applyThemeColors(theme)
        }
        view = root

        Publishers.MergeMany([
            SessionRuntimeBackgroundStore.shared.objectWillChange.eraseToAnyPublisher(),
            SessionRuntimeDeferredCloseRegistry.shared.objectWillChange.eraseToAnyPublisher(),
            SessionRuntimeCloseQueue.shared.objectWillChange.eraseToAnyPublisher(),
            libraryModel.objectWillChange.eraseToAnyPublisher(),
            OhMyGhosttySettings.shared.objectWillChange.eraseToAnyPublisher()
        ]).sink { [weak self] _ in self?.scheduleRender() }.store(in: &subscriptions)
        render()
    }

    private func scheduleRender() {
        guard !renderScheduled else { return }
        renderScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.renderScheduled = false
            self.render()
        }
    }

    private func applyThemeColors(_ theme: OMGNativeTheme) {
        titleLabel.textColor = theme.foreground
        refreshButton.applyTheme(theme)
        emptyIconView.contentTintColor = theme.secondary
        emptyLabel.textColor = theme.foreground
        emptyHintLabel.textColor = theme.secondary
        pendingLabel.textColor = theme.secondary
        localButton.applyTheme(theme)
        remoteButton.applyTheme(theme)
        list.enumerateAvailableRowViews { row, _ in
            (row.view(atColumn: 0) as? OMGNativeThemeApplying)?.applyTheme(theme)
        }
    }

    @objc private func refreshTapped() {
        if selectedTargetID == "local" {
            SessionRuntimeBackgroundStore.shared.refresh()
        } else if libraryModel.isLoading {
            libraryModel.cancelRefresh()
        } else {
            libraryModel.refresh()
        }
    }

    func selectTarget(_ targetID: String) {
        guard targetID != selectedTargetID else { return }
        selectedTargetID = targetID
        if targetID == "local" {
            libraryModel.selectedEndpointID = nil
            SessionRuntimeBackgroundStore.shared.refresh()
        } else {
            libraryModel.selectedEndpointID = targetID
        }
        scheduleRender()
    }

    private func updateTargets(strings: SessionRuntimeLibraryStrings) {
        let remote = libraryModel.endpoints.filter { !$0.descriptor.isLocal }
        let selected = remote.first { $0.id == selectedTargetID }
        if selected == nil, selectedTargetID != "local" { selectTarget("local") }
        targetStack.isHidden = remote.isEmpty
        guard let first = remote.first else { return }
        localButton.configure(
            title: strings.thisMac, symbol: "laptopcomputer", help: strings.thisMac,
            enabled: true, style: .bordered, identifier: "background.target.local"
        )
        localButton.setPresentationActive(selectedTargetID == "local")
        localButton.onPress = { [weak self] in self?.selectTarget("local") }
        let single = remote.count == 1
        let name = (selected ?? (single ? first : nil)).map { strings.endpointName($0) }
            ?? strings.t("SSH Hosts", "SSH 主机")
        remoteButton.configure(
            title: name, symbol: "server.rack", help: name, enabled: true,
            style: .bordered, identifier: "background.target.remote"
        )
        remoteButton.trailingSymbol = single ? nil : "chevron.down"
        remoteButton.setPresentationActive(selected != nil)
        remoteButton.onPress = { [weak self] in
            guard let self else { return }
            if single {
                self.selectTarget(first.id)
                return
            }
            let entries: [NativeMenuEntry] = remote.map { endpoint in
                .action(strings.endpointName(endpoint), checked: endpoint.id == self.selectedTargetID) { [weak self] in
                    self?.selectTarget(endpoint.id)
                }
            }
            self.remoteButton.showMenu(NativeActionMenu.make(entries))
        }
    }

    private func activeItems() -> [SessionRuntimeBackgroundItem] {
        if selectedTargetID == "local" {
            if let controller {
                return SessionRuntimeBackgroundStore.shared.items(for: controller)
            }
            let openPanes = SessionRuntimeLibrary.occupiedPaneIDs()
            return SessionRuntimeBackgroundStore.shared.items.filter { item in
                guard let paneID = item.session.paneID else { return false }
                return !openPanes.contains(paneID)
            }
        }
        guard let endpoint = libraryModel.endpoints.first(where: { $0.id == selectedTargetID }) else {
            return []
        }
        let openPanes = SessionRuntimeLibrary.occupiedPaneIDs()
        let closing = Set(SessionRuntimeCloseQueue.shared.requests.map(\.pane))
            .union(SessionRuntimeDeferredCloseRegistry.shared.pendingPaneIDs)
        let endpointID = endpoint.id
        return libraryModel.sessions.compactMap { session in
            guard session.isAttachable(isLocalEndpoint: endpoint.descriptor.isLocal),
                  let paneID = session.paneID,
                  !openPanes.contains(paneID), !closing.contains(paneID) else {
                return nil
            }
            return SessionRuntimeBackgroundItem(
                id: "\(endpointID)/\(session.id)/\(session.generation)",
                session: session,
                descriptor: endpoint.descriptor,
                workspaceID: nil,
                agent: session.resume?.agent,
                sshDestination: session.ssh?.destination,
                workingDirectory: session.ssh?.remoteCwd ?? session.workingDirectory,
                isMobileCreated: false
            )
        }
    }

    func fittingSize() -> NSSize {
        preferredContentSize.width > 0 ? preferredContentSize : NSSize(width: Self.popoverWidth, height: 148)
    }

    private func open(_ item: SessionRuntimeBackgroundItem) {
        guard let window = controller?.window, let paneID = item.session.paneID else { return }
        onDismiss()
        do {
            try SessionRuntimeLibrary.openExisting(item.session, descriptor: item.descriptor, from: window)
            SessionRuntimeBackgroundStore.shared.markOpened(paneID: paneID)
        } catch {
            let strings = SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language)
            Self.showFailure(strings.openErrorTitle, message: strings.localizedError(error.localizedDescription), in: window)
        }
        SessionRuntimeBackgroundStore.shared.refresh()
    }

    private func confirmClose(_ item: SessionRuntimeBackgroundItem) {
        guard let window = controller?.window, window.attachedSheet == nil else { return }
        let strings = SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language)
        let alert = item.closeConfirmation(using: strings)
        onDismiss()
        alert.beginSheetModal(for: window) { [weak window] response in
            guard response == .alertSecondButtonReturn, let window else { return }
            do {
                guard try SessionRuntimeBackgroundStore.shared.close(item) else {
                    Self.showFailure(strings.endErrorTitle, message: strings.t(
                        "The session changed or is already open. Check the session list and try again.",
                        "会话状态已变化或已打开，请重新查看会话列表。"
                    ), in: window)
                    return
                }
            } catch {
                Self.showFailure(strings.endErrorTitle,
                                 message: "\(strings.enqueueCloseError) \(error.localizedDescription)", in: window)
            }
        }
    }

    private static func showFailure(_ title: String, message: String, in window: NSWindow) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.beginSheetModal(for: window)
    }

    private func render() {
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        let libStrings = SessionRuntimeLibraryStrings(language: OhMyGhosttySettings.shared.language)
        updateTargets(strings: libStrings)

        let items = activeItems()
        let isRemoteLoading = selectedTargetID != "local" && libraryModel.isLoading
        refreshButton.configure(
            title: "",
            symbol: isRemoteLoading ? "xmark" : "arrow.clockwise",
            help: isRemoteLoading ? libStrings.cancel : libStrings.refresh,
            enabled: true,
            style: .plain,
            identifier: "background.sessions.refresh"
        )

        titleLabel.stringValue = SessionRuntimeBackgroundRow.header(items, strings: libStrings)
        pendingLabel.stringValue = SessionRuntimeBackgroundRow.pendingSummary(
            deferred: SessionRuntimeDeferredCloseRegistry.shared.pendingRequests,
            closing: SessionRuntimeCloseQueue.shared.requests,
            endpoint: selectedTargetID == "local" ? nil : libraryModel.selectedEndpoint?.descriptor,
            strings: libStrings
        )
        pendingLabel.isHidden = pendingLabel.stringValue.isEmpty
        pendingLabel.toolTip = strings.t(
            "Recently closed sessions are kept briefly for Undo, then ended automatically. Offline requests are retried.",
            "刚关闭的会话会短暂保留以便撤销，到期后自动结束。离线的结束请求将在重连后重试。"
        )

        if selectedTargetID == "local" {
            emptyLabel.stringValue = pendingLabel.isHidden
                ? strings.t("No background sessions", "暂无后台会话")
                : strings.t("No sessions to open", "暂无可打开的会话")
            emptyHintLabel.stringValue = strings.t(
                "Detached sessions and sessions created on Mobile appear here.",
                "暂时离开的会话和移动端创建的会话会显示在这里。"
            )
        } else {
            switch libraryModel.loadState {
            case .loading:
                emptyLabel.stringValue = libStrings.connecting
                emptyHintLabel.stringValue = ""
            case .failed(let message):
                emptyLabel.stringValue = strings.t("Host unavailable · Status unknown", "主机不可用 · 会话状态待确认")
                emptyHintLabel.stringValue = libStrings.localizedError(message)
            case .idle, .loaded:
                emptyLabel.stringValue = strings.t("No background sessions running", "当前没有后台运行的会话")
                emptyHintLabel.stringValue = strings.t(
                    "Detached background sessions on this remote machine appear here.",
                    "此远程机器上未在任何窗口打开的后台会话会显示在此。"
                )
            }
        }

        list.update(items, strings: libStrings)

        let extraHeight: CGFloat = (targetStack.isHidden ? 0 : 34) + (pendingLabel.isHidden ? 0 : 24)
        let targetSize: NSSize
        if items.isEmpty {
            scroll.isHidden = true
            emptyContainer.isHidden = false
            targetSize = NSSize(width: Self.popoverWidth, height: 12 + 26 + extraHeight + 8 + 96 + 12)
        } else {
            emptyContainer.isHidden = true
            scroll.isHidden = false
            let clampedScrollHeight = CGFloat(min(6, items.count)) * list.rowHeight
            scrollHeightConstraint?.constant = clampedScrollHeight
            targetSize = NSSize(width: Self.popoverWidth, height: 12 + 26 + extraHeight + 8 + clampedScrollHeight + 12)
        }
        applyThemeColors(root.theme)
        if preferredContentSize != targetSize {
            preferredContentSize = targetSize
            onPreferredSizeChange?(targetSize)
        }
    }
}
