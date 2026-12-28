import AppKit
import Combine
import SwiftUI

/// Native window accessories; never owns or recreates a terminal session.
@MainActor
final class TerminalTabChromeController {
    private weak var controller: TerminalController?
    private weak var window: TerminalWindow?
    private let leading = NSTitlebarAccessoryViewController()
    private let workspace = TerminalWorkspaceHeaderButton()
    private let sidebar = NativeActionControl()
    private let newTab = NativeActionControl()
    private let icon = NativeTabIconView()
    private let status = NSImageView()
    private let originalTabAccessoryView: NSView?
    private var subscriptions = Set<AnyCancellable>()
    private var surfaceSubscriptions = Set<AnyCancellable>()
    private var scheduled = false
    private var stopped = false
    private var layoutMode: Ghostty.Config.MacOSTabLayout?
    private var tabAccessoryLayout: Ghostty.Config.MacOSTabLayout?
    private var nativeAccessoryChanges: AnyCancellable?
    private weak var observedGroup: NSWindowTabGroup?
    private var groupObservations: [NSKeyValueObservation] = []
    private(set) var refreshCount = 0
    private(set) var visibilityChangeCount = 0

    init(controller: TerminalController, window: TerminalWindow) {
        self.controller = controller
        self.window = window
        let tabAccessoryView = window.tab.accessoryView
        originalTabAccessoryView = tabAccessoryView
        window.titlebarSeparatorStyle = .none
        let stack = NSStackView(views: [workspace, sidebar, newTab])
        stack.orientation = .horizontal
        stack.distribution = .gravityAreas
        stack.alignment = .centerY
        stack.spacing = 4
        stack.translatesAutoresizingMaskIntoConstraints = true
        stack.setFrameSize(.init(width: 150, height: 28))
        leading.layoutAttribute = .left
        leading.view = NativeTabChromeAccessory(stack: stack)
        for button in [sidebar, newTab] {
            button.widthAnchor.constraint(equalToConstant: 24).isActive = true
            button.heightAnchor.constraint(equalToConstant: 24).isActive = true
        }
        localizeControls()
        sidebar.onPress = { [weak controller] in controller?.toggleSidebar(nil) }
        newTab.onPress = { [weak controller] in controller?.newVerticalTab() }
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 26).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 24).isActive = true
        status.translatesAutoresizingMaskIntoConstraints = false
        status.widthAnchor.constraint(equalToConstant: 12).isActive = true
        status.heightAnchor.constraint(equalToConstant: 12).isActive = true
        status.imageScaling = .scaleProportionallyDown
        status.isHidden = true
        if let accessory = tabAccessoryView as? NSStackView {
            accessory.insertArrangedSubview(icon, at: 0)
            accessory.insertArrangedSubview(status, at: 1)
        }
        controller.objectWillChange.sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        controller.workspaceCoordinator.store.objectWillChange
            .merge(with: controller.workspaceCoordinator.objectWillChange)
            .sink { [weak self] _ in self?.scheduleHorizontalChrome() }.store(in: &subscriptions)
        OhMyGhosttySettings.shared.objectWillChange.sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        if let activities = (NSApp.delegate as? AppDelegate)?.tabActivities {
            activities.objectWillChange.sink { [weak self] _ in self?.scheduleHorizontalChrome() }.store(in: &subscriptions)
        }
        controller.$surfaceTree.sink { [weak self] tree in
            guard let self else { return }
            self.surfaceSubscriptions.removeAll()
            for surface in tree {
                Publishers.CombineLatest(surface.$title, surface.$pwd).dropFirst()
                    .sink { [weak self] _ in self?.schedule() }.store(in: &self.surfaceSubscriptions)
            }
            self.schedule()
        }.store(in: &subscriptions)
        window.publisher(for: \.title).dropFirst().sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        window.publisher(for: \.styleMask).dropFirst().sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification, object: window)
            .sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: NSWindow.didResizeNotification, object: window)
            .sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: .ghosttyConfigDidChange)
            .sink { [weak self] _ in self?.schedule() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: NSWindow.willCloseNotification, object: window)
            .sink { [weak self] _ in self?.stop() }.store(in: &subscriptions)
        // The object announces a change before applying it, so read the
        // language and shortcuts on the next turn.
        OhMyGhosttySettings.shared.objectWillChange
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.localizeControls() }.store(in: &subscriptions)
        refresh()
    }

    /// Tooltips follow the live language and shortcut settings.
    private func localizeControls() {
        let strings = ChromeStrings.current
        sidebar.configure(title: "", symbol: "sidebar.left", help: strings.toggleSidebar, enabled: true,
                          style: .plain, identifier: "tabs.toggle")
        newTab.configure(title: "", symbol: "plus", help: strings.newTab, enabled: true,
                         style: .plain, identifier: "tabs.new")
    }

    private func scheduleHorizontalChrome() {
        guard controller?.tabLayout != .vertical || layoutMode != .vertical else { return }
        schedule()
    }

    func schedule() {
        guard !stopped, !scheduled,
              controller?.workspaceCoordinator.isTerminating != true else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduled = false
            guard self.controller?.workspaceCoordinator.isTerminating != true else { return }
            self.refresh()
        }
    }

    func refresh() {
        guard !stopped, let controller, !controller.workspaceCoordinator.isTerminating,
              controller.isAvailableForWorkspace, let window else { return }
        // Check the style before touching NSWindowTab; borderless fullscreen has
        // no tab titlebar and AppKit can raise while resolving its accessory.
        guard window.styleMask.contains(.titled) else {
            if !controller.workspacePresentationIsParked {
                if controller.horizontalWorkspaceInTitlebar {
                    controller.horizontalWorkspaceInTitlebar = false
                }
                icon.isHidden = true
                status.isHidden = true
            }
            return
        }
        // Apply host layout to each window, including parked and not-yet-attached tabs.
        synchronizeTabAccessory(for: controller.tabLayout)
        // A newly created tab has not joined its destination yet. Reading
        // tabGroup here builds a throwaway native group and its titlebar.
        guard !controller.workspaceTabAttachmentIsPending,
              !controller.workspacePresentationIsParked else { return }
        refreshCount += 1
        let group = window.tabGroup
        let horizontal = controller.tabLayout == .horizontal
        if observedGroup !== group || layoutMode != controller.tabLayout {
            groupObservations.removeAll()
            observedGroup = group
            if let group {
                groupObservations = [
                    group.observe(\.windows, options: []) { [weak self] _, _ in self?.schedule() },
                    group.observe(\.isTabBarVisible, options: []) { [weak self] _, _ in self?.schedule() },
                ]
                if horizontal {
                    groupObservations.append(group.observe(\.selectedWindow, options: [.old, .new]) { [weak self] group, change in
                        guard let self else { return }
                        let previous = change.oldValue ?? nil
                        let current = change.newValue ?? nil
                        if let window = self.window, previous === window || current === window {
                            self.refreshIconSelection(in: group)
                        }
                        // Titles, geometry and activity have their own observers;
                        // a selection notification only changes the two icons.
                    })
                }
            }
        }
        let usesLeading = horizontal || !(window is VerticalTabsTerminalWindow)
        let installed = window.titlebarAccessoryViewControllers.contains(leading)
        if usesLeading && window.styleMask.contains(.titled) {
            if !installed { window.addTitlebarAccessoryViewController(leading) }
        } else if let index = window.titlebarAccessoryViewControllers.firstIndex(of: leading) {
            window.removeTitlebarAccessoryViewController(at: index)
        }
        let hasWorkspace = horizontal && window.titlebarAccessoryViewControllers.contains(leading)
        if controller.horizontalWorkspaceInTitlebar != hasWorkspace { controller.horizontalWorkspaceInTitlebar = hasWorkspace }
        workspace.isHidden = !horizontal
        sidebar.isHidden = horizontal
        newTab.isHidden = horizontal
        icon.isHidden = !horizontal
        if horizontal {
            workspace.configure(.resolve(controller: controller, activities: (NSApp.delegate as? AppDelegate)?.tabActivities),
                                controller: controller) { [weak controller] in controller?.workspaceSwitcherIsPresented.toggle() }
        }
        let available = max(56, min(160, window.frame.width - 160))
        let desiredWidth = horizontal ? workspace.fittingSize(proposedWidth: available).width : 56
        (leading.view as? NativeTabChromeAccessory)?.setWidth(desiredWidth)
        if layoutMode != controller.tabLayout {
            layoutMode = controller.tabLayout
            if let verticalWindow = window as? VerticalTabsTerminalWindow {
                if horizontal { verticalWindow.removeSidebarToggle() } else { verticalWindow.installSidebarToggle(controller: controller) }
            }
            window.titleVisibility = .hidden
            if let app = NSApp.delegate as? AppDelegate {
                window.installInspectorToggle(controller: controller, registry: app.inspectorRegistry)
            }
        }
        // A multi-tab group cannot hide its bar through toggleTabBar. Collapse
        // the native accessory instead, keeping AppKit's group bookkeeping intact.
        window.setNativeTabStripHidden(!horizontal)
        if (group?.selectedWindow ?? window) === window,
           window.isVisible, !controller.workspacePresentationIsParked,
           window.tabbingMode != .disallowed,
           !controller.workspaceCoordinator.isChanging,
           !(controller.fullscreenStyle?.isFullscreen == true && controller.fullscreenStyle?.supportsTabs == false),
           !controller.workspaceCoordinator.native.transitioningWindows.contains(controller.windowSessionID) {
            let visible = group?.isTabBarVisible == true
            if horizontal && !visible {
                visibilityChangeCount += 1
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0
                    context.allowsImplicitAnimation = false
                    window.toggleTabBar(nil)
                }
            }
        }
        guard horizontal else { return }
        let selected = (group?.selectedWindow ?? window) === window
        let index = (group?.windows.firstIndex(of: window) ?? 0) + 1
        let shortcut = controller.tabShortcutLabel(for: index) ?? ""
        if window.keyEquivalent != shortcut { window.keyEquivalent = shortcut }
        guard let value = TerminalTabPresentationResolver.resolve(controller, index: index, selected: selected,
            activities: (NSApp.delegate as? AppDelegate)?.tabActivities) else { return }
        icon.previewEdge = horizontal ? .maxY : .maxX
        icon.configure(controller: controller, icon: value.icon, selected: selected, activity: value.activity)
        let badge = AgentStatusBadge.resolve(value.activity)
        status.contentTintColor = badge?.color
        status.image = badge.flatMap { NSImage(systemSymbolName: $0.symbol, accessibilityDescription: nil) }
        status.isHidden = !horizontal || badge == nil
        if horizontal {
            let title = value.remoteBreadcrumb?.title ?? value.title
            if window.tab.title != title { window.tab.title = title }
            let attributed = NSAttributedString(string: title, attributes: [
                .font: window.titlebarFont ?? NSFont.systemFont(ofSize: 11),
                .foregroundColor: OMGNativeTheme.resolve(for: window).foreground,
            ])
            if window.tab.attributedTitle?.isEqual(to: attributed) != true { window.tab.attributedTitle = attributed }
            let detail = value.showsSubtitle ? value.subtitle : nil
            let headerTitle = detail.map { "\(title)\n\($0)" } ?? title
            let help = value.toolTip ?? AgentLogoStyle.toolTip(title: headerTitle, activity: value.activity)
            status.toolTip = help
            status.setAccessibilityLabel(help)
            if window.tab.toolTip != help { window.tab.toolTip = help }
        }
    }

    private func refreshIconSelection(in group: NSWindowTabGroup) {
        guard let controller, controller.tabLayout == .horizontal,
              !controller.workspacePresentationIsParked, let window,
              group.windows.contains(window) else { return }
        // The native selected-tab border updates synchronously. Keep its icon
        // in the same transaction; other chrome work can remain coalesced.
        let index = (group.windows.firstIndex(of: window) ?? 0) + 1
        guard let value = TerminalTabPresentationResolver.resolve(
            controller, index: index, selected: group.selectedWindow === window,
            activities: (NSApp.delegate as? AppDelegate)?.tabActivities
        ) else { return }
        icon.configure(controller: controller, icon: value.icon, selected: value.selected, activity: value.activity)
    }

    private func synchronizeTabAccessory(for layout: Ghostty.Config.MacOSTabLayout) {
        guard tabAccessoryLayout != layout,
              let window,
              let originalTabAccessoryView else { return }
        if layout == .horizontal {
            if window.tab.accessoryView !== originalTabAccessoryView {
                window.tab.accessoryView = originalTabAccessoryView
            }
            nativeAccessoryChanges = NotificationCenter.default.publisher(
                for: NSView.frameDidChangeNotification, object: originalTabAccessoryView
            ).sink { [weak self] _ in self?.schedule() }
        } else {
            nativeAccessoryChanges = nil
            if window.tab.accessoryView != nil { window.tab.accessoryView = nil }
        }
        tabAccessoryLayout = layout
    }

    private func stop() {
        stopped = true
        nativeAccessoryChanges = nil
        subscriptions.removeAll()
        surfaceSubscriptions.removeAll()
        groupObservations.removeAll()
    }
}

/// AppKit temporarily gives accessories a zero frame while attaching/removing them.
/// Keep the controls' own layout valid independently of that transient frame.
private final class NativeTabChromeAccessory: NSView {
    private let stack: NSStackView
    private var desiredWidth: CGFloat = 150
    init(stack: NSStackView) {
        self.stack = stack
        super.init(frame: .init(x: 0, y: 0, width: 150, height: 28))
        addSubview(stack)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override var intrinsicContentSize: NSSize { .init(width: desiredWidth, height: 28) }
    func setWidth(_ width: CGFloat) {
        guard desiredWidth != width || frame.size != NSSize(width: width, height: 28) else { return }
        if desiredWidth != width {
            desiredWidth = width
            invalidateIntrinsicContentSize()
        }
        if frame.width != width || frame.height != 28 { setFrameSize(.init(width: width, height: 28)) }
        needsLayout = true
    }
    override func layout() {
        super.layout()
        stack.frame = .init(x: 0, y: bounds.midY - 14, width: desiredWidth, height: 28)
    }
}

extension TerminalWindow {
    func installOMGTabChrome(controller: TerminalController) {
        if let omgTabChrome { omgTabChrome.refresh() } else {
            omgTabChrome = TerminalTabChromeController(controller: controller, window: self)
        }
    }
}
