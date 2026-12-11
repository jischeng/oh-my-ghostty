import Foundation
import Cocoa
import Darwin
import SwiftUI
import Combine
import GhosttyKit
import ObjectiveC
import OSLog

/// Resolves transaction identities without retaining a controller or window.
struct VerticalTabStableResolver {
    static func resolve<Value>(
        sessionIDs: [UUID],
        in values: [Value],
        sessionID: (Value) -> UUID
    ) -> [Value]? {
        var resolved: [Value] = []
        for expectedID in sessionIDs {
            let matches = values.filter { sessionID($0) == expectedID }
            guard matches.count == 1, let match = matches.first else { return nil }
            resolved.append(match)
        }
        return resolved
    }
}

/// Stable identities needed to execute either side of a pane move.
struct VerticalTabMoveTransactionDescriptor: Equatable {
    let sourceTabSessionID: UUID
    let sourceSurfaceID: UUID
    let destinationTabSessionID: UUID
    let placement: VerticalTabDropPolicy.Placement
    var movedTabSessionID: UUID?

    var redoSessionIDs: [UUID] {
        [sourceTabSessionID, destinationTabSessionID]
    }

    var undoSessionIDs: [UUID]? {
        guard let movedTabSessionID else { return nil }
        return [sourceTabSessionID, destinationTabSessionID, movedTabSessionID]
    }
}

/// Canonical per-surface state that can safely change controller ownership.
/// Observer subscriptions and delayed validation work are intentionally absent;
/// the receiving controller creates those again from this value state.
struct PaneSessionStateSnapshot {
    let context: PaneSessionContext
    let activity: TabActivity?
    let resumeDescriptor: AgentResumeDescriptor?
    var acknowledgedAgentStatus: AcknowledgedAgentStatus?
    let resumeContextID: String?
    let reducer: AgentContextSignalReducer?
    var programStatus: AgentProgramStatus?
    let typedHookContextID: String?
    let observedForegroundProcessID: Int?
    let detectedAgent: PaneDetectedAgentState?
    let screenSignature: Int?
    let screenStableTicks: Int?
    let quickInputState: AgentQuickInputPaneState?
}

struct PaneDetectedAgentState {
    let id: String
    let processGroupID: Int
    let agent: SupportedAgent
    let launchedAt: Date
}

/// Native tab membership and layout captured before a pane-to-tab transaction.
/// All membership is represented by stable tab session IDs so close-window undo
/// may recreate the controllers without invalidating this snapshot.
@MainActor
struct VerticalTabWindowGroupSnapshot {
    struct Restoration {
        let controller: TerminalController
        let group: NSWindowTabGroup?
        let memberControllers: [TerminalController]
        let selectedWindow: NSWindow?
    }

    let memberSessionIDs: [UUID]
    let index: Int
    let selectedSessionID: UUID
    let layoutState: VerticalTabWindowLayoutState
    let workspaceID: UUID
    let windowSessionID: UUID
    let workspaceGroupID: UUID

    init(controller: TerminalController) {
        self.workspaceID = controller.workspaceID
        self.windowSessionID = controller.windowSessionID
        self.workspaceGroupID = controller.workspaceGroupID
        let window = controller.window
        let workspaceWindows = controller.workspaceTabWindows
        if let group = window?.tabGroup,
           workspaceWindows.count > 1,
           let window,
           let index = workspaceWindows.firstIndex(of: window) {
            let members = workspaceWindows.compactMap {
                $0.windowController as? TerminalController
            }
            self.memberSessionIDs = members.map(\.tabSessionID)
            self.index = index
            let selectedWindow = group.selectedWindow.flatMap {
                workspaceWindows.contains($0) ? $0 : nil
            } ?? window
            self.selectedSessionID = (selectedWindow.windowController as? TerminalController)?
                .tabSessionID ?? controller.tabSessionID
        } else {
            self.memberSessionIDs = []
            self.index = 0
            self.selectedSessionID = controller.tabSessionID
        }
        self.layoutState = controller.tabLayoutState
    }

    /// Preflight every controller, window, and original group before mutation.
    func resolveRestoration(
        of controller: TerminalController,
        in controllers: [TerminalController]
    ) -> Restoration? {
        let expectedControllerID: UUID
        if memberSessionIDs.isEmpty {
            expectedControllerID = selectedSessionID
        } else {
            guard memberSessionIDs.indices.contains(index) else { return nil }
            expectedControllerID = memberSessionIDs[index]
        }
        guard controller.tabSessionID == expectedControllerID,
              controller.window != nil else { return nil }

        guard !memberSessionIDs.isEmpty else {
            return .init(
                controller: controller,
                group: nil,
                memberControllers: [controller],
                selectedWindow: controller.window
            )
        }
        guard let members = VerticalTabStableResolver.resolve(
                  sessionIDs: memberSessionIDs,
                  in: controllers,
                  sessionID: \.tabSessionID
              ),
              let selected = members.first(where: {
                  $0.tabSessionID == selectedSessionID
              }),
              let selectedWindow = selected.window,
              let anchor = members.first(where: { $0 !== controller }),
              let group = anchor.window?.tabGroup else { return nil }
        for member in members where member !== controller {
            guard let window = member.window,
                  window.tabGroup === group,
                  group.windows.contains(window) else { return nil }
        }
        return .init(
            controller: controller,
            group: group,
            memberControllers: members,
            selectedWindow: selectedWindow
        )
    }

    /// Restores membership, exact ordering, selection, and the original shared
    /// (or standalone) window layout state.
    func restore(_ restoration: Restoration) -> Bool {
        guard let window = restoration.controller.window else { return false }
        TerminalWorkspacePresentation.begin()
        defer { TerminalWorkspacePresentation.end() }
        func restoreIdentity(_ controller: TerminalController) {
            controller.workspaceCoordinator.store.removeTab(controller.tabSessionID,
                window: controller.windowSessionID, workspace: controller.workspaceID)
            controller.workspaceID = workspaceID
            controller.windowSessionID = windowSessionID
            controller.workspaceGroupID = workspaceGroupID
            controller.workspaceCoordinator.store.transaction {
                $0.register(controller.tabSessionID, owner: .init(window: windowSessionID, workspace: workspaceID, group: workspaceGroupID))
            }
            controller.window?.tabbingIdentifier = controller.workspaceCoordinator.nativeTabbingIdentifier(for: controller)
        }
        if let group = restoration.group {
            if window.tabGroup !== group || !group.windows.contains(window) {
                window.tabGroup?.removeWindow(window)
                guard let anchor = restoration.memberControllers
                    .first(where: { $0 !== restoration.controller })?.window,
                      anchor.addTabbedWindowSafely(window, ordered: .above),
                      window.tabGroup === group,
                      group.windows.contains(window) else { return false }
            }
            guard let anchor = restoration.memberControllers.first(where: { $0 !== restoration.controller }) else {
                return false
            }
            let currentActiveWindows = anchor.workspaceTabWindows
            guard currentActiveWindows.count == memberSessionIDs.count,
                  let currentIndex = currentActiveWindows.firstIndex(of: window) else { return false }
            let remainingActive = currentActiveWindows.filter { $0 !== window }
            if currentIndex != index {
                group.removeWindow(window)
                let physicalDestination: Int
                if remainingActive.indices.contains(index) {
                    guard let targetIndex = group.windows.firstIndex(of: remainingActive[index]) else { return false }
                    physicalDestination = targetIndex
                } else if let lastActive = remainingActive.last,
                          let lastIndex = group.windows.firstIndex(of: lastActive) {
                    physicalDestination = lastIndex + 1
                } else {
                    physicalDestination = group.windows.count
                }
                group.insertWindow(window, at: physicalDestination)
            }
            group.setGhosttyTerminalShellLayoutState(layoutState)
            for controller in restoration.memberControllers {
                restoreIdentity(controller)
                controller.tabLayoutState = layoutState
            }
            guard let selectedWindow = restoration.selectedWindow,
                  group.windows.contains(selectedWindow),
                  (selectedWindow.windowController as? TerminalController)?.workspaceID == workspaceID else { return false }
            group.selectedWindow = selectedWindow
            let restoredWindows = anchor.workspaceTabWindows
            return window.tabGroup === group &&
                restoredWindows.count == memberSessionIDs.count &&
                restoredWindows[index] === window &&
                group.selectedWindow === selectedWindow
        }

        if let currentGroup = window.tabGroup, currentGroup.windows.count > 1 {
            currentGroup.removeWindow(window)
        }
        window.tabGroup?.setGhosttyTerminalShellLayoutState(layoutState)
        restoreIdentity(restoration.controller)
        restoration.controller.tabLayoutState = layoutState
        guard let standaloneGroup = window.tabGroup else { return true }
        return standaloneGroup.windows.count == 1 &&
            standaloneGroup.windows.first === window
    }
}

/// A classic, tabbed terminal experience.
class TerminalController: BaseTerminalController, TabGroupCloseCoordinator.Controller {
    @Published private(set) var tabLayout: Ghostty.Config.MacOSTabLayout
    private let creationTabLayout: Ghostty.Config.MacOSTabLayout
    @Published var horizontalWorkspaceInTitlebar = false

    func adoptTabLayout(_ mode: Ghostty.Config.MacOSTabLayout) {
        guard tabLayout != mode else { return }
        workspacePresentationGeneration &+= 1
        tabLayout = mode
    }

    override var supportsSidebar: Bool {
        tabLayout == .vertical
    }

    override var activitySessionID: UUID? { tabSessionID }

    var sidebarIsShowing: Bool { tabLayoutState.isSidebarVisible }
    var sidebarWidth: CGFloat { tabLayoutState.sidebarWidth }

    override var windowNibName: NSNib.Name? {
        guard let appDelegate = NSApp.delegate as? AppDelegate else { return "Terminal" }
        let config = appDelegate.ghostty.config
        guard config.windowDecorations else { return "Terminal" }
        guard creationTabLayout == .horizontal else { return "TerminalVerticalTabs" }

        return switch config.macosTitlebarStyle {
        case .native: "Terminal"
        case .hidden: "TerminalHiddenTitlebar"
        case .transparent: "TerminalTransparentTitlebar"
        case .tabs:
#if compiler(>=6.2)
            if #available(macOS 26.0, *) {
                "TerminalTabsTitlebarTahoe"
            } else {
                "TerminalTabsTitlebarVentura"
            }
#else
            "TerminalTabsTitlebarVentura"
#endif
        }
    }

    /// This is set to true when we care about frame changes. This is a small optimization since
    /// this controller registers a listener for ALL frame change notifications and this lets us bail
    /// early if we don't care.
    private var tabListenForFrame: Bool = false

    /// This is the hash value of the last tabGroup.windows array. We use this to detect order
    /// changes in the list.
    private var tabWindowsHash: Int = 0

    /// The initial window presentation is deferred by one runloop turn in a few places so
    /// AppKit can settle tab/window state first. Close actions must cancel it to avoid
    /// re-showing a tab/window that was already closed.
    private var pendingInitialPresentation: DispatchWorkItem?

    /// Recently-used ordering must never mutate NSWindowTabGroup from inside
    /// AppKit's selectedWindow/becomeKey stack. Coalesce it onto the next
    /// runloop turn after selection has settled.
    private var pendingTabOrganizationWorkItem: DispatchWorkItem?

    /// This is set to false by init if the window managed by this controller should not be restorable.
    /// For example, terminals executing custom scripts are not restorable.
    private var restorable: Bool = true
    private let startedWithCustomCommand: Bool

    static func canRestoreWindow(
        customCommand: Bool, mode: OMGStartupMode, hasResumeDescriptor: Bool
    ) -> Bool {
        !customCommand || mode == .restoreTabs || hasResumeDescriptor
    }

    /// The configuration derived from the Ghostty config so we don't need to rely on references.
    private(set) var derivedConfig: DerivedConfig

    /// The notification cancellable for focused surface property changes.
    private var surfaceAppearanceCancellables: Set<AnyCancellable> = []

    let tabSessionID: UUID
    var windowSessionID: UUID
    var workspaceGroupID: UUID
    var workspaceCoordinator: TerminalWorkspaceCoordinator
    var workspacePresentationGeneration: UInt64 = 0
    @Published var workspaceID: UUID {
        didSet {
            guard workspaceID != oldValue else { return }
            quickInputModel.bindPresentation(workspaceCoordinator.store.quickInputPresentation(for: workspaceID))
        }
    }
    @Published var workspaceSwitcherIsPresented = false {
        didSet {
            guard workspaceSwitcherIsPresented != oldValue else { return }
            workspacePopover.setPresented(workspaceSwitcherIsPresented)
        }
    }
    lazy var workspacePopover = WorkspacePopoverPresentation(controller: self)
    let tabCreatedAt: Date
    @Published private(set) var tabLastActivatedAt: Date
    /// When an Agent in this tab last entered active work or a completion/attention state. Not persisted.
    /// Backed by a subject rather than `@Published` so recency updates do not
    /// fire `objectWillChange` and invalidate the SwiftUI terminal shell.
    private let tabLastAgentActivityAtSubject = CurrentValueSubject<Date?, Never>(nil)
    var tabLastAgentActivityAt: Date? { tabLastAgentActivityAtSubject.value }
    var tabLastAgentActivityAtPublisher: AnyPublisher<Date?, Never> {
        tabLastAgentActivityAtSubject.eraseToAnyPublisher()
    }
    /// When the user last acknowledged/handled a finished or waiting agent in this tab
    /// (`.done`/`.needsAttention`/`.error` -> `.idle`/`nil`). Not persisted, and never
    /// mutates `tabLastAgentActivityAt` so Recently Used ordering stays pure.
    private(set) var tabLastAcknowledgedAgentAt: Date?
    /// When the user last sent terminal input or Quick Input to this tab.
    /// Selecting or viewing the tab never changes it. Persisted with the session.
    /// Backed by a subject rather than `@Published` so typing and Quick Input
    /// submission do not fire `objectWillChange` and disturb terminal focus.
    private let tabLastInteractionAtSubject: CurrentValueSubject<Date, Never>
    var tabLastInteractionAt: Date { tabLastInteractionAtSubject.value }
    var tabLastInteractionAtPublisher: AnyPublisher<Date, Never> {
        tabLastInteractionAtSubject.eraseToAnyPublisher()
    }

    /// The only writer of `tabLastInteractionAt`. The rules for calling it
    /// are in TerminalController+TabInbox.swift.
    func recordTabInteraction(at date: Date) {
        guard tabLastInteractionAt != date else { return }
        tabLastInteractionAtSubject.send(date)
        scheduleRecentlyUsedTabReconciliation()
    }

    func recordTabAgentActivity(at date: Date) {
        guard tabLastAgentActivityAt != date else { return }
        tabLastAgentActivityAtSubject.send(date)
        scheduleRecentlyUsedTabReconciliation()
    }

    func recordTabAcknowledgedAgent(at date: Date) {
        tabLastAcknowledgedAgentAt = date
    }

    /// The real AppKit tabs in this controller's tab group, in display order.
    private(set) var tabControllers: [TerminalController] = []

    /// The tabs exposed to actions in this workspace. Retained vertical tab
    /// groups can also contain parked windows from other workspaces.
    var workspaceTabWindows: [NSWindow] {
        guard let window else { return [] }
        let nativeWindows = window.tabGroup?.windows ?? [window]
        guard tabLayout == .vertical || workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID) else {
            return nativeWindows
        }
        return nativeWindows.filter {
            ($0.windowController as? TerminalController)?.workspaceID == workspaceID
        }
    }

    private var workspaceSelectedTabWindow: NSWindow? {
        let windows = workspaceTabWindows
        guard !windows.isEmpty else { return nil }
        if let selected = window?.tabGroup?.selectedWindow, windows.contains(selected) {
            return selected
        }
        if let window, windows.contains(window) { return window }
        return windows.first
    }

    /// The selected tab controller identity.
    private(set) var selectedTabID: ObjectIdentifier? {
        willSet {
            // Lists observe tabLayoutState.tabPresentation. Only the outgoing
            // and incoming terminal shells need their selected geometry updated.
            let ownID = ObjectIdentifier(self)
            if (selectedTabID == ownID) != (newValue == ownID) { objectWillChange.send() }
        }
        didSet {
            let ownID = ObjectIdentifier(self)
            let wasSelected = oldValue == nil || oldValue == ownID
            let isSelected = selectedTabID == nil || selectedTabID == ownID
            if wasSelected != isSelected {
                syncSurfaceTreeOcclusionState()
            }
        }
    }

    /// The tab currently under the pointer. This is independent from selection.
    var hoveredTabID: ObjectIdentifier? { tabLayoutState.hoveredTabID }

    /// Actual background used by the focused terminal, including runtime color changes.
    @Published private(set) var terminalBackgroundColor: Color

    /// Background opacity used by terminal-adjacent app shell chrome.
    /// The terminal renderer applies this independently to preserve opaque glyphs.
    @Published private(set) var terminalBackgroundOpacity: Double

    /// The background color app shell chrome (sidebars, quick input, etc.)
    /// should paint with, with the effective opacity already applied.
    ///
    /// While the window is transparent (windowed mode with
    /// `background-opacity < 1`) this is the terminal background at the
    /// configured opacity so the chrome blends with the desktop exactly like
    /// the terminal surface. When the window is opaque (native fullscreen,
    /// or the user toggled opaque backgrounds), the terminal renderer's
    /// semi-transparent background composited over the opaque same-colored
    /// window background produces exactly the opaque background color. The
    /// chrome must paint that same opaque color: a second semi-transparent
    /// SwiftUI layer composited by Core Animation over the opaque window
    /// does not match the terminal's renderer-side (P3, linear blending)
    /// compositing and shows a visible color difference in fullscreen.
    ///
    /// See: https://github.com/jischeng/oh-my-ghostty/issues/15
    @Published private(set) var terminalChromeBackground: Color

    /// Opaque semantic separator derived from the current terminal background.
    @Published private(set) var sidebarDividerColor: Color
    private var chromeAppearanceGeneration: UInt64 = 0

    /// Canonical pane session state. Tab title/icon and Inspector/Files all
    /// consume this map rather than independently inferring SSH from titles.
    private(set) var paneSessionContexts: [UUID: PaneSessionContext] = [:] {
        willSet {
            guard newValue.count != paneSessionContexts.count || newValue.contains(where: { id, context in
                paneSessionContexts[id].map { !context.hasSameLocation(as: $0) } ?? true
            }) else { return }
            objectWillChange.send()
        }
    }
    @Published private(set) var agentActivities: [UUID: TabActivity] = [:] {
        didSet {
            TerminalFocusRouter.notifyActivityMapChanged(previous: oldValue, current: agentActivities)
        }
    }
    @Published private(set) var tabPaneFocusHistory = TabPaneFocusHistory()
    @Published var agentResumeDescriptors: [UUID: AgentResumeDescriptor] = [:]
    lazy var tabLayerStack: TabLayerStack = makeTabLayerStack()
    let quickInputModel = AgentQuickInputModel(historyStore: .shared)
    var quickInputDraftImportTask: Task<Void, Never>? {
        didSet {
            if oldValue != nil, quickInputDraftImportTask == nil {
                dispatchCompletedQuickInputQueues()
            }
        }
    }
    var quickInputSubmissionTasks: [UUID: Task<Void, Never>] = [:]
    var quickInputAutomaticTasks: [UUID: Task<Void, Never>] = [:]
    private var quickInputSecureInputCancellable: AnyCancellable?
    var quickInputLastTerminalSurfaceID: UUID?
    var agentResumeContextIDs: [UUID: String] = [:]
    private var paneSessionObservers: [UUID: Set<AnyCancellable>] = [:]
    private var observedUserSurfaceTitles: [UUID: String] = [:]
    var agentReducers: [UUID: AgentContextSignalReducer] = [:]
    var agentProgramStatuses: [UUID: AgentProgramStatus] = [:]
    private var agentRuntimeSnapshots: [UUID: [Ghostty.ContextSignal]] = [:]
    private var agentRuntimeSyncRestore: [UUID: Bool] = [:]
    private var agentCompletionArrivedUptime: [UUID: TimeInterval] = [:]
    /// Tier 3 title observations per surface (used only when neither OSC 7501
    /// nor a typed Hook context owns the pane).
    private var agentTitleWatchers: [UUID: AgentTitleIdleWatcher] = [:]
    var typedAgentHookContextIDs: [UUID: String] = [:]
    private var agentValidationWorkItems: [UUID: DispatchWorkItem] = [:]
    private var agentProcessExitSources: [UUID: (pid: Int, source: DispatchSourceProcess)] = [:]
    private var agentTier3TitleIdleWorkItems: [UUID: DispatchWorkItem] = [:]
    private var agentBackgroundPhaseWorkItems: [UUID: DispatchWorkItem] = [:]
    private var pendingBackgroundAgentActivities: [UUID: TabActivity] = [:]
    /// Brief hold before promoting a live `working` surface into `.background`
    /// presentation so transient `Stop(fullyIdle: false)` -> `PreInvocation`
    /// wakeups and OSC 7501 / hook arrival races do not flash purple.
    var agentBackgroundPhaseDebounceInterval: TimeInterval = 0.45

    var activeAgentProcessExitSourcePIDs: [UUID: Int] {
        agentProcessExitSources.mapValues(\.pid)
    }

    private var agentProcessPollCancellable: AnyCancellable?
    private var observedForegroundProcessIDs: [UUID: Int] = [:]
    private var observedSSHReconnectProcessIDs: [UUID: Int] = [:]
    private var detectedSSHReconnectProcessIDs: [UUID: Int] = [:]
    var detectedAgentInstances: [UUID: PaneDetectedAgentState] = [:]
    private var conversationDiscoveryPending = Set<UUID>()
    var remoteConversationDiscoveryTasks: [UUID: Task<Void, Never>] = [:]
    var remoteConversationDiscoveryTokens: [UUID: UUID] = [:]
    var recreatingAgentSurfaceIDs = Set<UUID>()
    var remoteConversationDiscoverer: AgentRemoteConversationDiscovery.Discoverer? =
        OMGApplicationEnvironment.isRunningTests ? nil : AgentRemoteConversationDiscovery.live
    private var agentScreenSignatures: [UUID: Int] = [:]
    private var agentScreenStableTicks: [UUID: Int] = [:]
    /// Last applied status-file signature per pane, so the one-second poll does not
    /// republish an unchanged YAML-hook Agent state.
    private var agentStatusSignatures: [UUID: String] = [:]
    private var hermesPollTasks: [UUID: Task<Void, Never>] = [:]
    private var hermesPollDates: [UUID: Date] = [:]
    private var hermesPaneContexts: [UUID: String] = [:]
    var antigravityRootURLForTesting: URL?
    var onAcknowledgeRuntimeActivityForTesting: ((UUID) -> Void)?
    var onAcknowledgeInlineActivityForTesting: ((URL, UUID) -> Void)?

    var focusedPaneSessionContext: PaneSessionContext? {
        paneSessionContext(for: focusedSurface ?? surfaceTree.first)
    }

    /// Generic workspace metadata resolved from the canonical focused session.
    var workspaceDescriptor: WorkspaceDescriptor? {
        focusedPaneSessionContext?.workspace
    }

    func agentActivity(for surface: Ghostty.SurfaceView?) -> TabActivity? {
        guard let surface else { return nil }
        return agentActivities[surface.id]
    }

    func agentResumeDescriptor(
        for surface: Ghostty.SurfaceView?
    ) -> AgentResumeDescriptor? {
        guard let surface else { return nil }
        return agentResumeDescriptors[surface.id]
    }

    /// Adopts a host-validated descriptor for a Surface created by an explicit
    /// Agent History resume action, before the resumed Agent emits its hook.
    func adoptAgentResumeDescriptor(
        _ descriptor: AgentResumeDescriptor,
        for surface: Ghostty.SurfaceView,
        title: String? = nil
    ) {
        var descriptor = descriptor
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            descriptor.restoredTitle = title
        } else if descriptor.restoredTitle == nil,
                  let previous = agentResumeDescriptors[surface.id],
                  previous.agent == descriptor.agent, previous.scope == descriptor.scope,
                  previous.conversationID == descriptor.conversationID,
                  previous.sshReplay == descriptor.sshReplay {
            descriptor.restoredTitle = previous.restoredTitle
        }
        guard descriptor.isValid, surfaceTree.contains(surface) else { return }
        if descriptor.scope == .remote {
            backfillRemoteResumeDescriptorMetadata(&descriptor, for: surface.id)
        }
        agentResumeContextIDs.removeValue(forKey: surface.id)
        recreatingAgentSurfaceIDs.remove(surface.id)
        if descriptor.conversationID != nil {
            cancelRemoteConversationDiscovery(for: surface.id)
        }
        agentResumeDescriptors[surface.id] = descriptor
        surface.agentResumeDescriptor = descriptor
        if descriptor.scope == .local, let directory = descriptor.workingDirectory, !directory.isEmpty,
           surface.pwd == nil || surface.pwd == "" {
            // Direct Agent launches have no shell integration to publish an
            // initial PWD. The resume command already establishes this CWD.
            surface.pwd = directory
        }
        if descriptor.scope == .remote, descriptor.conversationID == nil {
            scheduleRemoteConversationDiscovery(for: surface.id, preferredAgent: descriptor.agent)
        }
        refreshPresentedTerminalTitle()
        enableRestorationForResumableSession()
        invalidateRestorableState()
    }

    func restoredTitleFallback(for surface: Ghostty.SurfaceView, terminalTitle: String) -> String? {
        let title = terminalTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard title.isEmpty || title == "👻" else { return nil }
        if let context = paneSessionContext(for: surface) {
            if case .sshReady = context.state { return nil }
            if case .local = context.state {
                // A Published callback can already have updated the context
                // while SurfaceView.title still contains its previous value.
                let live = context.local.terminalTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !live.isEmpty && live != "👻" { return nil }
            }
        }
        guard let restored = agentResumeDescriptor(for: surface)?.restoredTitle else { return nil }
        let fallback = restored.trimmingCharacters(in: .whitespacesAndNewlines)
        return fallback.isEmpty ? nil : fallback
    }

    func focusedAgentActivity() -> TabActivity? {
        agentActivity(for: focusedSurface ?? surfaceTree.first)
    }

    func preferredAgentActivity() -> TabActivity? {
        let focusedID = focusedSurface?.id
        return AgentActivitySelection.preferred(allTabSurfaces.compactMap { surface in
            guard let activity = agentActivities[surface.id] else { return nil }
            return AgentActivityCandidate(
                activity: activity,
                isFocused: surface.id == focusedID
            )
        })
    }

    /// True if any terminal surface in Base or a floating Layer currently has Secure Input active.
    var hasSecureInputSurface: Bool {
        allTabSurfaces.contains(where: { $0.passwordInput })
    }

    private func makeTabLayerStack() -> TabLayerStack {
        let stack = TabLayerStack(tabID: tabSessionID)
        stack.baseSurfaceExists = { [weak self] surfaceID in
            self?.surfaceTree.contains(where: { $0.id == surfaceID }) ?? false
        }
        stack.currentBaseFocusedSurfaceID = { [weak self] in
            self?.focusedSurface?.id ?? self?.surfaceTree.first?.id
        }
        stack.baseFallbackSurfaceID = { [weak self] in
            guard let self else { return nil }
            if let focused = self.focusedSurface, self.surfaceTree.contains(focused) {
                return focused.id
            }
            return self.surfaceTree.first?.id
        }
        stack.onFocusRestored = { [weak self] target in
            guard let self else { return }
            switch target {
            case .base(let surfaceID):
                let surface = surfaceID.flatMap { id in self.surfaceTree.first(where: { $0.id == id }) }
                    ?? self.surfaceTree.first
                if let surface {
                    self.focusedSurface = surface
                    DispatchQueue.main.async {
                        Ghostty.moveFocus(to: surface)
                    }
                }
            case .layer(let layerID, let blockID):
                if let layer = self.tabLayerStack.layer(id: layerID) {
                    let resolvedBlockID = blockID ?? layer.focusedBlockID ?? layer.layout.leaves.first?.id
                    if let resolvedBlockID,
                       let surface = self.tabLayerStack.terminalSurfaces[resolvedBlockID] {
                        self.focusedSurface = surface
                        DispatchQueue.main.async {
                            Ghostty.moveFocus(to: surface)
                        }
                    }
                }
            }
        }
        stack.onEvent = { event in
            OMGControlService.shared.notifyLayerEvent(event)
        }
        return stack
    }

    override func handleLayerSurfaceClosed(_ surface: Ghostty.SurfaceView) -> Bool {
        guard tabLayerStack.layer(containingSurface: surface) != nil else { return false }
        OMGControlService.shared.notifyPaneClosed(paneID: surface.id)
        return tabLayerStack.handleTerminalBlockClosed(blockID: surface.id)
    }

    override func handleLayerFocusSplit(
        from surface: Ghostty.SurfaceView,
        direction: Ghostty.SplitFocusDirection
    ) -> Bool {
        guard tabLayerStack.layer(containingSurface: surface) != nil else { return false }
        let mapped: OMGBlockFocusDirection = switch direction {
        case .previous: .previous
        case .next: .next
        case .up: .up
        case .down: .down
        case .left: .left
        case .right: .right
        }
        _ = tabLayerStack.navigateFocus(direction: mapped, fromBlockID: surface.id)
        return true
    }

    override func handleLayerPresentTerminal(_ surface: Ghostty.SurfaceView) -> Bool {
        guard let layer = tabLayerStack.layer(containingSurface: surface) else { return false }
        _ = try? tabLayerStack.focus(id: layer.id, blockID: surface.id)
        return true
    }

    func paneSessionContext(
        for surface: Ghostty.SurfaceView?
    ) -> PaneSessionContext? {
        guard let surface else { return nil }
        return paneSessionContexts[surface.id] ?? .init(
            workingDirectory: surface.pwd,
            terminalTitle: surface.title
        )
    }
    private weak var observedVerticalTabGroup: NSWindowTabGroup?
    private var verticalTabWindowsObservation: NSKeyValueObservation?
    private var verticalTabSelectionObservation: NSKeyValueObservation?
    private weak var initialTabParent: NSWindow?
    private let initialRestoredFrame: NSRect?
    var workspaceTabAttachmentIsPending: Bool { initialTabParent != nil }
    func finishWorkspaceTabAttachment() { initialTabParent = nil }

    init(_ ghostty: Ghostty.App,
         withBaseConfig base: Ghostty.SurfaceConfiguration? = nil,
         withSurfaceTree tree: SplitTree<Ghostty.SurfaceView>? = nil,
         parent: NSWindow? = nil,
         initialFrame: NSRect? = nil,
         tabLayout: Ghostty.Config.MacOSTabLayout? = nil,
         tabSessionID: UUID? = nil,
         tabCreatedAt: Date? = nil,
         tabLastInteractionAt: Date? = nil,
         workspaceID: UUID? = nil,
         windowSessionID: UUID? = nil,
         workspaceGroupID: UUID? = nil,
         workspaceCoordinator: TerminalWorkspaceCoordinator? = nil
    ) {
        var resolvedBase = base
        if tree == nil {
            var configuration = resolvedBase ?? .init()
            if SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
                &configuration,
                policy: OhMyGhosttySettings.shared.runtimePolicy,
                enabled: OhMyGhosttySettings.shared.localRuntimeEnabled
            ) {
                resolvedBase = configuration
            }
        }
        // The window we manage is not restorable if we've specified a command
        // to execute. We do this because the restored window is meaningless at the
        // time of writing this: it'd just restore to a shell in the same directory
        // as the script. We may want to revisit this behavior when we have scrollback
        // restoration.
        self.startedWithCustomCommand = !(resolvedBase?.command ?? "").isEmpty
        let hasRuntimeDescriptor = resolvedBase?.environmentVariables[SessionRuntimeDescriptor.environmentKey] != nil
        self.restorable = Self.canRestoreWindow(
            customCommand: startedWithCustomCommand,
            mode: OhMyGhosttySettings.shared.startupMode,
            hasResumeDescriptor: hasRuntimeDescriptor
        )

        // Setup our initial derived config based on the current app config
        self.derivedConfig = DerivedConfig(ghostty.config)
        let initialBackgroundColor = ghostty.config.backgroundColor
        let parentIsOpaque = parent?.styleMask.contains(.fullScreen) == true ||
            (parent?.windowController as? BaseTerminalController)?.isBackgroundOpaque == true
        self.terminalBackgroundColor = initialBackgroundColor
        self.terminalBackgroundOpacity = ghostty.config.backgroundOpacity
        self.terminalChromeBackground = Self.chromeBackground(
            color: initialBackgroundColor,
            opacity: ghostty.config.backgroundOpacity,
            windowIsOpaque: parentIsOpaque,
            colorspaceIsDisplayP3: ghostty.config.windowColorspaceIsDisplayP3,
            linearBlending: ghostty.config.usesLinearAlphaBlending,
            usesWindowGlass: ghostty.config.backgroundBlur.isGlassStyle
        )
        self.sidebarDividerColor = ghostty.config.splitDividerColor(
            for: initialBackgroundColor
        )
        let initialTabLayout = tabLayout ?? OhMyGhosttySettings.shared.tabLayout
        self.tabSessionID = tabSessionID ?? UUID()
        let workspaceCoordinator = workspaceCoordinator ?? (parent?.windowController as? TerminalController)?.workspaceCoordinator ?? .shared
        self.workspaceCoordinator = workspaceCoordinator
        let resolvedWorkspaceID = workspaceCoordinator.workspaceID(
            for: self.tabSessionID,
            inheriting: workspaceID ?? (parent?.windowController as? TerminalController)?.workspaceID
        )
        self.workspaceID = resolvedWorkspaceID
        let parentController = parent?.windowController as? TerminalController
        self.windowSessionID = windowSessionID ?? parentController?.windowSessionID ?? UUID()
        let effectiveTabLayout = workspaceCoordinator.tabLayout(in: self.windowSessionID, fallback: initialTabLayout)
        self.tabLayout = effectiveTabLayout
        self.creationTabLayout = parentController?.creationTabLayout ?? effectiveTabLayout
        let inheritedGroup = parentController?.workspaceID == resolvedWorkspaceID ? parentController?.workspaceGroupID : nil
        self.workspaceGroupID = workspaceGroupID ?? inheritedGroup ?? UUID()
        let now = Date()
        let createdAt = tabCreatedAt ?? now
        self.tabCreatedAt = createdAt
        self.tabLastActivatedAt = now
        // State saved before this field existed has no interaction date.
        self.tabLastInteractionAtSubject = CurrentValueSubject(tabLastInteractionAt ?? createdAt)

        let sessionBase = tree == nil
            ? Self.injectingSessionID(self.tabSessionID, into: resolvedBase)
            : resolvedBase
        initialTabParent = parent
        initialRestoredFrame = initialFrame
        let parentLayout = parentController?.workspaceID == resolvedWorkspaceID ? parentController?.tabLayoutState : nil
        let initialLayoutState = parentLayout ?? VerticalTabWindowLayoutState(
            isSidebarVisible: effectiveTabLayout == .vertical &&
                OhMyGhosttySettings.shared.sidebarVisible,
            isInspectorVisible: false
        )

        super.init(
            ghostty,
            baseConfig: sessionBase,
            surfaceTree: tree,
            tabLayoutState: initialLayoutState
        )
        quickInputModel.bindPresentation(workspaceCoordinator.store.quickInputPresentation(for: self.workspaceID))
        observeQuickInputPersistence()
        (NSApp.delegate as? AppDelegate)?.inspectorRegistry.openTab(self.tabSessionID)
        DevMemoryDiagnostics.tabCreated()

        // Setup our notifications for behaviors
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(onToggleFullscreen),
            name: Ghostty.Notification.ghosttyToggleFullscreen,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onMoveTab),
            name: .ghosttyMoveTab,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onOhMyGhosttySettingsChanged),
            name: OhMyGhosttySettings.didChangeNotification,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onAgentIntegrationChanged),
            name: AgentHookInstaller.didChangeNotification,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onGotoTab),
            name: Ghostty.Notification.ghosttyGotoTab,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onCloseTab),
            name: .ghosttyCloseTab,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onCloseOtherTabs),
            name: .ghosttyCloseOtherTabs,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onCloseTabsOnTheRight),
            name: .ghosttyCloseTabsOnTheRight,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onResetWindowSize),
            name: .ghosttyResetWindowSize,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(ghosttyConfigDidChange(_:)),
            name: .ghosttyConfigDidChange,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(onFrameDidChange),
            name: NSView.frameDidChangeNotification,
            object: nil)
        center.addObserver(
            self,
            selector: #selector(onCloseWindow),
            name: .ghosttyCloseWindow,
            object: nil
        )
        quickInputSecureInputCancellable = SecureInput.shared.$enabled
            .dropFirst()
            .filter { !$0 }
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.dispatchCompletedQuickInputQueues()
            }
        synchronizePaneSessionContexts()
        startAgentProcessPolling()
        startAgentConversationTitleTracking()
        workspaceCoordinator.register(self)
        DispatchQueue.main.async { [weak self] in self?.workspaceCoordinator.sessions.capture() }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported for this view")
    }

    deinit {
        verticalTabWindowsObservation?.invalidate()
        verticalTabSelectionObservation?.invalidate()
        agentProcessPollCancellable?.cancel()
        for entry in agentProcessExitSources.values { entry.source.cancel() }
        for item in agentValidationWorkItems.values { item.cancel() }
        for item in agentTier3TitleIdleWorkItems.values { item.cancel() }
        for item in agentBackgroundPhaseWorkItems.values { item.cancel() }
        pendingTabOrganizationWorkItem?.cancel()
        quickInputSecureInputCancellable?.cancel()
        quickInputDraftImportTask?.cancel()
        for task in quickInputSubmissionTasks.values { task.cancel() }
        for task in quickInputAutomaticTasks.values { task.cancel() }
        for task in remoteConversationDiscoveryTasks.values { task.cancel() }

        // Remove all of our notificationcenter subscriptions
        let center = NotificationCenter.default
        center.removeObserver(self)
    }

    func cancelWorkspacePendingPresentation() {
        workspacePresentationGeneration &+= 1
        cancelPendingInitialPresentation()
        tabLayoutState.cancelPendingTabSelection(ObjectIdentifier(self))
    }

    func refreshWorkspaceTabs() {
        window?.tabbingIdentifier = workspaceCoordinator.nativeTabbingIdentifier(for: self)
        invalidateRestorableState()
        setupTabObservation()
    }

    private func cancelPendingInitialPresentation() {
        pendingInitialPresentation?.cancel()
        pendingInitialPresentation = nil
    }

    private func scheduleInitialPresentation(_ block: @escaping () -> Void) {
        cancelPendingInitialPresentation()

        var scheduledWorkItem: DispatchWorkItem?
        scheduledWorkItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            defer { self.pendingInitialPresentation = nil }
            guard pendingInitialPresentation?.isCancelled == false else { return }
            block()
        }

        let workItem = scheduledWorkItem!
        pendingInitialPresentation = workItem
        DispatchQueue.main.async(execute: workItem)
    }

    private func performInitialPresentationNow() {
        guard let work = pendingInitialPresentation else { return }
        work.perform()
        // The same item is already queued; do not let it run a second time.
        work.cancel()
        (window as? TerminalWindow)?.omgTabChrome?.refresh()
    }

    static func injectingSessionID(
        _ sessionID: UUID,
        into base: Ghostty.SurfaceConfiguration?
    ) -> Ghostty.SurfaceConfiguration {
        var configuration = base ?? Ghostty.SurfaceConfiguration()
        configuration.environmentVariables["OH_MY_GHOSTTY_SESSION"] = sessionID.uuidString
        configuration.environmentVariables["OH_MY_GHOSTTY_CHANNEL"] =
            OMGApplicationEnvironment.channel()
        return configuration
    }

    func capturePaneSessionState(
        for surfaceID: UUID
    ) -> PaneSessionStateSnapshot? {
        guard let context = paneSessionContexts[surfaceID] else { return nil }
        return .init(
            context: context,
            activity: agentActivities[surfaceID],
            resumeDescriptor: agentResumeDescriptors[surfaceID],
            acknowledgedAgentStatus: surfaceTree.first(where: { $0.id == surfaceID })?.acknowledgedAgentStatus,
            resumeContextID: agentResumeContextIDs[surfaceID],
            reducer: agentReducers[surfaceID],
            programStatus: agentProgramStatuses[surfaceID],
            typedHookContextID: typedAgentHookContextIDs[surfaceID],
            observedForegroundProcessID: observedForegroundProcessIDs[surfaceID],
            detectedAgent: detectedAgentInstances[surfaceID],
            screenSignature: agentScreenSignatures[surfaceID],
            screenStableTicks: agentScreenStableTicks[surfaceID],
            quickInputState: quickInputModel.state(for: surfaceID)
        )
    }

    /// Installs canonical values after the surface has changed owner. Existing
    /// target observers remain local to this controller; validation work is
    /// cancelled and recreated from the transferred reducer state.
    func restorePaneSessionState(
        _ snapshot: PaneSessionStateSnapshot,
        for surfaceID: UUID
    ) {
        guard surfaceTree.contains(where: { $0.id == surfaceID }) else { return }
        cancelAgentValidationMonitoring(for: surfaceID)
        paneSessionContexts[surfaceID] = snapshot.context
        quickInputModel.updateHistoryLocation(
            QuickInputHistoryLocation.from(snapshot.context),
            for: surfaceID
        )
        if let activity = snapshot.activity {
            agentActivities[surfaceID] = activity
        } else {
            agentActivities.removeValue(forKey: surfaceID)
        }
        if let descriptor = snapshot.resumeDescriptor {
            agentResumeDescriptors[surfaceID] = descriptor
        } else {
            agentResumeDescriptors.removeValue(forKey: surfaceID)
        }
        if let surface = surfaceTree.first(where: { $0.id == surfaceID }) {
            surface.agentResumeDescriptor = snapshot.resumeDescriptor
            surface.acknowledgedAgentStatus = snapshot.acknowledgedAgentStatus
        }
        agentResumeContextIDs[surfaceID] = snapshot.resumeContextID
        agentReducers[surfaceID] = snapshot.reducer
        agentProgramStatuses[surfaceID] = snapshot.programStatus.flatMap {
            ($0.records.isEmpty || $0.activity == nil) ? nil : $0
        }
        typedAgentHookContextIDs[surfaceID] = snapshot.typedHookContextID
        observedForegroundProcessIDs[surfaceID] = snapshot.observedForegroundProcessID
        detectedAgentInstances[surfaceID] = snapshot.detectedAgent
        agentScreenSignatures[surfaceID] = snapshot.screenSignature
        agentScreenStableTicks[surfaceID] = snapshot.screenStableTicks
        quickInputModel.restore(snapshot.quickInputState, for: surfaceID)
        if snapshot.reducer?.requiresForegroundValidation == true {
            scheduleAgentValidation(for: surfaceID)
        }
        if let detected = snapshot.detectedAgent,
           let descriptor = snapshot.resumeDescriptor,
           descriptor.scope == .local,
           descriptor.conversationID == nil,
           descriptor.agent == detected.agent {
            scheduleConversationDiscovery(
                agent: detected.agent,
                surfaceID: surfaceID,
                processGroupID: detected.processGroupID,
                launchedAt: detected.launchedAt
            )
        } else if let descriptor = snapshot.resumeDescriptor,
                  descriptor.scope == .remote,
                  descriptor.conversationID == nil {
            scheduleRemoteConversationDiscovery(for: surfaceID, preferredAgent: descriptor.agent)
        }
        objectWillChange.send()
        refreshPresentedTerminalTitle()
    }

    private func synchronizePaneSessionContexts() {
        let previousContexts = paneSessionContexts
        let surfaces = surfaceTree.map { $0 }
        let activeIDs = Set(surfaces.map(\.id))
        quickInputModel.bindHistory(to: tabSessionID, paneIDs: activeIDs)
        quickInputModel.bindGlobalTarget { [weak self] in
            (self?.focusedSurface ?? self?.surfaceTree.first)?.id
        }
        for surfaceID in paneSessionObservers.keys where !activeIDs.contains(surfaceID) {
            cancelRevisionHandoff(for: surfaceID)
        }
        paneSessionObservers = paneSessionObservers.filter { activeIDs.contains($0.key) }
        observedUserSurfaceTitles = observedUserSurfaceTitles.filter { activeIDs.contains($0.key) }
        paneSessionContexts = paneSessionContexts.filter { activeIDs.contains($0.key) }
        agentActivities = agentActivities.filter { activeIDs.contains($0.key) }
        agentResumeDescriptors = agentResumeDescriptors.filter {
            activeIDs.contains($0.key)
        }
        agentResumeContextIDs = agentResumeContextIDs.filter {
            activeIDs.contains($0.key)
        }
        agentReducers = agentReducers.filter { activeIDs.contains($0.key) }
        agentProgramStatuses = agentProgramStatuses.filter { activeIDs.contains($0.key) }
        agentRuntimeSnapshots = agentRuntimeSnapshots.filter { activeIDs.contains($0.key) }
        agentRuntimeSyncRestore = agentRuntimeSyncRestore.filter { activeIDs.contains($0.key) }
        agentCompletionArrivedUptime = agentCompletionArrivedUptime.filter { activeIDs.contains($0.key) }
        agentTitleWatchers = agentTitleWatchers.filter { activeIDs.contains($0.key) }
        typedAgentHookContextIDs = typedAgentHookContextIDs.filter {
            activeIDs.contains($0.key)
        }
        observedForegroundProcessIDs = observedForegroundProcessIDs.filter {
            activeIDs.contains($0.key)
        }
        observedSSHReconnectProcessIDs = observedSSHReconnectProcessIDs.filter {
            activeIDs.contains($0.key)
        }
        detectedSSHReconnectProcessIDs = detectedSSHReconnectProcessIDs.filter {
            activeIDs.contains($0.key)
        }
        detectedAgentInstances = detectedAgentInstances.filter {
            activeIDs.contains($0.key)
        }
        conversationDiscoveryPending.formIntersection(activeIDs)
        for (surfaceID, task) in remoteConversationDiscoveryTasks where !activeIDs.contains(surfaceID) {
            task.cancel()
        }
        remoteConversationDiscoveryTasks = remoteConversationDiscoveryTasks.filter {
            activeIDs.contains($0.key)
        }
        remoteConversationDiscoveryTokens = remoteConversationDiscoveryTokens.filter {
            activeIDs.contains($0.key)
        }
        recreatingAgentSurfaceIDs.formIntersection(activeIDs)
        agentScreenSignatures = agentScreenSignatures.filter {
            activeIDs.contains($0.key)
        }
        agentScreenStableTicks = agentScreenStableTicks.filter {
            activeIDs.contains($0.key)
        }
        pruneQuickInputState(retaining: activeIDs)
        for surfaceID in Set(agentValidationWorkItems.keys)
            .union(agentProcessExitSources.keys)
            .union(agentTier3TitleIdleWorkItems.keys)
            .union(agentBackgroundPhaseWorkItems.keys)
            .union(pendingBackgroundAgentActivities.keys)
        where !activeIDs.contains(surfaceID) {
            cancelAgentValidationMonitoring(for: surfaceID)
        }

        for surface in surfaces where paneSessionObservers[surface.id] == nil {
            if !OMGApplicationEnvironment.isRunningTests,
               surface.pendingRevisionHandoff != nil {
                startRevisionHandoffProbeIfNeeded(for: surface)
            }
            if !OMGApplicationEnvironment.isRunningTests,
               let runtime = surface.runtimeDescriptor {
                _ = SessionRuntimeHistoryStore.seedRestoredWorkingDirectoryIfNeeded(
                    on: surface,
                    descriptor: runtime
                )
            }
            let initialLocalWorkingDirectory: String? = if surface.runtimeDescriptor?.isLocal == false {
                surface.runtimeDescriptor?.connection?.localWorkingDirectory
            } else if let inline = surface.runtimeInlineSession {
                inline.descriptor.launchWorkingDirectory
            } else if surface.sshResumeDescriptor?.isAwaitingReconnect == false {
                surface.sshResumeDescriptor?.localWorkingDirectory ?? surface.pwd
            } else if surface.agentResumeDescriptor?.scope == .remote {
                surface.agentResumeDescriptor?.sshReplay?.localWorkingDirectory ?? surface.pwd
            } else {
                surface.pwd
            }
            paneSessionContexts[surface.id] = .init(
                workingDirectory: initialLocalWorkingDirectory,
                terminalTitle: surface.title
            )
            if let runtime = surface.runtimeDescriptor {
                paneSessionContexts[surface.id]?.applyRuntimeConnection(
                    runtime,
                    workingDirectory: surface.pwd,
                    state: surface.runtimeConnectionState
                )
            }
            if let inline = surface.runtimeInlineSession, let signal = inline.restorationSignal {
                paneSessionContexts[surface.id]?.apply(
                    signal, currentWorkingDirectory: surface.pwd, currentTerminalTitle: surface.title,
                    sshReplay: inline.replay
                )
            }
            if let context = paneSessionContexts[surface.id] {
                if let localCwd = context.local.workingDirectory, !localCwd.isEmpty {
                    surface.knownLocalWorkingDirectory = localCwd
                }
                surface.isShowingRemoteSession = context.isSSHSession
            }
            // Establish the local epoch before any SSH transition, even if
            // Info has never been opened and no title/PWD event was emitted.
            if let context = paneSessionContexts[surface.id] {
                TerminalHistoryService.shared.initializeSession(context, in: surface)
            }
            if let descriptor = surface.agentResumeDescriptor,
               descriptor.isValid {
                agentResumeDescriptors[surface.id] = descriptor
            }
            observedUserSurfaceTitles[surface.id] = surface.titleOverride
            var observers: Set<AnyCancellable> = []

            Publishers.CombineLatest(surface.$pwd, surface.$title)
                .dropFirst()
                .sink { [weak self, weak surface] pwd, title in
                    guard let self, let surface, self.surfaceTree.contains(surface) else { return }
                    let currentUserTitle = surface.titleOverride
                    if self.observedUserSurfaceTitles[surface.id] != currentUserTitle {
                        self.observedUserSurfaceTitles[surface.id] = currentUserTitle
                        NotificationCenter.default.post(name: .ghosttyTabPresentationDidChange, object: self)
                    }
                    var context = paneSessionContexts[surface.id] ?? .init(
                        workingDirectory: pwd,
                        terminalTitle: title
                    )
                    if let inline = surface.runtimeInlineSession,
                       !context.isSSHSession,
                       let signal = inline.restorationSignal {
                        context.apply(
                            signal,
                            currentWorkingDirectory: pwd,
                            currentTerminalTitle: title,
                            sshReplay: inline.replay
                        )
                    }
                    let isRemoteSurface = context.isSSHSession
                        || surface.runtimeInlineSession != nil
                        || surface.isShowingRemoteSession
                        || surface.sshResumeDescriptor?.isAwaitingReconnect == false
                        || surface.agentResumeDescriptor?.scope == .remote
                    let effectiveLocalPwd = isRemoteSurface ? nil : pwd
                    if let runtime = surface.runtimeDescriptor {
                        if runtime.isLocal {
                            context.updateLocalMetadata(workingDirectory: effectiveLocalPwd, terminalTitle: title)
                            if !OMGApplicationEnvironment.isRunningTests {
                                let historyCwd = isRemoteSurface ? context.local.workingDirectory : pwd
                                if historyCwd != nil {
                                    _ = SessionRuntimeHistoryStore.save(
                                        commands: TerminalHistoryService.shared.commands(for: surface.id),
                                        workingDirectory: historyCwd,
                                        for: runtime,
                                        paneID: surface.id
                                    )
                                }
                            }
                        } else {
                            context.applyRuntimeConnection(
                                runtime,
                                workingDirectory: pwd,
                                state: surface.runtimeConnectionState
                            )
                            if !OMGApplicationEnvironment.isRunningTests, pwd != nil {
                                _ = SessionRuntimeHistoryStore.save(
                                    commands: TerminalHistoryService.shared.commands(for: surface.id),
                                    workingDirectory: pwd,
                                    for: runtime,
                                    paneID: surface.id
                                )
                            }
                        }
                    } else {
                        context.updateLocalMetadata(workingDirectory: effectiveLocalPwd, terminalTitle: title)
                    }
                    updatePaneSessionContext(context, for: surface.id)
                    updateAgentTitleActivity(title, for: surface.id)
                    sessionCheckpointStateDidChange()
                }
                .store(in: &observers)

            for buffered in surface.beginContextSignalObservation() {
                processContextSignal(buffered, for: surface)
            }

            surface.$contextSignal
                .dropFirst()
                .compactMap { $0 }
                .sink { [weak self, weak surface] signal in
                    guard let self, let surface else { return }
                    self.processContextSignal(signal, for: surface)
                }
                .store(in: &observers)

            surface.$passwordInput
                .dropFirst()
                .sink { [weak self, weak surface] isPasswordInput in
                    guard let self, let surface, self.surfaceTree.contains(surface) else { return }
                    if isPasswordInput, self.quickInputModel.targetSurfaceID == surface.id {
                        self.quickInputDraftImportTask?.cancel()
                    }
                    // `@Published` emits in `willSet` before `surface.passwordInput`
                    // and `SecureInput` finish updating in `didSet`.
                    DispatchQueue.main.async { [weak self, weak surface] in
                        guard let self, let surface, self.surfaceTree.contains(surface) else { return }
                        self.objectWillChange.send()
                        if !surface.blocksProgrammaticInput {
                            if self.quickInputModel.targetSurfaceID == surface.id {
                                let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                                if self.quickInputModel.statusMessage == strings.quickInputPasswordLockedMessage {
                                    self.quickInputModel.setStatusMessage(nil)
                                }
                            }
                            self.dispatchCompletedQuickInputQueues()
                        }
                    }
                }
                .store(in: &observers)

            paneSessionObservers[surface.id] = observers
        }
        var historyLocations: [UUID: QuickInputHistoryLocation] = [:]
        for surface in surfaces {
            if let location = QuickInputHistoryLocation.from(paneSessionContext(for: surface)) {
                historyLocations[surface.id] = location
            }
        }
        quickInputModel.updateHistoryLocations(historyLocations)
        if paneSessionContexts != previousContexts {
            NotificationCenter.default.post(
                name: .terminalPaneSessionContextsDidChange,
                object: self
            )
        }
    }

    static func shouldRespawnRelay(for state: SessionRuntimeConnectionState) -> Bool {
        switch state {
        case .reconnecting:
            return true
        case .failed(_, let retryable):
            return retryable
        case .connecting, .attention, .sessionGone, .ready, .exited:
            return false
        }
    }

    func refreshInlineRuntimeState(
        for surface: Ghostty.SurfaceView,
        handoff: SessionRuntimeHandoff = .shared
    ) {
        guard let validated = handoff.readValidatedInlineSession(for: surface) else {
            if surface.runtimeInlineSession?.isRunningInThisBoot != true {
                surface.inlineRuntimeConnectionState = nil
            }
            return
        }
        surface.runtimeInlineSession = validated
        switch validated.phase {
        case "session_gone":
            markPaneAwaitingRuntimeRecreate(for: surface.id)
            surface.inlineRuntimeConnectionState = .sessionGone(
                message: SessionRuntimeConnectionState.sanitizeMessage(validated.message)
            )
        case "ready":
            surface.inlineRuntimeConnectionState = nil
            if recreatingAgentSurfaceIDs.contains(surface.id) {
                scheduleRecreatedRemoteAgentVerification(for: surface.id)
            }
        default:
            break
        }
    }

    private func processContextSignal(
        _ signal: Ghostty.ContextSignal,
        for surface: Ghostty.SurfaceView
    ) {
        if consumeAgentRuntimeSnapshot(signal, for: surface) { return }
        if signal.id == "omg-program-status" || signal.id == "omg-osc26" {
            consumeProgramStatus(signal.metadata, isTAP: signal.id == "omg-osc26", for: surface)
            return
        }
        if SessionRuntimeHandoff.shared.accept(signal, source: surface, controller: self) { return }
        if signal.id == "omg-inline-password" {
            if surface.runtimeInlineSession != nil, signal.metadata == "0" || signal.metadata == "1" {
                let active = signal.metadata == "1"
                surface.runtimeInlineSession?.passwordInput = active
                surface.passwordInput = active
            }
            return
        }
        if signal.id == "omg-inline-state" {
            if signal.action == .start,
               let inline = surface.runtimeInlineSession,
               signal.metadata.isEmpty || signal.metadata == inline.connectionID {
                refreshInlineRuntimeState(for: surface)
            }
            return
        }
        if signal.action == .end, surface.runtimeInlineSession?.connectionID == signal.id {
            surface.runtimeInlineSession = nil
            surface.inlineRuntimeConnectionState = nil
            surface.passwordInput = false
        } else if signal.action == .start, surface.runtimeInlineSession?.connectionID == signal.id {
            refreshInlineRuntimeState(for: surface)
        }
        if signal.id == "omg-runtime-state", let runtime = surface.runtimeDescriptor {
            guard let state = SessionRuntimeConnectionState.decode(signal.metadata) else { return }
            if state.isSessionGone {
                markPaneAwaitingRuntimeRecreate(for: surface.id)
            }
            surface.runtimeConnectionState = state
            if !OMGApplicationEnvironment.isRunningTests {
                if state == .ready {
                    _ = SessionRuntimeHistoryStore.seedRestoredWorkingDirectoryIfNeeded(
                        on: surface,
                        descriptor: runtime
                    )
                } else if Self.shouldRespawnRelay(for: state) {
                    _ = try? SessionRuntimeConnections.shared.prepareBatch(runtime)
                }
            }
            var context = paneSessionContexts[surface.id] ?? .init(
                workingDirectory: surface.pwd,
                terminalTitle: surface.title
            )
            context.applyRuntimeConnection(
                runtime,
                workingDirectory: surface.pwd,
                state: state
            )
            updatePaneSessionContext(context, for: surface.id)
            return
        }
        var context = paneSessionContexts[surface.id] ?? .init(
            workingDirectory: surface.pwd,
            terminalTitle: surface.title
        )
        let wasSSHSession = context.isSSHSession
        let sshReplay: SSHReplayDescriptor? = if signal.action == .start,
           signal.id.hasPrefix("omg-ssh-") {
            SSHReplayStore.load(connectionID: signal.id)
                ?? surface.pendingSSHLaunchReplay
                ?? (surface.runtimeInlineSession?.connectionID == signal.id ? surface.runtimeInlineSession?.replay : nil)
        } else {
            nil
        }
        if signal.action == .start, signal.id.hasPrefix("omg-ssh-"), sshReplay != nil {
            surface.pendingSSHLaunchReplay = nil
        }
        context.apply(
            signal,
            currentWorkingDirectory: surface.pwd,
            currentTerminalTitle: surface.title,
            sshReplay: sshReplay
        )
        if let session = AgentContextSignalReducer.sessionSignal(from: signal),
           session.scope == .remote,
           let workingDirectory = session.workingDirectory {
            context.applyInferredRemoteWorkingDirectory(workingDirectory)
        }
        let didEndSSHSession = wasSSHSession && !context.isSSHSession
        updatePaneSessionContext(context, for: surface.id)
        updateSSHResumeDescriptor(context, for: surface.id)
        registerTypedAgentHookSignal(signal, for: surface.id)
        updateAgentActivity(signal, for: surface.id)
        if didEndSSHSession {
            surface.pendingSSHLaunchReplay = nil
            clearRemoteAgentState(for: surface.id)
        }
    }

    private func startAgentProcessPolling() {
        agentProcessPollCancellable = Timer.publish(
            every: 1,
            on: .main,
            in: .common
        ).autoconnect().sink { [weak self] _ in
            self?.pollSSHReconnectProcesses()
            self?.pollLocalAgentProcesses()
            self?.pollHermesPanes()
        }
    }

    private func pollSSHReconnectProcesses() {
        for surface in surfaceTree {
            if surface.inlineRuntimeConnectionState != nil {
                refreshInlineRuntimeState(for: surface)
            }
            let surfaceID = surface.id
            let processGroupID = surface.surfaceModel?.foregroundPID
            guard var context = paneSessionContexts[surfaceID] else { continue }

            if let detected = detectedSSHReconnectProcessIDs[surfaceID] {
                if processGroupID == detected,
                   Self.processGroupExists(detected),
                   context.inferredSSHProcessGroupID == detected {
                    continue
                }
                context.endDetectedSSHReconnect(processGroupID: detected)
                updatePaneSessionContext(context, for: surfaceID)
                updateSSHResumeDescriptor(context, for: surfaceID)
                clearRemoteAgentState(for: surfaceID)
                detectedSSHReconnectProcessIDs.removeValue(forKey: surfaceID)
                observedSSHReconnectProcessIDs.removeValue(forKey: surfaceID)
                continue
            }

            guard case .local = context.state,
                  let alias = context.disconnectedSSH?.alias,
                  let processGroupID else {
                observedSSHReconnectProcessIDs.removeValue(forKey: surfaceID)
                continue
            }
            guard observedSSHReconnectProcessIDs[surfaceID] != processGroupID else {
                continue
            }
            observedSSHReconnectProcessIDs[surfaceID] = processGroupID
            DispatchQueue.global(qos: .utility).async { [weak self] in
                let commands = Self.processGroupCommandLines(processGroupID)
                let isReconnect = commands.map {
                    PaneSessionContext.isSSHReconnectCommand($0, alias: alias)
                } ?? false
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          isReconnect,
                          observedSSHReconnectProcessIDs[surfaceID] == processGroupID,
                          let currentSurface = surfaceTree.first(where: { $0.id == surfaceID }),
                          currentSurface.surfaceModel?.foregroundPID == processGroupID,
                          var current = paneSessionContexts[surfaceID],
                          case .local = current.state else { return }
                    current.applyDetectedSSHReconnect(processGroupID: processGroupID)
                    updatePaneSessionContext(current, for: surfaceID)
                    detectedSSHReconnectProcessIDs[surfaceID] = processGroupID
                }
            }
        }
    }

    private func pollLocalAgentProcesses() {
        let detectsAgents = AgentStatusPlugin.isEnabled
        guard detectsAgents || SSHPlugin.isEnabled else { return }
        for surface in surfaceTree {
            guard var context = paneSessionContexts[surface.id] else { continue }
            guard let processGroupID = surface.surfaceModel?.foregroundPID else {
                continue
            }

            if let inferredProcessGroupID = context.inferredSSHProcessGroupID {
                guard inferredProcessGroupID != processGroupID else { continue }
                if context.finishForegroundSSH(
                    processGroupID: inferredProcessGroupID,
                    currentWorkingDirectory: surface.pwd,
                    currentTerminalTitle: surface.title
                ) {
                    updatePaneSessionContext(context, for: surface.id)
                    updateSSHResumeDescriptor(context, for: surface.id)
                    clearRemoteAgentState(for: surface.id)
                    observedForegroundProcessIDs.removeValue(forKey: surface.id)
                }
            }

            guard case .local = context.state else {
                clearDetectedAgent(for: surface.id, force: true)
                observedForegroundProcessIDs.removeValue(forKey: surface.id)
                continue
            }
            if let detected = detectedAgentInstances[surface.id] {
                if !detectsAgents ||
                    (detected.agent.definition.hook.kind == .none &&
                        !AgentHookInstaller().isInstalled(detected.agent)) {
                    clearDetectedAgent(for: surface.id, force: true)
                    observedForegroundProcessIDs.removeValue(forKey: surface.id)
                } else if detected.processGroupID != processGroupID,
                          !Self.processGroupExists(detected.processGroupID) {
                    clearDetectedAgent(for: surface.id, force: true)
                } else {
                    updateScreenFallback(for: surface, detected: detected)
                }
            }
            if let status = agentProgramStatuses[surface.id], !status.isRemote,
               let foreground = status.foregroundProcessGroup,
               foreground != processGroupID,
               !Self.processGroupExists(foreground) {
                agentProgramStatuses.removeValue(forKey: surface.id)
                let activity = agentReducers[surface.id]?.currentActivity
                applyAgentActivityUpdate(activity.map(AgentActivityUpdate.set) ?? .clear, for: surface.id)
            }
            guard observedForegroundProcessIDs[surface.id] != processGroupID else {
                continue
            }
            observedForegroundProcessIDs[surface.id] = processGroupID
            let surfaceID = surface.id
            DispatchQueue.global(qos: .utility).async { [weak self] in
                let commands = Self.processGroupCommandLines(processGroupID)
                let agent = detectsAgents ? commands.flatMap {
                    LocalAgentProcessDetector.detect(in: $0)
                } : nil
                let exactSSH = SSHProcessArguments.observe(groupID: processGroupID)
                let ssh = exactSSH?.observation ?? commands.map {
                    ForegroundSSHProcessDetector.observe(in: $0)
                } ?? .none
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          observedForegroundProcessIDs[surfaceID] == processGroupID,
                          let currentSurface = surfaceTree.first(where: { $0.id == surfaceID }),
                          currentSurface.surfaceModel?.foregroundPID == processGroupID,
                          let context = paneSessionContexts[surfaceID],
                          case .local = context.state else { return }
                    applyObservedForegroundProcess(
                        agent: agent,
                        ssh: ssh,
                        processGroupID: processGroupID,
                        surfaceID: surfaceID,
                        sshReplay: exactSSH?.replay
                    )
                }
            }
        }
    }

    func applyObservedForegroundProcess(
        agent: SupportedAgent?,
        ssh: ForegroundSSHProcessObservation,
        processGroupID: Int,
        surfaceID: UUID,
        sshReplay: SSHReplayDescriptor? = nil
    ) {
        switch ssh {
        case .interactive(let alias, let transferTarget):
            if var status = agentProgramStatuses[surfaceID], !status.isRemote,
               status.foregroundProcessGroup == nil || status.foregroundProcessGroup == processGroupID {
                status.isRemote = true
                status.foregroundProcessGroup = nil
                agentProgramStatuses[surfaceID] = status
            }
            clearDetectedAgent(for: surfaceID, force: true)
            guard let surface = surfaceTree.first(where: { $0.id == surfaceID }) else {
                return
            }
            var context = paneSessionContexts[surfaceID] ?? .init(
                workingDirectory: surface.pwd,
                terminalTitle: surface.title
            )
            let remoteWorkingDirectory: String? = if let descriptor =
                agentResumeDescriptors[surfaceID],
               descriptor.scope == .remote,
               agentReducers[surfaceID]?.hasRemoteActivity == true {
                descriptor.workingDirectory
            } else {
                nil
            }
            context.observeForegroundSSH(
                alias: alias,
                transferTarget: transferTarget,
                processGroupID: processGroupID,
                currentWorkingDirectory: surface.pwd,
                currentTerminalTitle: surface.title,
                remoteWorkingDirectory: remoteWorkingDirectory,
                replay: sshReplay
            )
            updatePaneSessionContext(context, for: surfaceID)
            updateSSHResumeDescriptor(context, for: surfaceID)
            if let status = agentProgramStatuses[surfaceID], status.isRemote {
                synchronizeProgramStatusResumeDescriptor(status: status, for: surface)
            }

        case .ambiguous:
            // An OpenSSH process exists but its argv does not prove an
            // interactive pane. Preserve remote hook state conservatively,
            // but do not expose a guessed host/workspace.
            clearDetectedAgent(for: surfaceID, force: true)

        case .none:
            clearRemoteAgentState(for: surfaceID)
            applyDetectedAgent(
                agent,
                processGroupID: processGroupID,
                surfaceID: surfaceID
            )
        }
    }

    func applyDetectedAgent(
        _ agent: SupportedAgent?,
        processGroupID: Int,
        surfaceID: UUID
    ) {
        guard let agent else { return }
        if agent.definition.hook.kind == .none,
           !AgentHookInstaller().isInstalled(agent) {
            clearDetectedAgent(for: surfaceID, force: true)
            return
        }
        let id = "omg-agent-\(agent.rawValue)-\(processGroupID)"
        let launchedAt = detectedAgentInstances[surfaceID]?.processGroupID == processGroupID
            ? detectedAgentInstances[surfaceID]?.launchedAt ?? Date()
            : Date()
        detectedAgentInstances[surfaceID] = .init(
            id: id,
            processGroupID: processGroupID,
            agent: agent,
            launchedAt: launchedAt
        )
        if var status = agentProgramStatuses[surfaceID], !status.isRemote,
           status.activity?.source == agent.rawValue {
            status.foregroundProcessGroup = processGroupID
            agentProgramStatuses[surfaceID] = status
        }
        scheduleConversationDiscovery(
            agent: agent,
            surfaceID: surfaceID,
            processGroupID: processGroupID,
            launchedAt: launchedAt
        )
        // A previous Agent can terminate between foreground samples and leave
        // an error activity behind. Suppress the synthesized idle event when
        // this exact context or a live PID-scoped hook context for the same
        // Agent is already active; a newly detected process group supersedes
        // any older or terminated Agent context.
        if let reducer = agentReducers[surfaceID],
           reducer.hasActiveLocalContext(
               for: agent,
               processGroupID: processGroupID,
               isProcessAlive: Self.processExists,
               isProcessGroupAlive: Self.processGroupExists
           ) {
            return
        }
        updateAgentActivity(.init(
            action: .start,
            id: id,
            metadata: "type=app;omg_agent=\(agent.rawValue);" +
                "omg_scope=local;omg_liveness=pgid;omg_state=idle"
        ), for: surfaceID)
    }

    /// Probe the terminal client, then resolve its exact session via the TTY
    /// breadcrumb. Remote panes use the same probe on the connected SSH account.
    private func pollHermesPanes() {
        guard AgentStatusPlugin.isEnabled else { return }
        let activeIDs = Set(surfaceTree.map(\.id))
        for (id, task) in hermesPollTasks where !activeIDs.contains(id) {
            task.cancel()
            hermesPollTasks.removeValue(forKey: id)
            hermesPollDates.removeValue(forKey: id)
            hermesPaneContexts.removeValue(forKey: id)
            agentStatusSignatures.removeValue(forKey: id)
        }
        for surface in surfaceTree {
            let id = surface.id
            guard hermesPollTasks[id] == nil,
                  Date().timeIntervalSince(hermesPollDates[id] ?? .distantPast) >= 2,
                  let context = paneSessionContexts[id],
                  let foreground = surface.surfaceModel?.foregroundPID else { continue }
            let connection: GitSSHConnection?
            let tty: String?
            switch context.state {
            case .local:
                guard AgentHookPresenceCache.shared.isInstalled(.hermes) == true else { continue }
                let hasLocalHermes = detectedAgentInstances[id]?.agent == .hermes ||
                    hermesPaneContexts[id] != nil
                let trackedByRuntimeSocket = surface.runtimeDescriptor != nil &&
                    typedAgentHookContextIDs[id] != nil &&
                    hermesPaneContexts[id] == nil
                guard hasLocalHermes, !trackedByRuntimeSocket else { continue }
                connection = nil
                tty = surface.surfaceModel?.ttyName
            case .sshReady(let ssh, _):
                let trackedByRemoteRuntime = surface.runtimeInlineSession != nil &&
                    typedAgentHookContextIDs[id] != nil &&
                    hermesPaneContexts[id] == nil
                guard !trackedByRemoteRuntime else { continue }
                connection = try? GitSSHConnection(session: context)
                tty = ssh.remoteTTY
                guard connection != nil else { continue }
            case .sshConnecting:
                continue
            }
            guard let tty else { continue }
            let remoteScript: String?
            if connection != nil {
                guard let script = try? HermesPaneStatus.script(tty: tty) else { continue }
                remoteScript = script
            } else {
                remoteScript = nil
            }
            hermesPollDates[id] = Date()
            hermesPollTasks[id] = Task { [weak self] in
                defer { self?.hermesPollTasks.removeValue(forKey: id) }
                do {
                    let snapshot: HermesPaneStatus.Snapshot?
                    if let connection {
                        guard let remoteScript else { return }
                        // This probe reads only metadata on the exact connected account.
                        let result = try await SSHSessionTransport.run(
                            connection: connection, command: "exec python3 -",
                            stdin: Data(remoteScript.utf8), limit: 8192, timeout: 5
                        )
                        guard result.isSuccess else { return }
                        snapshot = try? JSONDecoder().decode(
                            HermesPaneStatus.Snapshot.self,
                            from: result.stdout
                        )
                    } else {
                        snapshot = try await HermesLocalStatusCache.shared.snapshot(tty: tty)
                        if let snapshot, snapshot.pgid != foreground { return }
                    }
                    guard !Task.isCancelled,
                          let self,
                          let currentSurface = surfaceTree.first(where: { $0.id == id }),
                          paneSessionContexts[id]?.state == context.state,
                          currentSurface.surfaceModel?.foregroundPID == foreground else { return }
                    applyHermesSnapshot(snapshot, surfaceID: id, remote: connection != nil)
                } catch {
                    // A failed transport probe does not prove the client exited.
                }
            }
        }
    }

    private func applyHermesSnapshot(
        _ snapshot: HermesPaneStatus.Snapshot?, surfaceID: UUID, remote: Bool
    ) {
        guard let snapshot else {
            if let previous = hermesPaneContexts.removeValue(forKey: surfaceID) {
                updateAgentActivity(.init(action: .end, id: previous, metadata: "type=app"), for: surfaceID)
            }
            agentStatusSignatures.removeValue(forKey: surfaceID)
            return
        }
        let identity = "omg-agent-hermes-\(snapshot.pgid)"
        let signature = "\(identity)|\(snapshot.revision)|\(remote)"
        guard agentStatusSignatures[surfaceID] != signature else { return }
        agentStatusSignatures[surfaceID] = signature
        hermesPaneContexts[surfaceID] = identity
        if agentResumeDescriptors[surfaceID]?.conversationID?.rawValue.hasPrefix("test-") == true {
            clearAgentResumeDescriptor(for: surfaceID)
        }
        var metadata = "type=app;omg_agent=hermes;omg_scope=\(remote ? "remote" : "local");" +
            "omg_liveness=pgid;omg_state=\(snapshot.state)"
        if let sid = snapshot.conversation { metadata += ";omg_conversation=\(sid)" }
        if let cwd = snapshot.cwd,
           let encoded = cwd.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(
               CharacterSet(charactersIn: ";=%")
           )) { metadata += ";omg_cwd=\(encoded)" }
        updateAgentActivity(.init(action: .start, id: identity, metadata: metadata), for: surfaceID)
    }

    private func updateScreenFallback(
        for surface: Ghostty.SurfaceView,
        detected: PaneDetectedAgentState
    ) {
        let definition = detected.agent.definition
        guard definition.hook.kind == .none else { return }
        // Screen redraws and quiet periods do not prove a task started or
        // completed. Only agent-specific status markers may drive activity.
        guard let nextState = AgentScreenStatusDetector.detect(
            definition: definition,
            screen: surface.cachedScreenContents.get()
        ) else { return }
        guard agentActivities[surface.id]?.state != nextState else { return }
        let attention = nextState == .needsAttention
            ? ";omg_attention=permission"
            : ""
        updateAgentActivity(.init(
            action: .start,
            id: detected.id,
            metadata: "type=app;omg_agent=\(detected.agent.rawValue);" +
                "omg_scope=local;omg_liveness=pgid;" +
                "omg_state=\(nextState.rawValue)\(attention)"
        ), for: surface.id)
    }

    private func scheduleConversationDiscovery(
        agent: SupportedAgent,
        surfaceID: UUID,
        processGroupID: Int,
        launchedAt: Date,
        attempt: Int = 0
    ) {
        guard agentResumeDescriptors[surfaceID]?.conversationID == nil,
              let workingDirectory = paneSessionContexts[surfaceID]?.workingDirectory,
              conversationDiscoveryPending.insert(surfaceID).inserted else {
            return
        }
        let delays: [TimeInterval] = [2, 3, 5, 8, 13]
        guard attempt < delays.count else {
            conversationDiscoveryPending.remove(surfaceID)
            return
        }
        let claimed = claimedConversationIDs(for: agent, scope: .local, excludingSurfaceID: surfaceID)
        DispatchQueue.global(qos: .utility).asyncAfter(
            deadline: .now() + delays[attempt]
        ) { [weak self] in
            let conversationID = AgentConversationStore.discover(
                agent: agent,
                workingDirectory: workingDirectory,
                launchedAfter: launchedAt,
                excluding: claimed,
                processGroupID: processGroupID
            )
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                conversationDiscoveryPending.remove(surfaceID)
                guard detectedAgentInstances[surfaceID]?.processGroupID == processGroupID,
                      var descriptor = agentResumeDescriptors[surfaceID],
                      descriptor.agent == agent,
                      descriptor.scope == .local,
                      descriptor.conversationID == nil else { return }
                let stillClaimed = self.claimedConversationIDs(for: agent, scope: .local, excludingSurfaceID: surfaceID)
                guard let conversationID, !stillClaimed.contains(conversationID) else {
                    scheduleConversationDiscovery(
                        agent: agent,
                        surfaceID: surfaceID,
                        processGroupID: processGroupID,
                        launchedAt: launchedAt,
                        attempt: attempt + 1
                    )
                    return
                }
                descriptor.conversationID = conversationID
                agentResumeDescriptors[surfaceID] = descriptor
                surfaceTree.first(where: { $0.id == surfaceID })?
                    .agentResumeDescriptor = descriptor
                invalidateRestorableState()
                NotificationCenter.default.post(
                    name: .terminalPaneSessionContextsDidChange,
                    object: self
                )
            }
        }
    }

    private func clearDetectedAgent(for surfaceID: UUID, force: Bool) {
        guard let detected = detectedAgentInstances[surfaceID],
              force || !Self.processGroupExists(detected.processGroupID) else {
            return
        }
        detectedAgentInstances.removeValue(forKey: surfaceID)
        if let status = agentProgramStatuses[surfaceID], !status.isRemote,
           status.foregroundProcessGroup == detected.processGroupID ||
               status.activity?.source == detected.agent.rawValue {
            agentProgramStatuses.removeValue(forKey: surfaceID)
            updateAcknowledgedAgentStatus(for: surfaceID) { $0.program = nil }
        } else if surfaceTree.first(where: { $0.id == surfaceID })?
            .acknowledgedAgentStatus?.program?.agent == detected.agent.rawValue {
            updateAcknowledgedAgentStatus(for: surfaceID) { $0.program = nil }
        }
        if typedAgentHookContextIDs[surfaceID] == detected.id {
            typedAgentHookContextIDs.removeValue(forKey: surfaceID)
        }
        agentScreenSignatures.removeValue(forKey: surfaceID)
        agentScreenStableTicks.removeValue(forKey: surfaceID)
        agentStatusSignatures.removeValue(forKey: surfaceID)
        agentTitleWatchers.removeValue(forKey: surfaceID)
        updateAgentActivity(.init(
            action: .end,
            id: detected.id,
            metadata: "type=app"
        ), for: surfaceID)
    }

    private final class ProcessCancellationBox: @unchecked Sendable {
        private let lock = NSLock()
        private var process: Process?
        private var cancelled = false

        func launch(_ process: Process) throws -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if cancelled { return false }
            try process.run()
            self.process = process
            return true
        }

        func cancel() {
            lock.lock()
            cancelled = true
            let running = process
            process = nil
            lock.unlock()
            if let running, running.isRunning {
                running.terminate()
            }
        }

        func clear() {
            lock.lock()
            process = nil
            lock.unlock()
        }

        var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return cancelled
        }
    }

    static var processGroupProbeForTesting: (@Sendable (Int) async -> String?)?

    static func probeProcessGroupCommandLines(
        _ processGroupID: Int
    ) async -> String? {
        if let provider = processGroupProbeForTesting {
            return await provider(processGroupID)
        }
        return await processGroupCommandLinesAsync(processGroupID)
    }

    nonisolated static func processGroupCommandLinesAsync(
        _ processGroupID: Int
    ) async -> String? {
        guard !Task.isCancelled else { return nil }
        let box = ProcessCancellationBox()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    let result = runProcessGroupCommandLines(
                        processGroupID,
                        cancellationBox: box
                    )
                    continuation.resume(returning: result)
                }
            }
        } onCancel: {
            box.cancel()
        }
    }

    nonisolated static func processGroupCommandLines(
        _ processGroupID: Int
    ) -> String? {
        runProcessGroupCommandLines(processGroupID, cancellationBox: nil)
    }

    nonisolated private static func runProcessGroupCommandLines(
        _ processGroupID: Int,
        cancellationBox: ProcessCancellationBox?
    ) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/ps")
        process.arguments = [
            "-o", "command=",
            "-g", String(processGroupID),
        ]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        defer {
            try? output.fileHandleForReading.close()
            try? output.fileHandleForWriting.close()
        }
        do {
            if let cancellationBox {
                guard try cancellationBox.launch(process) else { return nil }
            } else {
                try process.run()
            }
            defer {
                cancellationBox?.clear()
                if process.isRunning {
                    process.terminate()
                    process.waitUntilExit()
                }
            }
            let handle = output.fileHandleForReading
            var captured = Data()
            while let chunk = try handle.read(upToCount: 8 * 1024),
                  !chunk.isEmpty {
                if cancellationBox?.isCancelled == true { return nil }
                let remaining = max(0, 64 * 1024 - captured.count)
                if remaining > 0 { captured.append(chunk.prefix(remaining)) }
            }
            process.waitUntilExit()
            if cancellationBox?.isCancelled == true { return nil }
            guard process.terminationStatus == 0 else { return nil }
            guard var text = String(data: captured, encoding: .utf8) else { return nil }
            if processGroupID > 1, let pid = pid_t(exactly: processGroupID) {
                var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
                if proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 {
                    let executablePath = String(cString: buffer)
                    if !executablePath.isEmpty {
                        text += "\n\(executablePath)\n"
                    }
                }
            }
            return text
        } catch {
            return nil
        }
    }

    func updateAgentTitleActivity(
        _ title: String,
        for surfaceID: UUID
    ) {
        // Tier 1 (OSC 7501 / TAP) and typed Tier 2 Hooks strictly outrank Tier 3
        // title heuristics; hard-disable Tier 3 whenever either is present.
        guard agentProgramStatuses[surfaceID] == nil,
              typedAgentHookContextIDs[surfaceID] == nil else {
            agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
            return
        }
        guard let descriptor = agentResumeDescriptors[surfaceID],
              let contextID = agentResumeContextIDs[surfaceID] else { return }
        let definition = descriptor.agent.definition
        let status = definition.titleStatus
        let now = Date()
        agentTitleWatchers[surfaceID, default: AgentTitleIdleWatcher()].observe(
            title: title,
            status: status,
            now: now
        )
        guard let state = AgentTitleStatusReconciler.nextState(
            status: status,
            title: title,
            current: agentActivities[surfaceID]?.state,
            typedHookOwnsContext: false
        ) else {
            if agentTitleWatchers[surfaceID]?.detected != .idle {
                agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
            }
            return
        }
        if state == .idle {
            let confirmed = agentTitleWatchers[surfaceID]?.confirmsIdle(
                now: now,
                delay: AgentTitleStatusReconciler.idleConfirmationDelay
            ) == true
            if !confirmed {
                scheduleTier3TitleIdleConfirmation(for: surfaceID, contextID: contextID)
                return
            }
        }
        agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
        let attention = state == .needsAttention ? ";omg_attention=permission" : ""
        updateAgentActivity(.init(
            action: .start,
            id: contextID,
            metadata: "type=app;omg_agent=\(descriptor.agent.rawValue);" +
                "omg_scope=\(descriptor.scope.rawValue);omg_state=\(state.rawValue)" +
                "\(attention);omg_tier=fallback"
        ), for: surfaceID)
    }

    private func scheduleTier3TitleIdleConfirmation(
        for surfaceID: UUID,
        contextID: String
    ) {
        agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)
            guard self.agentProgramStatuses[surfaceID] == nil,
                  self.typedAgentHookContextIDs[surfaceID] != contextID,
                  let descriptor = self.agentResumeDescriptors[surfaceID],
                  self.agentResumeContextIDs[surfaceID] == contextID,
                  let current = self.agentActivities[surfaceID]?.state,
                  current == .working || current == .needsAttention,
                  self.agentTitleWatchers[surfaceID]?.confirmsIdle(
                      now: Date(),
                      delay: AgentTitleStatusReconciler.idleConfirmationDelay
                  ) == true else { return }
            self.updateAgentActivity(.init(
                action: .start,
                id: contextID,
                metadata: "type=app;omg_agent=\(descriptor.agent.rawValue);" +
                    "omg_scope=\(descriptor.scope.rawValue);omg_state=idle;omg_tier=fallback"
            ), for: surfaceID)
        }
        agentTier3TitleIdleWorkItems[surfaceID] = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + AgentTitleStatusReconciler.idleConfirmationDelay + 0.05,
            execute: workItem
        )
    }

    private func registerTypedAgentHookSignal(
        _ signal: Ghostty.ContextSignal,
        for surfaceID: UUID
    ) {
        guard signal.id.hasPrefix("omg-agent-") else { return }
        switch signal.action {
        case .start:
            guard !signal.metadata.contains("omg_tier=fallback"),
                  AgentContextSignalReducer.sessionSignal(from: signal) != nil else {
                return
            }
            typedAgentHookContextIDs[surfaceID] = signal.id
            agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
        case .end:
            guard typedAgentHookContextIDs[surfaceID] == signal.id else { return }
            typedAgentHookContextIDs.removeValue(forKey: surfaceID)
        }
    }

    private func updateAgentActivity(
        _ signal: Ghostty.ContextSignal,
        for surfaceID: UUID
    ) {
        guard AgentStatusPlugin.isEnabled else {
            agentProgramStatuses.removeValue(forKey: surfaceID)
            agentReducers.removeValue(forKey: surfaceID)
            agentTitleWatchers.removeValue(forKey: surfaceID)
            typedAgentHookContextIDs.removeValue(forKey: surfaceID)
            cancelAgentValidationMonitoring(for: surfaceID)
            setAcknowledgedAgentStatus(nil, for: surfaceID)
            clearAgentResumeDescriptor(for: surfaceID)
            if agentActivities.removeValue(forKey: surfaceID) != nil {
                objectWillChange.send()
            }
            return
        }
        updateAgentResumeDescriptor(signal, for: surfaceID)
        if let target = AgentContextSignalReducer.backgroundWorkingTarget(from: signal),
           let programActivity = agentProgramStatuses[surfaceID]?.activity,
           programActivity.source == target.agent.rawValue,
           programActivity.phase != .background,
           programActivity.state == .done ||
               programActivity.state == .idle ||
               programActivity.state == .error,
           target.agent.definition.nativeOSC7501TracksBackground ||
               target.context == AgentContextSignalReducer.syntheticBackgroundContext {
            return
        }
        var reducer = agentReducers[surfaceID] ?? AgentContextSignalReducer()
        let hadRemoteActivity = reducer.hasRemoteActivity
        // Inline viewers publish cwd on attachment and terminal-mode changes.
        // Those updates do not mean the remote Agent returned to its shell.
        let isRuntimeMetadata = surfaceTree.first { $0.id == surfaceID }?
            .runtimeInlineSession?.connectionID == signal.id
        let consumedAgentSignal = reducer.consume(signal)
        let remotePromptUpdate = consumedAgentSignal == nil && !isRuntimeMetadata
            ? reducer.consumeRemotePrompt(signal)
            : nil
        let update = consumedAgentSignal ?? remotePromptUpdate
        agentReducers[surfaceID] = reducer
        let clearsAcknowledgedReducer: Bool = switch consumedAgentSignal {
        case .set(let activity): activity.state != .idle
        case .clear: true
        case nil: remotePromptUpdate != nil
        }
        if clearsAcknowledgedReducer {
            updateAcknowledgedAgentStatus(for: surfaceID) { $0.reducer = nil }
        }
        if !hadRemoteActivity,
           reducer.hasRemoteActivity,
           let context = paneSessionContexts[surfaceID],
           case .local = context.state {
            // A plain SSH Agent signal can arrive before the next one-second
            // foreground sample. Force exactly one fresh lookup without
            // turning unchanged-PID polling into repeated `ps` work.
            observedForegroundProcessIDs.removeValue(forKey: surfaceID)
        }
        guard let update else { return }
        applyAgentActivityUpdate(update, for: surfaceID)
        scheduleAgentValidation(for: surfaceID)
    }

    private func clearRemoteAgentState(for surfaceID: UUID) {
        let removedProgramStatus = agentProgramStatuses[surfaceID]?.isRemote == true
        if removedProgramStatus {
            agentProgramStatuses.removeValue(forKey: surfaceID)
        }
        let hasPendingProgramAck = surfaceTree.first(where: { $0.id == surfaceID })?
            .acknowledgedAgentStatus?.program != nil
        var clearedRemoteActivity = false
        if var reducer = agentReducers[surfaceID] {
            clearedRemoteActivity = reducer.hasRemoteActivity
            let update = reducer.clearRemoteActivities()
            agentReducers[surfaceID] = reducer
            if let update {
                applyAgentActivityUpdate(update, for: surfaceID)
            }
        }
        if removedProgramStatus || clearedRemoteActivity || hasPendingProgramAck {
            updateAcknowledgedAgentStatus(for: surfaceID) { ack in
                if removedProgramStatus || hasPendingProgramAck { ack.program = nil }
                if clearedRemoteActivity { ack.reducer = nil }
            }
        }
        if clearedRemoteActivity {
            typedAgentHookContextIDs.removeValue(forKey: surfaceID)
        }
        if removedProgramStatus && !clearedRemoteActivity {
            applyAgentActivityUpdate(agentReducers[surfaceID]?.currentActivity.map(AgentActivityUpdate.set) ?? .clear,
                                     for: surfaceID)
        }
        if agentResumeDescriptors[surfaceID]?.scope == .remote {
            clearAgentResumeDescriptor(for: surfaceID)
        } else {
            cancelRemoteConversationDiscovery(for: surfaceID)
            recreatingAgentSurfaceIDs.remove(surfaceID)
        }
    }

    func adoptSSHRecoveryDescriptor(_ descriptor: SSHResumeDescriptor, for surface: Ghostty.SurfaceView) {
        guard surfaceTree.contains(surface) else { return }
        surface.sshResumeDescriptor = descriptor
        objectWillChange.send()
        enableRestorationForResumableSession()
        invalidateRestorableState()
    }

    func dismissSSHRecovery(for surface: Ghostty.SurfaceView) {
        guard pendingSSHRecovery(for: surface) != nil else { return }
        if var context = paneSessionContexts[surface.id] {
            context.dismissSSHRecovery()
            updatePaneSessionContext(context, for: surface.id)
        }
        surface.sshResumeDescriptor = nil
        objectWillChange.send()
        invalidateRestorableState()
    }

    private func updateSSHResumeDescriptor(
        _ context: PaneSessionContext,
        for surfaceID: UUID
    ) {
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }) else { return }
        // A restored offline pane starts a local shell. Unrelated shell/Agent
        // signals must not erase its pending destination before the user acts.
        if case .local = context.state, context.disconnectedSSH == nil { return }
        var next = context.sshResumeDescriptor(previous: surface.sshResumeDescriptor)
        if next?.isAwaitingReconnect == true,
           let agent = agentResumeDescriptors[surfaceID], agent.scope == .remote,
           agent.conversationID != nil, let replay = next?.sshReplay,
           agent.sshReplay?.hasSameInvocation(as: replay) == true {
            next?.interruptedAgent = agent
        }
        // A fresh remote prompt is authoritative: the previous Agent has not
        // been proven live on this connection. New hooks will establish it.
        if case .sshReady = context.state { next?.interruptedAgent = nil }
        guard surface.sshResumeDescriptor != next else { return }
        surface.sshResumeDescriptor = next
        objectWillChange.send()
        if next != nil { enableRestorationForResumableSession() }
        invalidateRestorableState()
    }

    private func updateAgentResumeDescriptor(
        _ signal: Ghostty.ContextSignal,
        for surfaceID: UUID
    ) {
        if signal.action == .end {
            guard agentResumeContextIDs[surfaceID] == signal.id else { return }
            clearAgentResumeDescriptor(for: surfaceID)
            return
        }
        if signal.id.hasPrefix("omg-ssh-"),
           signal.metadata.contains("type=remote"),
           signal.metadata.contains("cwd=") || signal.metadata.contains("cwdhex="),
           agentResumeDescriptors[surfaceID]?.scope == .remote {
            clearAgentResumeDescriptor(for: surfaceID)
            return
        }
        guard let session = AgentContextSignalReducer.sessionSignal(from: signal) else {
            return
        }
        let existing = agentResumeDescriptors[surfaceID]
        let previous: AgentResumeDescriptor?
        if existing?.agent == session.agent,
           existing?.scope == session.scope {
            previous = existing
        } else {
            previous = nil
        }
        let conversationID = resolveResumeConversationID(
            session: session,
            previous: previous,
            currentContextID: agentResumeContextIDs[surfaceID]
        )
        // Prefer the session's own project directory (reported via `omg_cwd`)
        // over the pane's shell working directory: conversations are
        // directory-scoped for agents such as Pi, and `pi resume` can start
        // a conversation that belongs to a directory other than the shell's
        // current one. Restoring in the shell directory would make the agent
        // create a brand-new conversation instead of resuming this one.
        let paneDirectory = paneSessionContexts[surfaceID].flatMap { context -> String? in
            if session.scope == .remote {
                guard case .sshReady = context.state else { return nil }
            }
            return context.workingDirectory.flatMap { $0.isEmpty ? nil : $0 }
        }
        let workingDirectory = session.workingDirectory.flatMap { $0.isEmpty ? nil : $0 }
            ?? paneDirectory ?? previous?.workingDirectory
        let sshReplay: SSHReplayDescriptor? = if session.scope == .remote,
           let context = paneSessionContexts[surfaceID] {
            switch context.state {
            case .local:
                nil
            case .sshConnecting(let ssh), .sshReady(let ssh, _):
                ssh.replay ?? SSHReplayStore.load(connectionID: ssh.connectionID)
            }
        } else {
            nil
        }
        let descriptor = AgentResumeDescriptor(
            agent: session.agent,
            conversationID: conversationID,
            scope: session.scope,
            workingDirectory: workingDirectory,
            sshReplay: sshReplay ?? previous?.sshReplay,
            restoredTitle: conversationID == previous?.conversationID ? previous?.restoredTitle : nil
        )
        guard descriptor.isValid else { return }
        agentResumeContextIDs[surfaceID] = session.contextID
        if descriptor.conversationID != nil {
            recreatingAgentSurfaceIDs.remove(surfaceID)
            cancelRemoteConversationDiscovery(for: surfaceID)
        }
        guard agentResumeDescriptors[surfaceID] != descriptor else { return }
        agentResumeDescriptors[surfaceID] = descriptor
        surfaceTree.first(where: { $0.id == surfaceID })?
            .agentResumeDescriptor = descriptor
        NotificationCenter.default.post(
            name: .terminalPaneSessionContextsDidChange,
            object: self
        )
        if descriptor.scope == .local,
           descriptor.conversationID == nil,
           let detected = detectedAgentInstances[surfaceID],
           detected.agent == descriptor.agent {
            scheduleConversationDiscovery(
                agent: detected.agent,
                surfaceID: surfaceID,
                processGroupID: detected.processGroupID,
                launchedAt: detected.launchedAt
            )
        } else if descriptor.scope == .remote,
                  descriptor.conversationID == nil {
            scheduleRemoteConversationDiscovery(for: surfaceID, preferredAgent: descriptor.agent)
        }
        enableRestorationForResumableSession()
        invalidateRestorableState()
    }

    private func resolveResumeConversationID(
        session: AgentSessionSignal,
        previous: AgentResumeDescriptor?,
        currentContextID: String?
    ) -> AgentConversationID? {
        if session.isBackgroundSubcontext, let existingID = previous?.conversationID {
            return existingID
        }
        guard let incomingID = session.conversationID else {
            return previous?.conversationID
        }
        guard session.agent == .antigravity, session.scope == .local else {
            return incomingID
        }
        if incomingID == previous?.conversationID {
            return incomingID
        }
        let resolution = AgentHistoryStore.resolveAntigravityRootConversation(
            conversationID: incomingID,
            rootURL: antigravityRootURLForTesting
        )
        if resolution.isChild {
            return resolution.rootID != incomingID ? resolution.rootID : previous?.conversationID
        }
        if !resolution.isKnownTopLevel,
           let existingID = previous?.conversationID,
           currentContextID == session.contextID {
            return existingID
        }
        return resolution.rootID
    }

    func enableRestorationForResumableSession() {
        guard !restorable else { return }
        restorable = true
        guard let window else { return }
        window.isRestorable = true
        window.restorationClass = TerminalWindowRestoration.self
        window.identifier = .init(String(describing: TerminalWindowRestoration.self))
    }

    func clearAgentResumeDescriptor(for surfaceID: UUID) {
        agentResumeContextIDs.removeValue(forKey: surfaceID)
        conversationDiscoveryPending.remove(surfaceID)
        cancelRemoteConversationDiscovery(for: surfaceID)
        recreatingAgentSurfaceIDs.remove(surfaceID)
        guard agentResumeDescriptors.removeValue(forKey: surfaceID) != nil else {
            return
        }
        surfaceTree.first(where: { $0.id == surfaceID })?
            .agentResumeDescriptor = nil
        invalidateRestorableState()
        NotificationCenter.default.post(
            name: .terminalPaneSessionContextsDidChange,
            object: self
        )
    }

    private func acknowledgeRuntimeActivity(for surface: Ghostty.SurfaceView) {
        surface.acknowledgeRuntimeActivity()
        if let inline = surface.runtimeInlineSession, inline.isRunningInThisBoot {
            if let hook = onAcknowledgeInlineActivityForTesting {
                hook(inline.socket, inline.pane)
            } else {
                SessionRuntimeConnections.acknowledgeInlineActivity(
                    socket: inline.socket,
                    pane: inline.pane
                )
            }
        }
        onAcknowledgeRuntimeActivityForTesting?(surface.id)
    }

    private func setAcknowledgedAgentStatus(
        _ next: AcknowledgedAgentStatus?,
        for surfaceID: UUID
    ) {
        let normalized = next?.isEmpty == true ? nil : next
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }),
              surface.acknowledgedAgentStatus != normalized else { return }
        surface.acknowledgedAgentStatus = normalized
        invalidateRestorableState()
        workspaceCoordinator.store.checkpointRequested?()
    }

    private func updateAcknowledgedAgentStatus(
        for surfaceID: UUID,
        mutate: (inout AcknowledgedAgentStatus) -> Void
    ) {
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }) else { return }
        var current = surface.acknowledgedAgentStatus ?? .init()
        mutate(&current)
        setAcknowledgedAgentStatus(current, for: surfaceID)
    }

    func acknowledgeTerminalAgentStateFromUserInput(
        on surface: Ghostty.SurfaceView,
        eventTimestamp: TimeInterval? = nil
    ) {
        guard surfaceTree.contains(where: { $0 === surface }) else { return }
        noteTabInteractionFromUserInput()
        if let eventTimestamp,
           let arrived = agentCompletionArrivedUptime[surface.id] {
            let effective = eventTimestamp == 0
                ? ProcessInfo.processInfo.systemUptime
                : eventTimestamp
            if effective < arrived + 0.15 {
                return
            }
        }
        acknowledgeTerminalAgentState(for: surface)
        TerminalFocusRouter.acknowledgeDockAttention(for: surface, in: self)
    }

    private func liveAgentProcessGroupID(
        for surface: Ghostty.SurfaceView,
        source: String?
    ) -> Int? {
        guard let source, let agent = SupportedAgent(rawValue: source) else { return nil }
        if paneSessionContexts[surface.id]?.isSSHSession == true { return nil }
        if let detected = detectedAgentInstances[surface.id],
           detected.agent == agent,
           Self.processGroupExists(detected.processGroupID) {
            return detected.processGroupID
        }
        guard let fgPGID = surface.surfaceModel?.foregroundPID,
              Self.processGroupExists(fgPGID),
              let commands = Self.processGroupCommandLines(fgPGID),
              LocalAgentProcessDetector.detect(in: commands) == agent else {
            return nil
        }
        return fgPGID
    }

    func acknowledgeTerminalAgentState(
        for surface: Ghostty.SurfaceView?
    ) {
        guard let surface else { return }
        let programCandidate = agentProgramStatuses[surface.id]?.acknowledgmentCandidate
        let acknowledgedProgram = agentProgramStatuses[surface.id]?.acknowledge() == true
        var reducerCandidate: AcknowledgedAgentStatus.ReducerRecord?
        var acknowledgedReducerUpdate: AgentActivityUpdate?
        if var reducer = agentReducers[surface.id] {
            reducerCandidate = reducer.acknowledgmentCandidate
            let livePGID = liveAgentProcessGroupID(
                for: surface,
                source: reducer.currentActivity?.source
            )
            acknowledgedReducerUpdate = reducer.acknowledgeTerminalState(
                liveProcessGroupID: livePGID
            )
            if acknowledgedReducerUpdate != nil {
                agentReducers[surface.id] = reducer
            }
            if acknowledgedReducerUpdate == .clear {
                observedForegroundProcessIDs.removeValue(forKey: surface.id)
            }
        }
        guard acknowledgedProgram || acknowledgedReducerUpdate != nil else { return }
        acknowledgeRuntimeActivity(for: surface)
        updateAcknowledgedAgentStatus(for: surface.id) { ack in
            if acknowledgedProgram, let programCandidate {
                ack.program = programCandidate
            }
            if acknowledgedReducerUpdate != nil, let reducerCandidate {
                ack.reducer = reducerCandidate
            }
        }
        let fallback: TabActivity? = switch acknowledgedReducerUpdate {
        case .set(let activity): activity
        case .clear: nil
        case nil: agentReducers[surface.id]?.currentActivity
        }
        let programActivity = agentProgramStatuses[surface.id]?.activity
        let activity = AgentProgramStatus.preferredActivity(
            program: programActivity,
            fallback: fallback,
            hasStoppedRootHook: programActivity.map {
                agentReducers[surface.id]?.hasStoppedRootWithBackgroundWork(forSource: $0.source) ?? false
            } ?? false,
            allowsBackgroundOverTerminal: programActivity.map {
                agentReducers[surface.id]?.hasExplicitBackgroundWork(forSource: $0.source) ?? false
            } ?? false
        )
        applyAgentActivityUpdate(activity.map(AgentActivityUpdate.set) ?? .clear, for: surface.id)
    }

    /// Routes a Phase 3 `slot.status.set`/`slot.status.clear` virtual context (`omg-lua-<owner>`)
    /// through the per-surface 32-context `agentReducers` -> `agentActivities` pipeline.
    func applyVirtualExtensionStatus(
        contextID: String,
        state: TabActivityState?,
        message: String?,
        for surfaceID: UUID
    ) {
        guard surfaceTree.contains(where: { $0.id == surfaceID }) else { return }
        var reducer = agentReducers[surfaceID] ?? AgentContextSignalReducer()
        let update: AgentActivityUpdate?
        if let state {
            update = reducer.setVirtualExtensionStatus(
                contextID: contextID,
                state: state,
                message: message
            )
        } else {
            update = reducer.clearVirtualExtensionStatus(contextID: contextID)
        }
        agentReducers[surfaceID] = reducer
        if let update {
            applyAgentActivityUpdate(update, for: surfaceID)
        }
    }

    private func applyAgentActivityUpdate(
        _ update: AgentActivityUpdate,
        for surfaceID: UUID,
        restoring: Bool = false
    ) {
        let proposed: TabActivity? = switch update {
        case .set(let activity): activity
        case .clear: nil
        }
        let programActivity = agentProgramStatuses[surfaceID]?.activity
        let resolvedActivity = AgentProgramStatus.preferredActivity(
            program: programActivity,
            fallback: proposed,
            hasStoppedRootHook: programActivity.map {
                agentReducers[surfaceID]?.hasStoppedRootWithBackgroundWork(forSource: $0.source) ?? false
            } ?? false,
            allowsBackgroundOverTerminal: programActivity.map {
                agentReducers[surfaceID]?.hasExplicitBackgroundWork(forSource: $0.source) ?? false
            } ?? false
        )
        let previousActivity = agentActivities[surfaceID]
        let effectiveActivity: TabActivity?
        if let resolved = resolvedActivity,
           resolved.state == .working,
           resolved.phase == .background,
           !restoring,
           agentBackgroundPhaseDebounceInterval > 0,
           !(previousActivity?.state == .working &&
               previousActivity?.phase == .background &&
               previousActivity?.source == resolved.source) {
            pendingBackgroundAgentActivities[surfaceID] = resolved
            if agentBackgroundPhaseWorkItems[surfaceID] == nil {
                let workItem = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.agentBackgroundPhaseWorkItems.removeValue(forKey: surfaceID)
                    guard let pending = self.pendingBackgroundAgentActivities.removeValue(forKey: surfaceID),
                          self.surfaceTree.contains(where: { $0.id == surfaceID }) else {
                        return
                    }
                    self.commitAgentActivityUpdate(
                        .set(pending),
                        for: surfaceID,
                        restoring: false
                    )
                }
                agentBackgroundPhaseWorkItems[surfaceID] = workItem
                DispatchQueue.main.asyncAfter(
                    deadline: .now() + agentBackgroundPhaseDebounceInterval,
                    execute: workItem
                )
            }
            effectiveActivity = TabActivity(
                source: resolved.source,
                state: .working,
                phase: nil,
                attentionKind: resolved.attentionKind,
                label: resolved.label,
                message: resolved.message,
                detail: resolved.detail,
                progress: resolved.progress,
                icon: resolved.icon
            )
        } else {
            agentBackgroundPhaseWorkItems.removeValue(forKey: surfaceID)?.cancel()
            pendingBackgroundAgentActivities.removeValue(forKey: surfaceID)
            effectiveActivity = resolvedActivity
        }
        commitAgentActivityUpdate(
            effectiveActivity.map(AgentActivityUpdate.set) ?? .clear,
            for: surfaceID,
            restoring: restoring
        )
    }

    private func commitAgentActivityUpdate(
        _ update: AgentActivityUpdate,
        for surfaceID: UUID,
        restoring: Bool
    ) {
        let previousActivity = agentActivities[surfaceID]
        let previousState = previousActivity?.state
        var next = agentActivities
        switch update {
        case .set(let activity):
            next[surfaceID] = activity
        case .clear:
            next.removeValue(forKey: surfaceID)
        }
        guard next != agentActivities else { return }
        let nextState = next[surfaceID]?.state
        if nextState == .done || nextState == .error {
            if previousState != nextState {
                agentCompletionArrivedUptime[surfaceID] = ProcessInfo.processInfo.systemUptime
            }
        } else {
            agentCompletionArrivedUptime.removeValue(forKey: surfaceID)
        }
        agentActivities = next
        // Hydration changes presentation only. It must never dispatch queued
        // input or repeat completion notifications and composer actions.
        guard !restoring else { return }
        noteTabAgentActivityTransition(from: previousState, to: nextState)
        if let surface = surfaceTree.first(where: { $0.id == surfaceID }) {
            AgentActivityNotification.deliver(previous: previousActivity, next: next[surfaceID], surface: surface)
        }
        if AgentQuickInputPresentationPolicy.shouldPresentForAgentStart(
            previous: previousActivity,
            next: next[surfaceID],
            enabled: OhMyGhosttySettings.shared.openQuickInputOnAgentStart,
            isAlreadyPresented: quickInputModel.isPresented,
            isTargetFocused: (focusedSurface ?? surfaceTree.first)?.id == surfaceID
        ), let surface = surfaceTree.first(where: { $0.id == surfaceID }) {
            presentQuickInput(for: surface, requestFocus: false)
        }
        if AgentQuickInputPresentationPolicy.shouldPresentForAgentCompletion(
            previous: previousState,
            next: next[surfaceID]?.state,
            enabled: OhMyGhosttySettings.shared.openQuickInputOnAgentComplete,
            isAlreadyPresented: quickInputModel.isPresented,
            isTargetFocused: (focusedSurface ?? surfaceTree.first)?.id == surfaceID
        ), let surface = surfaceTree.first(where: { $0.id == surfaceID }) {
            presentQuickInput(for: surface, requestFocus: false)
        }
        if AgentQuickInputDispatchPolicy.shouldDispatch(
            previous: previousState,
            next: next[surfaceID]?.state
        ) {
            dispatchNextQuickInput(for: surfaceID)
        }
    }

    private func fallbackAgent(for surfaceID: UUID) -> SupportedAgent? {
        if let agent = agentResumeDescriptors[surfaceID]?.agent { return agent }
        if let agent = detectedAgentInstances[surfaceID]?.agent { return agent }
        if let source = agentReducers[surfaceID]?.currentActivity?.source {
            return SupportedAgent(rawValue: source)
        }
        return nil
    }

    private func consumeAgentRuntimeSnapshot(
        _ signal: Ghostty.ContextSignal, for surface: Ghostty.SurfaceView
    ) -> Bool {
        let id = surface.id
        if signal.id == "omg-agent-sync" {
            guard signal.action == .start else { return true }
            if signal.metadata == "mode=live" || signal.metadata == "mode=restore" {
                agentRuntimeSyncRestore[id] = (signal.metadata != "mode=live")
                return true
            }
            if signal.metadata == "begin" || signal.metadata.hasPrefix("begin;") {
                agentRuntimeSnapshots[id] = []
                if signal.metadata.contains("mode=live") {
                    agentRuntimeSyncRestore[id] = false
                } else if signal.metadata.contains("mode=restore") {
                    agentRuntimeSyncRestore[id] = true
                }
            } else if signal.metadata == "end" || signal.metadata.hasPrefix("end;"),
                      let signals = agentRuntimeSnapshots.removeValue(forKey: id),
                      AgentStatusPlugin.isEnabled {
                let recordedRestore = agentRuntimeSyncRestore.removeValue(forKey: id)
                let isRestore: Bool = if signal.metadata.contains("mode=live") {
                    false
                } else if signal.metadata.contains("mode=restore") {
                    true
                } else {
                    recordedRestore ?? true
                }
                var reducer = AgentContextSignalReducer()
                var status = AgentProgramStatus()
                status.isRemote = paneSessionContexts[id]?.isSSHSession == true ||
                    surface.runtimeInlineSession != nil || surface.runtimeDescriptor?.isLocal == false
                status.foregroundProcessGroup = status.isRemote ? nil : surface.surfaceModel?.foregroundPID
                let previousDescriptor = agentResumeDescriptors[id]
                let previousContextID = agentResumeContextIDs[id]
                let wasRecreating = recreatingAgentSurfaceIDs.contains(id)
                clearAgentResumeDescriptor(for: id)
                typedAgentHookContextIDs.removeValue(forKey: id)
                agentTitleWatchers.removeValue(forKey: id)
                agentTier3TitleIdleWorkItems.removeValue(forKey: id)?.cancel()
                let snapshotHookAgents = Set(signals.compactMap { item -> SupportedAgent? in
                    guard item.id.hasPrefix("omg-agent-") else { return nil }
                    return AgentContextSignalReducer.sessionSignal(from: item)?.agent
                })
                let soleHookAgent = snapshotHookAgents.count == 1 ? snapshotHookAgents.first : nil
                for item in signals {
                    if item.id == "omg-program-status" {
                        _ = status.consume(
                            item.metadata,
                            fallbackAgent: soleHookAgent ?? detectedAgentInstances[id]?.agent
                        )
                    } else if item.id == "omg-osc26" {
                        _ = status.consumeTAP(
                            item.metadata,
                            fallbackAgent: soleHookAgent ?? detectedAgentInstances[id]?.agent
                        )
                    } else {
                        _ = reducer.consume(item)
                        registerTypedAgentHookSignal(item, for: id)
                        updateAgentResumeDescriptor(item, for: id)
                    }
                }
                var shouldSyncRuntimeAcknowledgement = false
                if var ack = surface.acknowledgedAgentStatus {
                    if let progAck = ack.program {
                        if progAck.matches(status.acknowledgmentCandidate) {
                            if status.acknowledge() {
                                shouldSyncRuntimeAcknowledgement = true
                            }
                        } else if status.isIdleMatching(progAck) {
                            status.preservedAcknowledgedRecord = progAck
                        } else if !status.records.isEmpty {
                            ack.program = nil
                        }
                    }
                    if let redAck = ack.reducer {
                        if redAck.matches(reducer.acknowledgmentCandidate) {
                            if reducer.acknowledgeTerminalState() != nil {
                                shouldSyncRuntimeAcknowledgement = true
                            }
                        } else if reducer.currentActivity != nil {
                            ack.reducer = nil
                        }
                    }
                    setAcknowledgedAgentStatus(ack, for: id)
                }
                if shouldSyncRuntimeAcknowledgement {
                    acknowledgeRuntimeActivity(for: surface)
                }
                if let programActivity = status.activity,
                   programActivity.phase != .background,
                   programActivity.state == .done ||
                       programActivity.state == .idle ||
                       programActivity.state == .error {
                    _ = Self.purgeBackgroundContexts(
                        in: &reducer,
                        forSource: programActivity.source
                    )
                }
                agentReducers[id] = reducer
                agentProgramStatuses[id] = (status.records.isEmpty || status.activity == nil) ? nil : status
                reconcileRuntimeSnapshotResumeDescriptor(
                    for: surface,
                    status: status,
                    reducer: reducer,
                    previousDescriptor: previousDescriptor,
                    previousContextID: previousContextID,
                    wasRecreating: wasRecreating
                )
                let activity = AgentProgramStatus.preferredActivity(
                    program: status.activity,
                    fallback: reducer.currentActivity,
                    hasStoppedRootHook: status.activity.map {
                        reducer.hasStoppedRootWithBackgroundWork(forSource: $0.source)
                    } ?? false,
                    allowsBackgroundOverTerminal: status.activity.map {
                        reducer.hasExplicitBackgroundWork(forSource: $0.source)
                    } ?? false
                )
                applyAgentActivityUpdate(
                    activity.map(AgentActivityUpdate.set) ?? .clear,
                    for: id,
                    restoring: isRestore
                )
                scheduleAgentValidation(for: id)
            } else if signal.metadata == "end" || signal.metadata.hasPrefix("end;") {
                agentRuntimeSyncRestore.removeValue(forKey: id)
            }
            return true
        }
        guard var pending = agentRuntimeSnapshots[id] else { return false }
        guard signal.id.hasPrefix("omg-agent-") ||
            signal.id == "omg-program-status" ||
            signal.id == "omg-osc26" else {
            let isPrompt = signal.id.hasPrefix("omg-ssh-") &&
                surface.runtimeInlineSession?.connectionID != signal.id &&
                signal.metadata.split(separator: ";").contains {
                    $0.hasPrefix("cwd=") || $0.hasPrefix("cwdhex=")
                }
            if signal.id.hasPrefix("omg-ssh-"), signal.action == .end || isPrompt {
                agentRuntimeSnapshots.removeValue(forKey: id)
                agentRuntimeSyncRestore.removeValue(forKey: id)
            }
            return false
        }
        guard pending.count < 64, signal.metadata.utf8.count <= 4_096 else {
            agentRuntimeSnapshots.removeValue(forKey: id)
            agentRuntimeSyncRestore.removeValue(forKey: id)
            return true
        }
        pending.append(signal)
        agentRuntimeSnapshots[id] = pending
        return true
    }

    private func consumeProgramStatus(
        _ body: String,
        isTAP: Bool = false,
        for surface: Ghostty.SurfaceView
    ) {
        guard AgentStatusPlugin.isEnabled else { return }
        var status = agentProgramStatuses[surface.id] ?? AgentProgramStatus()
        if isTAP {
            status.preservedAcknowledgedRecord = nil
        } else if status.records.isEmpty,
                  let preserved = surface.acknowledgedAgentStatus?.program {
            status.preservedAcknowledgedRecord = preserved
        }
        let previousFG = status.foregroundProcessGroup
        let previousProgramState = status.activity?.state
        let previousAgents = Set(status.records.compactMap { $0.agent?.rawValue })
        let previousRootAgents = Set(status.records.compactMap { record -> String? in
            guard !record.id.contains("/") else { return nil }
            return record.agent?.rawValue
        })
        let accepted = isTAP
            ? status.consumeTAP(body, fallbackAgent: fallbackAgent(for: surface.id))
            : status.consume(body, fallbackAgent: fallbackAgent(for: surface.id))
        guard accepted else { return }
        agentTier3TitleIdleWorkItems.removeValue(forKey: surface.id)?.cancel()
        var acknowledgedReducer: AcknowledgedAgentStatus.ReducerRecord?
        let remainingAgents = Set(status.records.compactMap { $0.agent?.rawValue })
        let remainingRootAgents = Set(status.records.compactMap { record -> String? in
            guard !record.id.contains("/") else { return nil }
            return record.agent?.rawValue
        })
        let clearedAgents = previousAgents.subtracting(remainingAgents)
            .union(previousRootAgents.subtracting(remainingRootAgents))
        if !clearedAgents.isEmpty, var reducer = agentReducers[surface.id] {
            var didClear = false
            for source in clearedAgents where Self.purgeBackgroundContexts(in: &reducer, forSource: source) {
                didClear = true
            }
            if didClear {
                agentReducers[surface.id] = reducer
            }
        }
        let nextProgramActivity = status.activity
        if let nextProgramActivity,
           nextProgramActivity.phase != .background,
           nextProgramActivity.state == .done ||
               nextProgramActivity.state == .idle ||
               nextProgramActivity.state == .error,
           var reducer = agentReducers[surface.id],
           Self.purgeBackgroundContexts(in: &reducer, forSource: nextProgramActivity.source) {
            agentReducers[surface.id] = reducer
        }
        if nextProgramActivity?.state == .working,
           nextProgramActivity?.phase != .background,
           var reducer = agentReducers[surface.id],
           reducer.currentActivity?.state == .done || reducer.currentActivity?.state == .error {
            let livePGID = liveAgentProcessGroupID(
                for: surface,
                source: reducer.currentActivity?.source
            )
            if reducer.acknowledgeTerminalState(liveProcessGroupID: livePGID) != nil {
                agentReducers[surface.id] = reducer
            }
            updateAcknowledgedAgentStatus(for: surface.id) { $0.reducer = nil }
        } else if previousProgramState == .done || previousProgramState == .error,
                  nextProgramActivity?.state == .idle,
                  var reducer = agentReducers[surface.id] {
            let candidate = reducer.acknowledgmentCandidate
            let livePGID = liveAgentProcessGroupID(
                for: surface,
                source: reducer.currentActivity?.source
            )
            if reducer.acknowledgeTerminalState(liveProcessGroupID: livePGID) != nil {
                agentReducers[surface.id] = reducer
                acknowledgedReducer = candidate
                acknowledgeRuntimeActivity(for: surface)
            }
        }
        status.isRemote = paneSessionContexts[surface.id]?.isSSHSession == true ||
            surface.runtimeInlineSession != nil || surface.runtimeDescriptor?.isLocal == false
        let currentFG = status.isRemote ? nil : surface.surfaceModel?.foregroundPID
        if !status.isRemote, let previousFG, previousFG != currentFG,
           status.activity?.state == .idle || status.records.isEmpty {
            if !Self.processGroupExists(previousFG) {
                agentProgramStatuses.removeValue(forKey: surface.id)
                updateAcknowledgedAgentStatus(for: surface.id) { ack in
                    if let acknowledgedReducer { ack.reducer = acknowledgedReducer }
                    ack.program = nil
                }
                let activity = agentReducers[surface.id]?.currentActivity
                applyAgentActivityUpdate(activity.map(AgentActivityUpdate.set) ?? .clear, for: surface.id)
                return
            }
            status.foregroundProcessGroup = previousFG
        } else {
            status.foregroundProcessGroup = currentFG
        }
        agentProgramStatuses[surface.id] = (status.records.isEmpty || status.activity == nil) ? nil : status
        synchronizeProgramStatusResumeDescriptor(status: status, for: surface)
        updateAcknowledgedAgentStatus(for: surface.id) { ack in
            if let acknowledgedReducer { ack.reducer = acknowledgedReducer }
            if let preserved = status.preservedAcknowledgedRecord {
                ack.program = preserved
            } else if !status.hasAcknowledgedTerminalRecord ||
                !(ack.program?.matches(status.acknowledgmentCandidate) ?? false) {
                ack.program = nil
            }
        }
        let activity = AgentProgramStatus.preferredActivity(
            program: status.activity,
            fallback: agentReducers[surface.id]?.currentActivity,
            hasStoppedRootHook: status.activity.map {
                agentReducers[surface.id]?.hasStoppedRootWithBackgroundWork(forSource: $0.source) ?? false
            } ?? false,
            allowsBackgroundOverTerminal: status.activity.map {
                agentReducers[surface.id]?.hasExplicitBackgroundWork(forSource: $0.source) ?? false
            } ?? false
        )
        applyAgentActivityUpdate(activity.map(AgentActivityUpdate.set) ?? .clear, for: surface.id)
    }

    private static func purgeBackgroundContexts(
        in reducer: inout AgentContextSignalReducer,
        forSource source: String
    ) -> Bool {
        let clearsAllBackgroundContexts = SupportedAgent(rawValue: source)?
            .definition.nativeOSC7501TracksBackground == true
        return clearsAllBackgroundContexts
            ? reducer.clearBackgroundContexts(forSource: source)
            : reducer.clearSyntheticBackgroundSentinel(forSource: source)
    }

    private func cancelAgentValidationMonitoring(for surfaceID: UUID) {
        agentValidationWorkItems.removeValue(forKey: surfaceID)?.cancel()
        agentTier3TitleIdleWorkItems.removeValue(forKey: surfaceID)?.cancel()
        agentBackgroundPhaseWorkItems.removeValue(forKey: surfaceID)?.cancel()
        pendingBackgroundAgentActivities.removeValue(forKey: surfaceID)
        if let entry = agentProcessExitSources.removeValue(forKey: surfaceID) {
            entry.source.cancel()
        }
    }

    private func reconcileAgentValidation(
        for surfaceID: UUID,
        confirmedProcessExit: Bool = false
    ) {
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }),
              var reducer = agentReducers[surfaceID] else { return }
        let livenessIsAlive: Bool?
        if confirmedProcessExit {
            livenessIsAlive = false
        } else {
            livenessIsAlive = reducer.validationIdentity.map {
                switch $0 {
                case .process(let processID): Self.processExists(processID)
                case .processGroup(let processGroupID):
                    Self.processGroupExists(processGroupID)
                }
            }
        }
        let update = reducer.reconcileLocalForegroundProcess(
            surface.surfaceModel?.foregroundPID,
            livenessIsAlive: livenessIsAlive,
            confirmedProcessExit: confirmedProcessExit
        )
        agentReducers[surfaceID] = reducer
        if let update {
            applyAgentActivityUpdate(update, for: surfaceID)
            if update == .clear {
                clearAgentResumeDescriptor(for: surfaceID)
            }
        }
        scheduleAgentValidation(for: surfaceID)
    }

    private func scheduleAgentValidation(for surfaceID: UUID) {
        agentValidationWorkItems.removeValue(forKey: surfaceID)?.cancel()
        guard let reducer = agentReducers[surfaceID],
              reducer.requiresForegroundValidation,
              let identity = reducer.validationIdentity else {
            cancelAgentValidationMonitoring(for: surfaceID)
            return
        }

        switch identity {
        case .process(let processID):
            if let existing = agentProcessExitSources[surfaceID] {
                if existing.pid == processID {
                    return
                }
                existing.source.cancel()
                agentProcessExitSources.removeValue(forKey: surfaceID)
            }
            if processID > 0, let pid = pid_t(exactly: processID) {
                if Darwin.kill(pid, 0) == 0 {
                    let source = DispatchSource.makeProcessSource(
                        identifier: pid,
                        eventMask: .exit,
                        queue: .main
                    )
                    source.setEventHandler { [weak self] in
                        guard let self else { return }
                        if let current = self.agentProcessExitSources[surfaceID], current.pid == processID {
                            current.source.cancel()
                            self.agentProcessExitSources.removeValue(forKey: surfaceID)
                        }
                        self.reconcileAgentValidation(for: surfaceID, confirmedProcessExit: true)
                    }
                    agentProcessExitSources[surfaceID] = (processID, source)
                    source.resume()
                    if !Self.processExists(processID) {
                        if let current = agentProcessExitSources.removeValue(forKey: surfaceID) {
                            current.source.cancel()
                        }
                        reconcileAgentValidation(for: surfaceID, confirmedProcessExit: true)
                    }
                    return
                }
                if errno == EPERM {
                    scheduleFallbackAgentValidationTimer(for: surfaceID)
                    return
                }
            }
            reconcileAgentValidation(for: surfaceID, confirmedProcessExit: true)

        case .processGroup:
            if let existing = agentProcessExitSources.removeValue(forKey: surfaceID) {
                existing.source.cancel()
            }
            scheduleFallbackAgentValidationTimer(for: surfaceID)
        }
    }

    private func scheduleFallbackAgentValidationTimer(for surfaceID: UUID) {
        let workItem = DispatchWorkItem { [weak self] in
            self?.reconcileAgentValidation(for: surfaceID)
        }
        agentValidationWorkItems[surfaceID] = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + 1,
            execute: workItem
        )
    }

    private static func processExists(_ processID: Int) -> Bool {
        guard processID > 0,
              let value = Int32(exactly: processID) else { return false }
        if kill(value, 0) == 0 { return true }
        return errno == EPERM
    }

    private static func processGroupExists(_ processGroupID: Int) -> Bool {
        guard processGroupID > 0,
              let value = Int32(exactly: processGroupID) else { return false }
        if kill(-value, 0) == 0 { return true }
        return errno == EPERM
    }

    func updatePaneSessionContext(
        _ context: PaneSessionContext,
        for surfaceID: UUID
    ) {
        let previousContext = paneSessionContexts[surfaceID]
        guard previousContext != context else { return }
        let locationChanged = previousContext.map {
            !context.hasSameLocation(as: $0)
        } ?? true
        if let view = surfaceTree.first(where: { $0.id == surfaceID }) {
            if let localCwd = context.local.workingDirectory, !localCwd.isEmpty {
                view.knownLocalWorkingDirectory = localCwd
            }
            view.isShowingRemoteSession = context.isSSHSession
            TerminalHistoryService.shared.synchronizeSession(context, in: view)
        }
        var next = paneSessionContexts
        next[surfaceID] = context
        paneSessionContexts = next
        if locationChanged {
            quickInputModel.updateHistoryLocation(
                QuickInputHistoryLocation.from(context),
                for: surfaceID
            )
            NotificationCenter.default.post(
                name: .terminalPaneSessionContextsDidChange,
                object: self
            )
        }
        handlePaneSessionContextUpdateForAgentDiscovery(
            previous: previousContext,
            current: context,
            surfaceID: surfaceID
        )
        if (focusedSurface ?? surfaceTree.first)?.id == surfaceID {
            refreshPresentedTerminalTitle()
        }
    }

    // MARK: Base Controller Overrides

    override func tabRenamePlaceholder() -> String? {
        guard let resolved = TerminalTabPresentationResolver.resolve(
            self,
            index: 1,
            selected: false,
            activities: (NSApp.delegate as? AppDelegate)?.tabActivities,
            style: .chrome
        ) else {
            return nil
        }
        return resolved.remoteBreadcrumb?.title ?? resolved.title
    }

    override func presentedTerminalTitle(
        for surface: Ghostty.SurfaceView,
        terminalTitle: String
    ) -> String {
        if surface.hasUserSetTitle {
            let trimmed = terminalTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return restoredTitleFallback(for: surface, terminalTitle: terminalTitle)
            ?? paneSessionContext(for: surface)?.presentationTitle ?? terminalTitle
    }

    struct RemoteSessionSource {
        let replay: SSHReplayDescriptor?
        let remoteWorkingDirectory: String?
        let localWorkingDirectory: String?
        let requiresValidReplayForSplit: Bool
    }

    func remoteSessionSource(for source: Ghostty.SurfaceView) -> RemoteSessionSource? {
        if let inline = source.runtimeInlineSession, let connection = inline.descriptor.connection {
            let context = paneSessionContext(for: source)
            let localDir = SessionRuntimeDescriptor.validWorkingDirectory(connection.localWorkingDirectory)
                ?? context?.local.workingDirectory
                ?? source.knownLocalWorkingDirectory
                ?? (source.runtimeDescriptor?.isLocal == true ? source.runtimeDescriptor?.localWorkingDirectory : nil)
            var remoteDir = inline.workingDirectory ?? inline.descriptor.initialWorkingDirectory
            if let context, case .sshReady(_, let dir) = context.state {
                remoteDir = dir
            }
            var replay = inline.replay
            if replay?.localWorkingDirectory == nil {
                replay?.localWorkingDirectory = localDir
            }
            return .init(
                replay: replay,
                remoteWorkingDirectory: remoteDir,
                localWorkingDirectory: localDir,
                requiresValidReplayForSplit: true
            )
        }
        if let runtime = source.runtimeDescriptor, let connection = runtime.connection {
            let context = paneSessionContext(for: source)
            let localDir = SessionRuntimeDescriptor.validWorkingDirectory(connection.localWorkingDirectory)
                ?? context?.local.workingDirectory
                ?? source.knownLocalWorkingDirectory
            let remoteDir: String? = if let context, case .sshReady(_, let dir) = context.state {
                dir
            } else {
                SessionRuntimeDescriptor.validWorkingDirectory(source.pwd) ?? runtime.initialWorkingDirectory
            }
            let replay = SSHReplayDescriptor(
                version: 1,
                ssh: connection.executablePath,
                forwardEnv: true,
                terminfo: true,
                cache: true,
                args: connection.options + [connection.destination],
                localWorkingDirectory: localDir
            )
            return .init(
                replay: replay,
                remoteWorkingDirectory: remoteDir,
                localWorkingDirectory: localDir,
                requiresValidReplayForSplit: true
            )
        }
        if let context = paneSessionContext(for: source), context.isSSHSession {
            let ssh: PaneSessionContext.SSH
            let contextRemoteDir: String?
            switch context.state {
            case .local:
                return nil
            case .sshConnecting(let active):
                ssh = active
                contextRemoteDir = nil
            case .sshReady(let active, let dir):
                ssh = active
                contextRemoteDir = dir
            }
            let fallbackAgentReplay = agentResumeDescriptor(for: source)?.scope == .remote
                ? agentResumeDescriptor(for: source)?.sshReplay
                : nil
            var replay = ssh.replay
                ?? SSHReplayStore.load(connectionID: ssh.connectionID)
                ?? source.pendingSSHLaunchReplay
                ?? fallbackAgentReplay
                ?? (source.sshResumeDescriptor?.isAwaitingReconnect == false ? source.sshResumeDescriptor?.sshReplay : nil)
            let localDir = context.local.workingDirectory
                ?? source.knownLocalWorkingDirectory
                ?? replay?.localWorkingDirectory
                ?? source.sshResumeDescriptor?.localWorkingDirectory
                ?? (source.runtimeDescriptor?.isLocal == true ? source.runtimeDescriptor?.localWorkingDirectory : nil)
            if replay != nil, replay?.localWorkingDirectory == nil {
                replay?.localWorkingDirectory = localDir
            }
            let remoteDir = contextRemoteDir
                ?? (source.sshResumeDescriptor?.isAwaitingReconnect == false ? source.sshResumeDescriptor?.remoteWorkingDirectory : nil)
            return .init(
                replay: replay,
                remoteWorkingDirectory: remoteDir,
                localWorkingDirectory: localDir,
                requiresValidReplayForSplit: false
            )
        }
        if let resumed = agentResumeDescriptor(for: source), resumed.scope == .remote {
            var replay = resumed.sshReplay ?? source.pendingSSHLaunchReplay
            let localDir = replay?.localWorkingDirectory
                ?? paneSessionContext(for: source)?.local.workingDirectory
                ?? source.knownLocalWorkingDirectory
                ?? source.sshResumeDescriptor?.localWorkingDirectory
                ?? (source.runtimeDescriptor?.isLocal == true ? source.runtimeDescriptor?.localWorkingDirectory : nil)
            if replay != nil, replay?.localWorkingDirectory == nil {
                replay?.localWorkingDirectory = localDir
            }
            return .init(
                replay: replay,
                remoteWorkingDirectory: resumed.workingDirectory,
                localWorkingDirectory: localDir,
                requiresValidReplayForSplit: true
            )
        }
        if let sshResume = source.sshResumeDescriptor, !sshResume.isAwaitingReconnect {
            var replay: SSHReplayDescriptor? = sshResume.sshReplay
            let localDir = sshResume.localWorkingDirectory
                ?? replay?.localWorkingDirectory
                ?? paneSessionContext(for: source)?.local.workingDirectory
                ?? source.knownLocalWorkingDirectory
                ?? (source.runtimeDescriptor?.isLocal == true ? source.runtimeDescriptor?.localWorkingDirectory : nil)
            if replay?.localWorkingDirectory == nil {
                replay?.localWorkingDirectory = localDir
            }
            return .init(
                replay: replay,
                remoteWorkingDirectory: sshResume.remoteWorkingDirectory,
                localWorkingDirectory: localDir,
                requiresValidReplayForSplit: true
            )
        }
        return nil
    }

    private static func stripTransientRuntimeEnvironment(_ config: inout Ghostty.SurfaceConfiguration) {
        for key in [
            SessionRuntimeDescriptor.environmentKey,
            SessionRuntimeDescriptor.localRuntimeEnvironmentKey,
            SessionRuntimeDescriptor.attachExistingEnvironmentKey,
            SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey,
            SessionRuntimeDescriptor.recreateIfGoneEnvironmentKey,
            SessionRuntimeDescriptor.handoffResumeEnvironmentKey,
            Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey,
            "OMG_RUNTIME_SOCKET",
            "OMG_RUNTIME_PANE_ID",
        ] {
            config.environmentVariables.removeValue(forKey: key)
        }
    }

    private func configureLocalRuntimeForNewPane(
        _ config: inout Ghostty.SurfaceConfiguration,
        from source: Ghostty.SurfaceView,
        inheritsWorkingDirectory: Bool,
        runtimeRevision: String?,
        runtimePolicy: SessionRuntimePolicy,
        localRuntimeEnabled: Bool
    ) -> Bool {
        guard localRuntimeEnabled else { return true }
        let fallbackLocalDir = inheritsWorkingDirectory && source.runtimeDescriptor?.isLocal == true
            ? source.runtimeDescriptor?.launchWorkingDirectory
            : nil
        if let runtimeRevision {
            var next = SessionRuntimeDescriptor(
                connection: nil,
                revision: runtimeRevision,
                policy: runtimePolicy,
                localWorkingDirectory: SessionRuntimeDescriptor.validWorkingDirectory(
                    config.workingDirectory ?? fallbackLocalDir
                )
            )
            next.initialWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(config.workingDirectory)
            do { try next.configure(&config) } catch { return false }
        } else if source.runtimeDescriptor?.isLocal == true,
                  !OMGApplicationEnvironment.isRunningTests,
                  let current = try? SessionRuntimeConnections.localDescriptor(
                    workingDirectory: SessionRuntimeDescriptor.validWorkingDirectory(
                        config.workingDirectory ?? fallbackLocalDir
                    ),
                    policy: runtimePolicy
                  ) {
            var next = current
            next.initialWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(config.workingDirectory)
            do { try next.configure(&config) } catch { return false }
        } else {
            _ = SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
                &config,
                policy: runtimePolicy,
                enabled: localRuntimeEnabled
            )
        }
        config.environmentVariables.removeValue(forKey: "OMG_RUNTIME_SOCKET")
        config.environmentVariables.removeValue(forKey: "OMG_RUNTIME_PANE_ID")
        return true
    }

    func tabConfiguration(
        inherited config: Ghostty.SurfaceConfiguration?,
        from source: Ghostty.SurfaceView,
        runtimeRevision: String? = nil,
        runtimePolicy: SessionRuntimePolicy? = nil,
        localRuntimeEnabled: Bool? = nil,
        inheritsWorkingDirectory: Bool? = nil
    ) -> Ghostty.SurfaceConfiguration? {
        let settings = OhMyGhosttySettings.shared
        let effectivePolicy = runtimePolicy ?? settings.runtimePolicy
        let effectiveLocalEnabled = localRuntimeEnabled ?? settings.localRuntimeEnabled
        let shouldInherit = inheritsWorkingDirectory ?? ghostty.config.tabInheritWorkingDirectory

        if let remote = remoteSessionSource(for: source) {
            var result = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&result)
            result.clearSurvivalCommand()
            if shouldInherit {
                result.workingDirectory = remote.localWorkingDirectory
                    ?? FileManager.default.homeDirectoryForCurrentUser.path
            } else {
                result.workingDirectory = nil
                result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            }
            guard configureLocalRuntimeForNewPane(
                &result,
                from: source,
                inheritsWorkingDirectory: shouldInherit,
                runtimeRevision: runtimeRevision,
                runtimePolicy: effectivePolicy,
                localRuntimeEnabled: effectiveLocalEnabled
            ) else { return nil }
            return result
        }

        if let runtime = source.runtimeDescriptor, runtime.isLocal {
            var result = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&result)
            if !shouldInherit {
                result.workingDirectory = nil
                result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            }
            guard effectiveLocalEnabled else {
                return result
            }
            if runtimeRevision == nil {
                guard var next = try? SessionRuntimeConnections.localDescriptor(
                    workingDirectory: shouldInherit ? runtime.launchWorkingDirectory : nil,
                    policy: effectivePolicy
                ) else {
                    return nil
                }
                next.initialWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(result.workingDirectory)
                do { try next.configure(&result) } catch { return nil }
                result.environmentVariables.removeValue(forKey: "OMG_RUNTIME_SOCKET")
                result.environmentVariables.removeValue(forKey: "OMG_RUNTIME_PANE_ID")
                return result
            }
            guard configureLocalRuntimeForNewPane(
                &result,
                from: source,
                inheritsWorkingDirectory: shouldInherit,
                runtimeRevision: runtimeRevision,
                runtimePolicy: effectivePolicy,
                localRuntimeEnabled: effectiveLocalEnabled
            ) else { return nil }
            return result
        }

        if !shouldInherit {
            var result = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&result)
            result.workingDirectory = nil
            result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            guard configureLocalRuntimeForNewPane(
                &result,
                from: source,
                inheritsWorkingDirectory: false,
                runtimeRevision: runtimeRevision,
                runtimePolicy: effectivePolicy,
                localRuntimeEnabled: effectiveLocalEnabled
            ) else { return nil }
            return result
        }

        guard let session = paneSessionContext(for: source) else { return config }
        return Self.tabConfiguration(
            inherited: config,
            session: session,
            fallbackWorkingDirectory: FileManager.default.homeDirectoryForCurrentUser.path
        )
    }

    static func tabConfiguration(
        inherited config: Ghostty.SurfaceConfiguration?,
        session: PaneSessionContext,
        fallbackWorkingDirectory: String
    ) -> Ghostty.SurfaceConfiguration? {
        // A nil inherited directory means tab inheritance is disabled. Leave it
        // nil so Ghostty applies the configured home/custom/default directory.
        guard var result = config, result.workingDirectory != nil else {
            return config
        }
        guard case .local = session.state else {
            // The inherited pwd belongs to the remote host and may not exist
            // locally. Start a normal local tab from the pre-SSH snapshot.
            result.workingDirectory = session.local.workingDirectory
                ?? fallbackWorkingDirectory
            return result
        }
        return config
    }

    @discardableResult
    override func newSplit(
        at oldView: Ghostty.SurfaceView,
        direction: SplitTree<Ghostty.SurfaceView>.NewDirection,
        baseConfig config: Ghostty.SurfaceConfiguration? = nil
    ) -> Ghostty.SurfaceView? {
        do {
            let launch = try newSplitLaunch(inherited: config, from: oldView)
            let surface = super.newSplit(at: oldView, direction: direction, baseConfig: launch.configuration)
            if let surface {
                adoptInheritedLaunch(launch, for: surface)
            }
            return surface
        } catch {
            // Do not silently open a local pane when remote split setup fails.
            let alert = NSAlert(error: error)
            if let window { alert.beginSheetModal(for: window) }
            return nil
        }
    }

    func splitConfiguration(
        inherited config: Ghostty.SurfaceConfiguration?,
        from source: Ghostty.SurfaceView,
        runtimeRevision: String? = nil,
        runtimePolicy: SessionRuntimePolicy? = nil,
        localRuntimeEnabled: Bool? = nil,
        inheritsWorkingDirectory: Bool? = nil,
        injectTabSessionID: Bool = true
    ) throws -> Ghostty.SurfaceConfiguration? {
        let settings = OhMyGhosttySettings.shared
        let effectiveRuntimePolicy = runtimePolicy ?? settings.runtimePolicy
        let effectiveLocalRuntimeEnabled = localRuntimeEnabled ?? settings.localRuntimeEnabled
        let shouldInherit = inheritsWorkingDirectory ?? ghostty.config.splitInheritWorkingDirectory

        // All remote pane forms (Inline SSH, direct remote runtime, passthrough
        // +ssh, bare foreground ssh, or pending remote Agent/SSH resume) launch
        // an outer local pane in the inherited local directory running survival
        // +ssh, so exiting SSH returns cleanly to the local shell.
        if let remote = remoteSessionSource(for: source) {
            var activeReplay = remote.replay
            let localDir: String? = shouldInherit
                ? (remote.localWorkingDirectory ?? FileManager.default.homeDirectoryForCurrentUser.path)
                : nil
            let remoteDir: String? = shouldInherit ? remote.remoteWorkingDirectory : nil
            if activeReplay != nil, activeReplay?.localWorkingDirectory == nil {
                activeReplay?.localWorkingDirectory = remote.localWorkingDirectory
            }
            var result = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&result)
            result.workingDirectory = localDir
            if !shouldInherit {
                result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            }
            result.initialInput = nil
            result.waitAfterCommand = false
            if let replay = activeReplay,
               replay.transferTarget != nil,
               let executable = OMGControlCLIExecutable.path(),
               let command = replay.command(
                executablePath: executable,
                remoteWorkingDirectory: remoteDir,
                includeLocalWorkingDirectory: !shouldInherit
               ) {
                result.setSurvivalCommand(command)
            } else if remote.requiresValidReplayForSplit {
                throw WorkspaceFilesystemError.operationFailed(
                    "The restored SSH connection is unavailable. Reconnect this pane before splitting it."
                )
            } else {
                result.clearSurvivalCommand()
            }
            _ = configureLocalRuntimeForNewPane(
                &result,
                from: source,
                inheritsWorkingDirectory: shouldInherit,
                runtimeRevision: runtimeRevision,
                runtimePolicy: effectiveRuntimePolicy,
                localRuntimeEnabled: effectiveLocalRuntimeEnabled
            )
            return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: result) : result
        }

        if let runtime = source.runtimeDescriptor, runtime.isLocal {
            var result = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&result)
            if !shouldInherit {
                result.workingDirectory = nil
                result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            }
            if !effectiveLocalRuntimeEnabled {
                return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: result) : result
            }
            let next: SessionRuntimeDescriptor
            if let runtimeRevision {
                var built = SessionRuntimeDescriptor(
                    connection: nil,
                    revision: runtimeRevision,
                    policy: effectiveRuntimePolicy,
                    localWorkingDirectory: shouldInherit ? runtime.launchWorkingDirectory : nil
                )
                built.initialWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(result.workingDirectory)
                next = built
            } else {
                var built = try SessionRuntimeConnections.localDescriptor(
                    workingDirectory: shouldInherit ? runtime.launchWorkingDirectory : nil,
                    policy: effectiveRuntimePolicy
                )
                built.initialWorkingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(result.workingDirectory)
                next = built
            }
            try next.configure(&result)
            result.environmentVariables[SessionRuntimeDescriptor.attachExistingEnvironmentKey] = ""
            result.environmentVariables.removeValue(
                forKey: SessionRuntimeDescriptor.resurrectWorkingDirectoryEnvironmentKey
            )
            result.environmentVariables.removeValue(forKey: "OMG_RUNTIME_SOCKET")
            result.environmentVariables.removeValue(forKey: "OMG_RUNTIME_PANE_ID")
            return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: result) : result
        }

        if !shouldInherit {
            var split = config ?? .init()
            Self.stripTransientRuntimeEnvironment(&split)
            split.workingDirectory = nil
            split.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            _ = configureLocalRuntimeForNewPane(
                &split,
                from: source,
                inheritsWorkingDirectory: false,
                runtimeRevision: runtimeRevision,
                runtimePolicy: effectiveRuntimePolicy,
                localRuntimeEnabled: effectiveLocalRuntimeEnabled
            )
            return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: split) : split
        }

        guard let session = paneSessionContext(for: source) else {
            return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: config) : config
        }
        var split = Self.splitConfiguration(
            inherited: config,
            session: session,
            replay: nil,
            executablePath: OMGControlCLIExecutable.path(),
            inheritsWorkingDirectory: shouldInherit
        )
        if split == nil,
           case .local = session.state,
           effectiveLocalRuntimeEnabled,
           SessionRuntimeConnections.supportsAutomaticLocalRuntime {
            split = .init()
        }
        if var localConfiguration = split,
           SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
               &localConfiguration,
               policy: effectiveRuntimePolicy,
               enabled: effectiveLocalRuntimeEnabled
           ) {
            split = localConfiguration
        }
        return injectTabSessionID ? Self.injectingSessionID(tabSessionID, into: split) : split
    }

    static func splitConfiguration(
        inherited config: Ghostty.SurfaceConfiguration?,
        session: PaneSessionContext,
        replay: SSHReplayDescriptor?,
        executablePath: String?,
        fallbackWorkingDirectory: String = FileManager.default.homeDirectoryForCurrentUser.path,
        inheritsWorkingDirectory: Bool = true
    ) -> Ghostty.SurfaceConfiguration? {
        let remoteWorkingDirectory: String?
        var activeReplay: SSHReplayDescriptor?
        switch session.state {
        case .local:
            return config
        case .sshConnecting(let ssh):
            remoteWorkingDirectory = nil
            activeReplay = replay ?? ssh.replay
        case .sshReady(let ssh, let workingDirectory):
            remoteWorkingDirectory = inheritsWorkingDirectory ? workingDirectory : nil
            activeReplay = replay ?? ssh.replay
        }

        var result = config ?? Ghostty.SurfaceConfiguration()
        Self.stripTransientRuntimeEnvironment(&result)
        if inheritsWorkingDirectory {
            result.workingDirectory = session.local.workingDirectory
                ?? activeReplay?.localWorkingDirectory
                ?? fallbackWorkingDirectory
        } else {
            result.workingDirectory = nil
            result.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
            if activeReplay != nil, activeReplay?.localWorkingDirectory == nil {
                activeReplay?.localWorkingDirectory = session.local.workingDirectory
            }
        }
        result.clearSurvivalCommand()
        guard let executablePath,
              let command = activeReplay?.command(
                executablePath: executablePath,
                remoteWorkingDirectory: remoteWorkingDirectory,
                includeLocalWorkingDirectory: !inheritsWorkingDirectory
              ) else {
            return result
        }
        let survival = replaySurvivalCommand(
            command,
            survivalShell: Self.survivalShell
        )
        result.command = survival
        result.environmentVariables[Ghostty.SurfaceConfiguration.survivalPreludeEnvironmentKey] = command
        return result
    }

    static func replaySurvivalCommand(
        _ command: String,
        survivalShell: String
    ) -> String {
        // macOS wraps SurfaceConfiguration.command as `exec -l <command>`.
        // Put the sequence inside its own shell so that replacing the outer
        // bash process does not discard the post-SSH survival command, and
        // ignore INT/QUIT in the outer wrapper so Ctrl+C during SSH still
        // drops into the replacement login shell.
        let script = "trap '' INT QUIT; (trap - INT QUIT; \(command)); trap - INT QUIT; exec -l \(Ghostty.Shell.quote(survivalShell))"
        return "/bin/sh -c \(Ghostty.Shell.quote(script))"
    }

    /// Convenience overload that uses the user's login shell as the survival shell.
    static func replaySurvivalCommand(_ command: String) -> String {
        replaySurvivalCommand(command, survivalShell: survivalShell)
    }

    /// The user's login shell, used to keep an SSH split pane alive after the
    /// remote connection ends.
    private static var survivalShell: String {
        if let pw = getpwuid(getuid()), let shell = pw.pointee.pw_shell {
            let path = String(cString: shell)
            if !path.isEmpty { return path }
        }
        return "/bin/zsh"
    }

    override func surfaceTreeDidChange(from: SplitTree<Ghostty.SurfaceView>, to: SplitTree<Ghostty.SurfaceView>) {
        super.surfaceTreeDidChange(from: from, to: to)

        // Whenever our surface tree changes in any way (new split, close split, etc.)
        // we want to invalidate our state.
        invalidateRestorableState()
        synchronizePaneSessionContexts()
        workspaceCoordinator.sessions.capture()

        // Update our zoom state
        if let window = window as? TerminalWindow {
            window.surfaceIsZoomed = to.isZoomed
        }

        // If our surface tree is now nil then we close our window.
        if to.isEmpty {
            self.window?.close()
        }
    }

    override func replaceSurfaceTree(
        _ newTree: SplitTree<Ghostty.SurfaceView>,
        moveFocusTo newView: Ghostty.SurfaceView? = nil,
        moveFocusFrom oldView: Ghostty.SurfaceView? = nil,
        undoAction: String? = nil
    ) {
        // We have a special case if our tree is empty to close our tab immediately.
        // This makes it so that undo is handled properly.
        if newTree.isEmpty {
            closeTabImmediately()
            return
        }

        super.replaceSurfaceTree(
            newTree,
            moveFocusTo: newView,
            moveFocusFrom: oldView,
            undoAction: undoAction)
    }

    // MARK: Vertical Tabs

    func selectVerticalTab(_ controller: TerminalController) {
        if workspaceCoordinator.hasNonNativeFullscreen(in: controller.windowSessionID) {
            _ = workspaceCoordinator.selectNonNativeTab(controller)
            return
        }
        guard let targetWindow = controller.window,
              NSApp.windows.contains(where: { $0 === targetWindow }),
              controller.workspaceID == workspaceID,
              workspaceTabWindows.contains(targetWindow) else { return }
        // Native selection can expose the destination before refreshTabs moves
        // the shared sidebar into it. Commit both within one screen update.
        NSDisableScreenUpdates()
        defer { NSEnableScreenUpdates() }
        // The row's controller identifies the target. UI projections and the
        // source's group can lag behind native reorder/restore notifications.
        let tabGroup = targetWindow.tabGroup
        if tabLayout == .vertical {
            let sourceID = (tabGroup?.selectedWindow?.windowController as? TerminalController)
                .map(ObjectIdentifier.init)
            tabLayoutState.anticipateTabSelection(ObjectIdentifier(controller), from: sourceID)
        }
        controller.syncTabPresentationAppearance()
        if let outgoingWindow = tabGroup?.selectedWindow {
            controller.prepareTabPresentation(from: outgoingWindow)
        } else {
            controller.prepareLeadingSidebarForPresentation(in: tabGroup)
        }
        tabGroup?.selectedWindow = targetWindow
        if targetWindow.styleMask.contains(.fullScreen) {
            targetWindow.contentView?.superview?.layoutSubtreeIfNeeded()
            controller.prepareLeadingSidebarForPresentation(in: tabGroup)
        }
        controller.markTabActivated()
        // Key status alone does not guarantee native tab/front ordering.
        targetWindow.makeKeyAndOrderFront(nil)
        Self.refreshTabs(in: tabGroup)
        if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
    }

    func markTabActivated() {
        tabLastActivatedAt = Date()
    }

    private func scheduleRecentlyUsedTabReconciliation() {
        guard tabLayoutState.orderingMode == .recentlyUsed,
              !workspacePresentationIsParked,
              window?.tabGroup != nil,
              tabLayout != .vertical || OhMyGhosttySettings.shared.tabSidebarViewMode == .tabs else { return }
        pendingTabOrganizationWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            defer { pendingTabOrganizationWorkItem = nil }
            guard tabLayoutState.orderingMode == .recentlyUsed,
                  !workspacePresentationIsParked,
                  tabLayout != .vertical || OhMyGhosttySettings.shared.tabSidebarViewMode == .tabs else { return }
            reconcileTabOrganization()
        }
        pendingTabOrganizationWorkItem = workItem
        DispatchQueue.main.async(execute: workItem)
    }

    @discardableResult
    func reorderTab(_ controller: TerminalController, toInsertionIndex insertionIndex: Int) -> Bool {
        guard let tabGroup = window?.tabGroup,
              let movedWindow = controller.window,
              controller.workspaceID == workspaceID else { return false }
        let windows = workspaceTabWindows
        guard let sourceIndex = windows.firstIndex(of: movedWindow) else { return false }

        var reordered = windows
        reordered.remove(at: sourceIndex)
        let destination = VerticalTabDropPolicy.destinationIndex(
            sourceIndex: sourceIndex,
            insertionIndex: insertionIndex,
            tabCount: windows.count
        )
        reordered.insert(movedWindow, at: destination)
        guard reordered != windows else { return false }
        let remainingActive = windows.filter { $0 !== movedWindow }
        let physicalWindowsAfterRemoval = tabGroup.windows.filter { $0 !== movedWindow }
        let physicalDestination: Int
        if remainingActive.indices.contains(destination) {
            guard let targetWindowIndex = physicalWindowsAfterRemoval.firstIndex(of: remainingActive[destination]) else {
                return false
            }
            physicalDestination = targetWindowIndex
        } else if let lastActive = remainingActive.last,
                  let lastActiveIndex = physicalWindowsAfterRemoval.firstIndex(of: lastActive) {
            physicalDestination = lastActiveIndex + 1
        } else {
            physicalDestination = physicalWindowsAfterRemoval.count
        }

        tabLayoutState.setOrderingMode(.manual)
        let selectedWindow = tabGroup.selectedWindow.flatMap {
            windows.contains($0) ? $0 : window
        }
        // AppKit may select a parked neighbor between removal and insertion.
        // Publish only the completed order and restored selection.
        let presentation = TerminalWorkspacePresentationTransaction([])
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            // insertWindow already removes the window from its old position.
            // An explicit removal first can leave AppKit's hidden native tab
            // bar out of sync with its window stack during a real drag.
            tabGroup.insertWindow(movedWindow, at: physicalDestination)
        }
        if let selectedWindow, tabGroup.windows.contains(selectedWindow) {
            tabGroup.selectedWindow = selectedWindow
        }
        movedWindow.invalidateRestorableState()
        presentation.publish { Self.refreshTabs(in: tabGroup) }
        return workspaceTabWindows == reordered
    }

    func setTabGroupingMode(_ mode: GhosttyTabGroupingMode) {
        guard mode != tabLayoutState.groupingMode else { return }
        reconcileTabOrganization(grouping: mode, ordering: tabLayoutState.orderingMode)
        tabLayoutState.setGroupingMode(mode)
    }

    func setTabOrderingMode(_ mode: GhosttyTabOrderingMode) {
        guard mode != tabLayoutState.orderingMode else { return }
        reconcileTabOrganization(grouping: tabLayoutState.groupingMode, ordering: mode)
        tabLayoutState.setOrderingMode(mode)
    }

    func beginManualTabDrag() {
        if tabLayoutState.orderingMode != .manual {
            tabLayoutState.setOrderingMode(.manual)
        }
    }

    func reconcileTabOrganization(
        grouping: GhosttyTabGroupingMode? = nil,
        ordering: GhosttyTabOrderingMode? = nil
    ) {
        guard let tabGroup = window?.tabGroup else { return }
        let activeWindows = workspaceTabWindows
        let controllers = activeWindows.compactMap {
            $0.windowController as? TerminalController
        }
        let groups = GhosttyTabOrganizationModel().groups(
            tabs: controllers,
            grouping: grouping ?? tabLayoutState.groupingMode,
            ordering: ordering ?? tabLayoutState.orderingMode
        )
        let windows = groups.flatMap(\.tabs).compactMap(\.controller.window)
        guard windows.count == activeWindows.count else { return }
        applyCanonicalTabOrder(windows, in: tabGroup)
    }

    private func applyCanonicalTabOrder(_ windows: [NSWindow], in tabGroup: NSWindowTabGroup) {
        let activeWindows = workspaceTabWindows
        guard windows != activeWindows else { return }
        let selectedWindow = tabGroup.selectedWindow.flatMap {
            activeWindows.contains($0) ? $0 : window
        }

        let presentation = TerminalWorkspacePresentationTransaction([])
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            for (logicalIndex, candidate) in windows.enumerated() {
                let currentActiveWindows = workspaceTabWindows
                guard currentActiveWindows.indices.contains(logicalIndex) else { break }
                let currentWindow = currentActiveWindows[logicalIndex]
                guard currentWindow !== candidate,
                      tabGroup.windows.contains(candidate),
                      tabGroup.windows.contains(currentWindow) else { continue }
                tabGroup.removeWindow(candidate)
                guard let physicalIndex = tabGroup.windows.firstIndex(of: currentWindow) else { continue }
                tabGroup.insertWindow(candidate, at: physicalIndex)
            }
        }

        if let selectedWindow, tabGroup.windows.contains(selectedWindow) {
            tabGroup.selectedWindow = selectedWindow
        }
        for candidate in workspaceTabWindows {
            candidate.invalidateRestorableState()
        }
        presentation.publish { Self.refreshTabs(in: tabGroup) }
    }

    func newVerticalTab() {
        _ = Self.newTab(ghostty, from: window)
    }

    /// Detach a dragged pane into its own tab at a stable sidebar destination.
    ///
    /// The remove, attach, reorder, and undo registration are one transaction;
    /// the lower-level split and new-tab operations must not register competing
    /// undo actions of their own.
    @discardableResult
    func moveSurfaceToNewTab(
        _ surface: Ghostty.SurfaceView,
        relativeTo destinationController: TerminalController,
        placement: VerticalTabDropPolicy.Placement,
        registerUndo: Bool = true
    ) -> Bool {
        guard let destinationWindow = destinationController.window,
              let sourceController = BaseTerminalController.controller(owning: surface)
                as? TerminalController,
              let sourceWindow = sourceController.window else { return false }

        var descriptor = VerticalTabMoveTransactionDescriptor(
            sourceTabSessionID: sourceController.tabSessionID,
            sourceSurfaceID: surface.id,
            destinationTabSessionID: destinationController.tabSessionID,
            placement: placement,
            movedTabSessionID: nil
        )

        if !sourceController.surfaceTree.isSplit {
            let alreadyGrouped: Bool = if let sourceGroup = sourceWindow.tabGroup,
                let destinationGroup = destinationWindow.tabGroup {
                sourceGroup === destinationGroup
            } else {
                false
            }
            guard sourceWindow !== destinationWindow, !alreadyGrouped else { return false }

            let sourceSnapshot = VerticalTabWindowGroupSnapshot(
                controller: sourceController
            )
            let destinationSnapshot = VerticalTabWindowGroupSnapshot(
                controller: destinationController
            )
            guard destinationWindow.addTabbedWindowSafely(
                sourceWindow,
                ordered: .above
            ) else {
                _ = Self.restoreSinglePaneMove(
                    descriptor: descriptor,
                    sourceSnapshot: sourceSnapshot,
                    destinationSnapshot: destinationSnapshot
                )
                return false
            }

            guard let destinationGroup = destinationWindow.tabGroup,
                  sourceWindow.tabGroup === destinationGroup,
                  destinationGroup.windows.contains(sourceWindow),
                  let insertionIndex = verticalTabInsertionIndex(
                      relativeTo: destinationController,
                      placement: placement,
                      in: destinationGroup
                  ),
                  let plan = VerticalTabMoveTransactionPlan(
                      sourceIndexAfterAttach: destinationController.workspaceTabWindows.firstIndex(of: sourceWindow),
                      insertionIndex: insertionIndex,
                      tabCount: destinationController.workspaceTabWindows.count
                  ) else {
                _ = Self.restoreSinglePaneMove(
                    descriptor: descriptor,
                    sourceSnapshot: sourceSnapshot,
                    destinationSnapshot: destinationSnapshot
                )
                return false
            }

            _ = destinationController.reorderTab(
                sourceController,
                toInsertionIndex: plan.insertionIndex
            )
            guard plan.validates(
                actualIndex: destinationController.workspaceTabWindows.firstIndex(of: sourceWindow),
                tabCount: destinationController.workspaceTabWindows.count
            ) else {
                _ = Self.restoreSinglePaneMove(
                    descriptor: descriptor,
                    sourceSnapshot: sourceSnapshot,
                    destinationSnapshot: destinationSnapshot
                )
                return false
            }

            Self.refreshTabs(in: destinationGroup)
            destinationController.selectVerticalTab(sourceController)
            guard destinationGroup.selectedWindow === sourceWindow else {
                _ = Self.restoreSinglePaneMove(
                    descriptor: descriptor,
                    sourceSnapshot: sourceSnapshot,
                    destinationSnapshot: destinationSnapshot
                )
                return false
            }

            if registerUndo {
                registerSinglePaneMoveUndo(
                    descriptor: descriptor,
                    sourceSnapshot: sourceSnapshot,
                    destinationSnapshot: destinationSnapshot
                )
            }
            return true
        }

        guard let sourceNode = sourceController.surfaceTree.root?.node(view: surface),
              let sessionSnapshot = sourceController.capturePaneSessionState(
                  for: surface.id
              ) else { return false }
        if let fullscreenStyle = destinationController.fullscreenStyle,
           fullscreenStyle.isFullscreen && !fullscreenStyle.supportsTabs {
            return false
        }

        let oldTree = sourceController.surfaceTree
        let oldFocusedSurfaceID = sourceController.focusedSurface?.id
        let destinationSnapshot = VerticalTabWindowGroupSnapshot(
            controller: destinationController
        )
        sourceController.removeSurfaceNode(
            sourceNode,
            undoAction: nil,
            registerUndo: false
        )

        let newTree = SplitTree<Ghostty.SurfaceView>(view: surface)
        guard let newController = Self.newTab(
            ghostty,
            from: destinationWindow,
            withSurfaceTree: newTree,
            registerUndo: false
        ) else {
            Self.restoreSurfaceTree(
                oldTree,
                focusedSurfaceID: oldFocusedSurfaceID,
                to: sourceController
            )
            sourceController.restorePaneSessionState(sessionSnapshot, for: surface.id)
            return false
        }
        newController.restorePaneSessionState(sessionSnapshot, for: surface.id)
        descriptor.movedTabSessionID = newController.tabSessionID

        guard let destinationGroup = destinationWindow.tabGroup,
              let newWindow = newController.window,
              newWindow.tabGroup === destinationGroup,
              destinationGroup.windows.contains(newWindow),
              let insertionIndex = verticalTabInsertionIndex(
                  relativeTo: destinationController,
                  placement: placement,
                  in: destinationGroup
              ),
              let plan = VerticalTabMoveTransactionPlan(
                  sourceIndexAfterAttach: destinationController.workspaceTabWindows.firstIndex(of: newWindow),
                  insertionIndex: insertionIndex,
                  tabCount: destinationController.workspaceTabWindows.count
              ) else {
            Self.discardMovedPaneTab(newController)
            Self.restoreSurfaceTree(
                oldTree,
                focusedSurfaceID: oldFocusedSurfaceID,
                to: sourceController
            )
            sourceController.restorePaneSessionState(sessionSnapshot, for: surface.id)
            _ = Self.restoreWindowSnapshot(
                destinationSnapshot,
                controllerID: destinationController.tabSessionID
            )
            return false
        }

        _ = destinationController.reorderTab(
            newController,
            toInsertionIndex: plan.insertionIndex
        )
        Self.refreshTabs(in: destinationGroup)
        destinationController.selectVerticalTab(newController)
        guard plan.validates(
            actualIndex: destinationController.workspaceTabWindows.firstIndex(of: newWindow),
            tabCount: destinationController.workspaceTabWindows.count
        ), destinationGroup.selectedWindow === newWindow else {
            Self.discardMovedPaneTab(newController)
            Self.restoreSurfaceTree(
                oldTree,
                focusedSurfaceID: oldFocusedSurfaceID,
                to: sourceController
            )
            sourceController.restorePaneSessionState(sessionSnapshot, for: surface.id)
            _ = Self.restoreWindowSnapshot(
                destinationSnapshot,
                controllerID: destinationController.tabSessionID
            )
            return false
        }

        if registerUndo {
            registerSplitPaneMoveUndo(
                descriptor: descriptor,
                oldTree: oldTree,
                oldFocusedSurfaceID: oldFocusedSurfaceID,
                initialSessionSnapshot: sessionSnapshot,
                destinationSnapshot: destinationSnapshot
            )
        }
        return true
    }

    private func verticalTabInsertionIndex(
        relativeTo destinationController: TerminalController,
        placement: VerticalTabDropPolicy.Placement,
        in tabGroup: NSWindowTabGroup
    ) -> Int? {
        let activeWindows = workspaceTabWindows
        if placement == .end { return activeWindows.count }
        guard let destinationWindow = destinationController.window,
              tabGroup.windows.contains(destinationWindow),
              let destinationIndex = activeWindows.firstIndex(of: destinationWindow) else {
            return nil
        }
        return VerticalTabDropPolicy.insertionIndex(
            destinationIndex: destinationIndex,
            placement: placement
        )
    }

    private static func resolvedControllers(
        sessionIDs: [UUID]
    ) -> [TerminalController]? {
        VerticalTabStableResolver.resolve(
            sessionIDs: sessionIDs,
            in: TerminalController.all,
            sessionID: \.tabSessionID
        )
    }

    private static func restoreWindowSnapshot(
        _ snapshot: VerticalTabWindowGroupSnapshot,
        controllerID: UUID
    ) -> Bool {
        let controllers = TerminalController.all
        guard let controller = controllers.first(where: {
            $0.tabSessionID == controllerID
        }),
              let restoration = snapshot.resolveRestoration(
                  of: controller,
                  in: controllers
              ),
              snapshot.restore(restoration) else { return false }
        refreshTabs(in: restoration.group)
        controller.setupTabObservation()
        return true
    }

    private static func restoreSinglePaneMove(
        descriptor: VerticalTabMoveTransactionDescriptor,
        sourceSnapshot: VerticalTabWindowGroupSnapshot,
        destinationSnapshot: VerticalTabWindowGroupSnapshot
    ) -> Bool {
        let controllers = TerminalController.all
        guard let resolved = VerticalTabStableResolver.resolve(
            sessionIDs: descriptor.redoSessionIDs,
            in: controllers,
            sessionID: \.tabSessionID
        ), resolved.count == 2 else { return false }
        let source = resolved[0]
        let destination = resolved[1]
        guard source.surfaceTree.contains(where: {
            $0.id == descriptor.sourceSurfaceID
        }),
              let sourceRestoration = sourceSnapshot.resolveRestoration(
                  of: source,
                  in: controllers
              ),
              let destinationRestoration = destinationSnapshot.resolveRestoration(
                  of: destination,
                  in: controllers
              ) else { return false }

        guard sourceSnapshot.restore(sourceRestoration),
              destinationSnapshot.restore(destinationRestoration) else { return false }
        refreshTabs(in: sourceRestoration.group)
        refreshTabs(in: destinationRestoration.group)
        source.setupTabObservation()
        destination.setupTabObservation()
        return true
    }

    private func registerSinglePaneMoveUndo(
        descriptor: VerticalTabMoveTransactionDescriptor,
        sourceSnapshot: VerticalTabWindowGroupSnapshot,
        destinationSnapshot: VerticalTabWindowGroupSnapshot
    ) {
        guard let appDelegate = NSApp.delegate as? AppDelegate else { return }
        let undoManager = appDelegate.undoManager
        let expiration = undoExpiration
        undoManager.setActionName("Move Split")
        undoManager.registerUndo(
            withTarget: ghostty,
            expiresAfter: expiration
        ) { ghostty in
            guard Self.restoreSinglePaneMove(
                descriptor: descriptor,
                sourceSnapshot: sourceSnapshot,
                destinationSnapshot: destinationSnapshot
            ) else { return }
            Self.registerPaneMoveRedo(
                descriptor: descriptor,
                ghostty: ghostty,
                undoManager: undoManager,
                expiration: expiration
            )
        }
    }

    private func registerSplitPaneMoveUndo(
        descriptor: VerticalTabMoveTransactionDescriptor,
        oldTree: SplitTree<Ghostty.SurfaceView>,
        oldFocusedSurfaceID: UUID?,
        initialSessionSnapshot: PaneSessionStateSnapshot,
        destinationSnapshot: VerticalTabWindowGroupSnapshot
    ) {
        guard let appDelegate = NSApp.delegate as? AppDelegate,
              let undoIDs = descriptor.undoSessionIDs else { return }
        let undoManager = appDelegate.undoManager
        undoManager.setActionName("Move Split")
        let expiration = undoExpiration
        undoManager.registerUndo(
            withTarget: ghostty,
            expiresAfter: expiration
        ) { ghostty in
            let controllers = TerminalController.all
            guard let resolved = VerticalTabStableResolver.resolve(
                sessionIDs: undoIDs,
                in: controllers,
                sessionID: \.tabSessionID
            ), resolved.count == 3 else { return }
            let source = resolved[0]
            let destination = resolved[1]
            let moved = resolved[2]
            guard let movedSurface = moved.surfaceTree.first(where: {
                $0.id == descriptor.sourceSurfaceID
            }),
                  !source.surfaceTree.contains(where: {
                      $0.id == descriptor.sourceSurfaceID
                  }),
                  let restoredTree = Self.replacingSurface(
                      descriptor.sourceSurfaceID,
                      with: movedSurface,
                      in: oldTree
                  ),
                  let destinationRestoration = destinationSnapshot.resolveRestoration(
                      of: destination,
                      in: controllers
                  ) else { return }

            let transferredState = moved.capturePaneSessionState(
                for: descriptor.sourceSurfaceID
            ) ?? initialSessionSnapshot
            Self.discardMovedPaneTab(moved)
            Self.restoreSurfaceTree(
                restoredTree,
                focusedSurfaceID: oldFocusedSurfaceID,
                to: source
            )
            source.restorePaneSessionState(
                transferredState,
                for: descriptor.sourceSurfaceID
            )
            guard destinationSnapshot.restore(destinationRestoration) else { return }
            Self.refreshTabs(in: destinationRestoration.group)
            Self.registerPaneMoveRedo(
                descriptor: descriptor,
                ghostty: ghostty,
                undoManager: undoManager,
                expiration: expiration
            )
        }
    }

    private static func registerPaneMoveRedo(
        descriptor: VerticalTabMoveTransactionDescriptor,
        ghostty: Ghostty.App,
        undoManager: ExpiringUndoManager,
        expiration: Duration
    ) {
        undoManager.registerUndo(
            withTarget: ghostty,
            expiresAfter: expiration
        ) { _ in
            guard let resolved = resolvedControllers(
                sessionIDs: descriptor.redoSessionIDs
            ), resolved.count == 2 else { return }
            let source = resolved[0]
            let destination = resolved[1]
            guard let surface = source.surfaceTree.first(where: {
                $0.id == descriptor.sourceSurfaceID
            }) else { return }
            _ = source.moveSurfaceToNewTab(
                surface,
                relativeTo: destination,
                placement: descriptor.placement
            )
        }
    }

    private static func replacingSurface(
        _ surfaceID: UUID,
        with surface: Ghostty.SurfaceView,
        in tree: SplitTree<Ghostty.SurfaceView>
    ) -> SplitTree<Ghostty.SurfaceView>? {
        guard let node = tree.find(id: surfaceID) else { return nil }
        if tree.contains(surface) { return tree }
        return try? tree.replacing(node: node, with: .leaf(view: surface))
    }

    private static func discardMovedPaneTab(_ controller: TerminalController) {
        controller.cancelPendingInitialPresentation()
        controller.surfaceTree = .init()
        controller.window?.close()
    }

    private static func restoreSurfaceTree(
        _ tree: SplitTree<Ghostty.SurfaceView>,
        focusedSurfaceID: UUID?,
        to controller: TerminalController
    ) {
        controller.surfaceTree = tree
        controller.focusedSurface = focusedSurfaceID.flatMap { focusedID in
            tree.first(where: { $0.id == focusedID })
        }
        if let focusedSurface = controller.focusedSurface {
            DispatchQueue.main.async {
                Ghostty.moveFocus(to: focusedSurface)
            }
        }
    }

    func setVerticalTabHovered(_ controller: TerminalController, hovered: Bool) {
        let id = ObjectIdentifier(controller)
        if hovered {
            tabLayoutState.hoveredTabID = id
        } else if tabLayoutState.hoveredTabID == id {
            tabLayoutState.hoveredTabID = nil
        }
    }

    func clearVerticalTabHover() {
        tabLayoutState.hoveredTabID = nil
    }

    func updateSidebarWidth(_ proposedWidth: CGFloat, persist: Bool) {
        let contentWidth = window?.contentLayoutRect.width ?? VerticalTabSidebarMetrics.maximumWidth * 2
        tabLayoutState.updateSidebarWidth(
            proposedWidth,
            availableWidth: contentWidth,
            persist: persist
        )
    }

    func updateInspectorWidth(_ proposedWidth: CGFloat, persist: Bool) {
        let contentWidth = window?.contentLayoutRect.width ?? RightInspectorMetrics.maximumWidth * 2
        tabLayoutState.updateInspectorWidth(
            proposedWidth,
            availableWidth: contentWidth,
            persist: persist
        )
    }

    func updateQuickInputHeight(_ proposedHeight: CGFloat, persist: Bool) {
        quickInputModel.updateDockHeight(
            proposedHeight,
            availableHeight: quickInputAvailableHeight(),
            persist: persist
        )
    }

    func setInspectorVisible(_ visible: Bool) {
        tabLayoutState.setInspectorVisible(visible)
    }

    func toggleInspectorPane() {
        tabLayoutState.toggleInspector()
    }

    func toggleInspectorPane(atSlot slot: Int, registry: InspectorRegistry? = nil) {
        guard let reg = registry ?? (NSApp.delegate as? AppDelegate)?.inspectorRegistry else { return }
        tabLayoutState.toggleInspectorPane(atSlot: slot, registry: reg)
    }

    func closeVerticalTab(_ controller: TerminalController) {
        guard tabControllers.contains(where: { $0 === controller }) else { return }
        // Closing a background row must not first select it. closeTab operates
        // on the target controller and handles its own confirmation UI.
        controller.closeTab(nil)
    }

    func setSidebarVisible(_ visible: Bool) {
        guard supportsSidebar else { return }
        tabLayoutState.setSidebarVisible(visible)
    }

    override func toggleSidebar(_ sender: Any?) {
        guard supportsSidebar else { return }
        tabLayoutState.toggleSidebar()
    }

    func refreshTabState() {
        setupTabObservation()
    }

    private func setupTabObservation(refresh: Bool = true, observationOwner: TerminalController? = nil) {
        guard !tabPresentationIsClosing, !workspaceCoordinator.isTerminating else { return }
        let currentGroup = window?.tabGroup
        let owner = observationOwner ?? currentGroup?.windows.compactMap {
            $0.windowController as? TerminalController
        }.first(where: { !$0.tabPresentationIsClosing })
        let ownsObservation = owner === self
        if observedVerticalTabGroup === currentGroup,
           (verticalTabWindowsObservation != nil) == ownsObservation {
            if refresh { refreshTabs() }
            return
        }

        verticalTabWindowsObservation?.invalidate()
        verticalTabSelectionObservation?.invalidate()
        observedVerticalTabGroup = currentGroup

        verticalTabWindowsObservation = nil
        verticalTabSelectionObservation = nil
        guard let currentGroup, ownsObservation else {
            if refresh { refreshTabs() }
            return
        }

        // Only request invalidation. Asking KVO for .new forces AppKit's
        // selectedWindow getter while a style change is dismantling its stack,
        // before the deferred refresh can wait for a consistent native group.
        verticalTabWindowsObservation = currentGroup.observe(
            \.windows,
            options: []
        ) { [weak self, weak currentGroup] _, _ in
            guard let self else { return }
            Self.scheduleTabRefresh(in: currentGroup, coordinator: self.workspaceCoordinator)
        }
        verticalTabSelectionObservation = currentGroup.observe(
            \.selectedWindow,
            options: []
        ) { [weak self, weak currentGroup] _, _ in
            guard let self else { return }
            Self.scheduleTabRefresh(in: currentGroup, coordinator: self.workspaceCoordinator)
        }
        if refresh { refreshTabs() }
    }

    private final class PendingTabRefresh {
        weak var coordinator: TerminalWorkspaceCoordinator?
        let token: UUID
        let work: DispatchWorkItem

        init(coordinator: TerminalWorkspaceCoordinator, token: UUID, work: DispatchWorkItem) {
            self.coordinator = coordinator
            self.token = token
            self.work = work
        }
    }

    private static var pendingTabRefreshes: [ObjectIdentifier: PendingTabRefresh] = [:]

    static func cancelPendingTabRefreshesForTermination(in coordinator: TerminalWorkspaceCoordinator) {
        let entries = pendingTabRefreshes.filter { $0.value.coordinator === coordinator }
        for (id, entry) in entries {
            pendingTabRefreshes.removeValue(forKey: id)
            entry.work.cancel()
        }
    }

    private static func scheduleTabRefresh(
        in group: NSWindowTabGroup?,
        coordinator: TerminalWorkspaceCoordinator
    ) {
        guard let group else { return }
        let id = ObjectIdentifier(group)
        if coordinator.isTerminating {
            if let entry = pendingTabRefreshes[id], entry.coordinator === coordinator {
                pendingTabRefreshes.removeValue(forKey: id)
                entry.work.cancel()
            }
            return
        }
        if let entry = pendingTabRefreshes[id] {
            if entry.coordinator === coordinator { return }
            pendingTabRefreshes.removeValue(forKey: id)
            entry.work.cancel()
        }

        let token = UUID()
        let work = DispatchWorkItem { [weak group, weak coordinator] in
            guard pendingTabRefreshes[id]?.token == token else { return }
            pendingTabRefreshes.removeValue(forKey: id)
            guard let coordinator, !coordinator.isTerminating else { return }
            refreshTabs(in: group, coordinator: coordinator)
        }
        pendingTabRefreshes[id] = PendingTabRefresh(
            coordinator: coordinator,
            token: token,
            work: work
        )
        DispatchQueue.main.async(execute: work)
    }

    private var tabPresentationIsClosing = false {
        didSet {
            if oldValue != tabPresentationIsClosing {
                syncSurfaceTreeOcclusionState()
            }
        }
    }
    var workspacePresentationIsParked = false {
        didSet {
            if oldValue != workspacePresentationIsParked {
                syncSurfaceTreeOcclusionState()
            }
        }
    }

    override var isControllerRetainingPresentedSurfaces: Bool {
        guard super.isControllerRetainingPresentedSurfaces else { return false }
        guard !workspacePresentationIsParked, !tabPresentationIsClosing else { return false }
        if let selectedTabID, selectedTabID != ObjectIdentifier(self) {
            return false
        }
        return true
    }

    override func sessionCheckpointStateDidChange() {
        workspaceCoordinator.sessions.markDirty()
    }

    /// Closed windows can remain in NSApp.windows while undo retains their
    /// surface trees. Only an intact presentation can participate in a workspace.
    var isAvailableForWorkspace: Bool {
        !tabPresentationIsClosing && !surfaceTree.isEmpty && window?.contentView != nil
    }

    private func refreshTabs() {
        guard !tabPresentationIsClosing, !workspacePresentationIsParked,
              !workspaceCoordinator.isTerminating,
              !TerminalWorkspacePresentation.isChanging else { return }
        if workspaceCoordinator.projectNonNativeTabs(for: self) { return }
        guard let window else {
            if !tabControllers.isEmpty { tabControllers = [] }
            if selectedTabID != nil { selectedTabID = nil }
            return
        }

        let tabGroup = window.tabGroup
        let windows = workspaceTabWindows
        let controllers = windows.compactMap {
            $0.windowController as? TerminalController
        }.filter { !$0.tabPresentationIsClosing }
        if let tabGroup {
            Self.refreshTabs(in: tabGroup)
        } else {
            workspaceCoordinator.reconcileNativeGroup(controllers)
            if let owner = tabLayoutState.nativeTabGroup, !owner.windows.contains(window) {
                tabLayoutState = tabLayoutState.detachedCopy()
            }
            tabLayoutState.bindWorkspace(workspaceID, store: workspaceCoordinator.store)
            applyTabSnapshot(controllers, selectedID: ObjectIdentifier(self))
            tabLayoutState.updateTabs(controllers, selectedID: ObjectIdentifier(self))
            tabLayoutState.sidebarHost.presentSelectedWindow()
        }
    }

    func applyWorkspaceTabProjection(_ controllers: [TerminalController], selected: TerminalController) {
        let selectedID = ObjectIdentifier(selected)
        applyTabSnapshot(controllers, selectedID: selectedID,
            membershipChanged: tabControllers.map(ObjectIdentifier.init) != controllers.map(ObjectIdentifier.init))
        tabLayoutState.updateTabs(controllers, selectedID: selectedID)
    }

    private func applyTabSnapshot(
        _ controllers: [TerminalController],
        selectedID: ObjectIdentifier?,
        membershipChanged: Bool = true
    ) {
        if membershipChanged {
            tabControllers = controllers
            if selectedID == ObjectIdentifier(self),
               tabLayoutState.orderingMode != .manual {
                DispatchQueue.main.async { [weak self] in
                    self?.reconcileTabOrganization()
                }
            }
        }

        if selectedTabID != selectedID { selectedTabID = selectedID }
    }

    static func refreshTabs(
        in tabGroup: NSWindowTabGroup?,
        coordinator: TerminalWorkspaceCoordinator? = nil
    ) {
        if coordinator?.isTerminating == true || TerminalWorkspaceCoordinator.shared.isTerminating {
            if let tabGroup,
               let entry = pendingTabRefreshes[ObjectIdentifier(tabGroup)],
               coordinator == nil || entry.coordinator === coordinator {
                pendingTabRefreshes.removeValue(forKey: ObjectIdentifier(tabGroup))
                entry.work.cancel()
            }
            return
        }
        guard let tabGroup else { return }
        guard !TerminalWorkspacePresentation.isChanging else { return }
        let selected = tabGroup.selectedWindow?.windowController as? TerminalController
        if selected?.workspaceCoordinator.isTerminating == true {
            if let entry = pendingTabRefreshes[ObjectIdentifier(tabGroup)],
               entry.coordinator === selected?.workspaceCoordinator {
                pendingTabRefreshes.removeValue(forKey: ObjectIdentifier(tabGroup))
                entry.work.cancel()
            }
            return
        }
        if let selected, selected.workspacePresentationIsParked {
            selected.workspaceCoordinator.didActivate(selected)
            return
        }
        pendingTabRefreshes.removeValue(forKey: ObjectIdentifier(tabGroup))?.work.cancel()
        let controllers = tabGroup.windows.compactMap { $0.windowController as? TerminalController }
            .filter { !$0.tabPresentationIsClosing && !$0.workspacePresentationIsParked }
        guard let first = controllers.first, let window = first.window else { return }
        if first.workspaceCoordinator.projectNonNativeTabs(for: first) { return }
        first.workspaceCoordinator.reconcileNativeGroup(controllers)
        let sharedState = tabGroup.ghosttyTerminalShellLayoutState
        let membershipChanged = sharedState.tabSnapshot.controllers.map(ObjectIdentifier.init) !=
            controllers.map(ObjectIdentifier.init)
        let nativeSelectedWindow = tabGroup.selectedWindow ?? window
        let selectedWindow = if (nativeSelectedWindow.windowController as? TerminalController)?
            .tabPresentationIsClosing == true {
            controllers.first(where: { ObjectIdentifier($0) == sharedState.tabSnapshot.selectedID })?.window
                ?? controllers.first?.window ?? window
        } else {
            nativeSelectedWindow
        }
        let selectedID = (selectedWindow.windowController as? TerminalController)
            .map(ObjectIdentifier.init)
        if let selected = selectedWindow.windowController as? TerminalController {
            sharedState.bindWorkspace(selected.workspaceID, store: selected.workspaceCoordinator.store)
        }
        for controller in controllers {
            let changedGroup = controller.tabLayoutState !== sharedState
            if changedGroup { controller.tabLayoutState = sharedState }
            controller.setupTabObservation(refresh: false, observationOwner: controllers.first)
            controller.applyTabSnapshot(
                controllers,
                selectedID: selectedID,
                membershipChanged: membershipChanged || changedGroup || controller.tabControllers.count != controllers.count
            )
        }
        // Publish membership and selection together before releasing the optimistic
        // selection. Every native tab's sidebar reads this same group snapshot.
        sharedState.updateTabs(controllers, selectedID: selectedID)
        sharedState.reconcileTabSelection(selectedID)
        sharedState.sidebarHost.presentSelectedWindow()
    }

    // MARK: Terminal Creation

    /// Returns all the available terminal controllers present in the app currently.
    static var all: [TerminalController] {
        return NSApplication.shared.windows.compactMap {
            $0.windowController as? TerminalController
        }
    }

    // Keep track of the last point that our window was launched at so that new
    // windows "cascade" over each other and don't just launch directly on top
    // of each other.
    private static var lastCascadePoint = NSPoint(x: 0, y: 0)

    private static func applyCascade(to window: NSWindow, hasFixedPos: Bool) {
        if hasFixedPos { return }

        if all.count > 1 {
            lastCascadePoint = window.cascadeTopLeft(from: lastCascadePoint)
        } else {
            // We assume the window frame is already correct at this point,
            // so we pass .zero to let cascade use the current frame position.
            lastCascadePoint = window.cascadeTopLeft(from: .zero)
        }
    }

    // The preferred parent terminal controller.
    static var preferredParent: TerminalController? {
        all.first {
            $0.window?.isMainWindow ?? false
        } ?? lastMain ?? all.last
    }

    // The last controller to be main. We use this when paired with "preferredParent"
    // to find the preferred window to attach new tabs, perform actions, etc. We
    // always prefer the main window but if there isn't any (because we're triggered
    // by something like an App Intent) then we prefer the most previous main.
    static private(set) weak var lastMain: TerminalController?

    /// The "new window" action.
    static func newWindow(
        _ ghostty: Ghostty.App,
        withBaseConfig baseConfig: Ghostty.SurfaceConfiguration? = nil,
        withParent explicitParent: NSWindow? = nil
    ) -> TerminalController {
        let inheritedWorkspace = (explicitParent?.windowController as? TerminalController)?.workspaceID
            ?? preferredParent?.workspaceID
        let c = TerminalController.init(ghostty, withBaseConfig: baseConfig, workspaceID: inheritedWorkspace)

        // Get our parent. Our parent is the one explicitly given to us,
        // otherwise the focused terminal, otherwise an arbitrary one.
        let parent: NSWindow? = explicitParent ?? preferredParent?.window
        if let parentController = parent?.windowController as? TerminalController {
            c.isBackgroundOpaque = parentController.isBackgroundOpaque
        }

        if let parent, parent.styleMask.contains(.fullScreen) {
            // If our previous window was fullscreen then we want our new window to
            // be fullscreen. This behavior actually doesn't match the native tabbing
            // behavior of macOS apps where new windows create tabs when in native
            // fullscreen but this is how we've always done it. This matches iTerm2
            // behavior.
            c.toggleFullscreen(mode: .native)
        } else if let fullscreenMode = ghostty.config.windowFullscreen {
            switch fullscreenMode {
            case .native:
                // Native has to be done immediately so that our stylemask contains
                // fullscreen for the logic later in this method.
                c.toggleFullscreen(mode: .native)

            case .nonNative, .nonNativeVisibleMenu, .nonNativePaddedNotch:
                // If we're non-native then we have to do it on a later loop
                // so that the content view is setup.
                DispatchQueue.main.async {
                    c.toggleFullscreen(mode: fullscreenMode)
                }
            }
        }

        c.scheduleInitialPresentation {
            // We're dispatching this async because in some cases AppKit will tab this window,
            // although we have a check in `windowDidLoad` and it works in most cases, but not for AppIntent
            //
            // That weird tabbing behavior only happens in the following cases at the point of writing.
            // - Creating a window via the Shortcuts app for now.
            // - Creating a window via `New Ghostty Window Here` service.
            c.showWindowSafely(self)

            // Only cascade if we aren't fullscreen.
            if let window = c.window {
                if !window.styleMask.contains(.fullScreen) {
                    let hasFixedPos = c.derivedConfig.windowPositionX != nil && c.derivedConfig.windowPositionY != nil
                    // We're dispatching this async because otherwise the lastCascadePoint doesn't
                    // take effect after positioning in `showWindow`. Our best theory is there is
                    // some next-event-loop-tick logic that Cocoa is doing that we need to be after.
                    DispatchQueue.main.async {
                        Self.applyCascade(to: window, hasFixedPos: hasFixedPos)
                    }
                }
            }

            // All new_window actions force our app to be active, so that the new
            // window is focused and visible.
            NSApp.activate(ignoringOtherApps: true)
        }

        // Setup our undo
        if let undoManager = c.undoManager {
            undoManager.setActionName("New Window")
            undoManager.registerUndo(
                withTarget: c,
                expiresAfter: c.undoExpiration
            ) { target in
                // Close the window when undoing
                undoManager.disableUndoRegistration {
                    target.closeWindow(nil)
                }

                // Register redo action
                undoManager.registerUndo(
                    withTarget: ghostty,
                    expiresAfter: target.undoExpiration
                ) { ghostty in
                    _ = TerminalController.newWindow(
                        ghostty,
                        withBaseConfig: baseConfig,
                        withParent: explicitParent)
                }
            }
        }

        return c
    }

    /// Create a new window with an existing split tree.
    /// The window will be sized to match the tree's current view bounds if available.
    /// - Parameters:
    ///   - ghostty: The Ghostty app instance.
    ///   - tree: The split tree to use for the new window.
    ///   - position: Optional screen position (top-left corner) for the new window.
    ///               If nil, the window will cascade from the last cascade point.
    static func newWindow(
        _ ghostty: Ghostty.App,
        tree: SplitTree<Ghostty.SurfaceView>,
        position: NSPoint? = nil,
        confirmUndo: Bool = true,
        inheritBackgroundOpacity: Bool? = nil,
        workspaceID: UUID? = nil
    ) -> TerminalController {
        // Calculate the target frame based on the tree's view bounds
        // before moving into the new window
        let treeSize: CGSize? = tree.root?.viewBounds()

        let c = TerminalController.init(ghostty, withSurfaceTree: tree, workspaceID: workspaceID)
        if let inheritBackgroundOpacity {
            c.isBackgroundOpaque = inheritBackgroundOpacity
        }

        // Showing window in current event loop works so far with dragging surface into
        // a new window, but remember to defer the cascade when you move it inside
        // `scheduleInitialPresentation` to solve other issues in the future.
        c.showWindowSafely(self)
        c.scheduleInitialPresentation {
            if let window = c.window {
                // If we have a tree size, resize the window's content to match
                if let treeSize, treeSize.width > 0, treeSize.height > 0 {
                    window.setContentSize(treeSize)
                    window.constrainToScreen()
                }

                if !window.styleMask.contains(.fullScreen) {
                    if let position {
                        window.setFrameTopLeftPoint(position)
                        window.constrainToScreen()
                    } else {
                        let hasFixedPos = c.derivedConfig.windowPositionX != nil && c.derivedConfig.windowPositionY != nil
                        Self.applyCascade(to: window, hasFixedPos: hasFixedPos)
                    }
                }
            }
        }

        // Setup our undo
        if let undoManager = c.undoManager {
            undoManager.setActionName("New Window")
            undoManager.registerUndo(
                withTarget: c,
                expiresAfter: c.undoExpiration
            ) { target in
                undoManager.disableUndoRegistration {
                    if confirmUndo {
                        target.closeWindow(nil)
                    } else {
                        target.closeWindowImmediately()
                    }
                }

                undoManager.registerUndo(
                    withTarget: ghostty,
                    expiresAfter: target.undoExpiration
                ) { ghostty in
                    _ = TerminalController.newWindow(
                        ghostty,
                        tree: tree,
                        inheritBackgroundOpacity: inheritBackgroundOpacity,
                        workspaceID: workspaceID
                    )
                }
            }
        }

        return c
    }

    static func newTab(
        _ ghostty: Ghostty.App,
        from parent: NSWindow? = nil,
        withBaseConfig baseConfig: Ghostty.SurfaceConfiguration? = nil,
        withSurfaceTree surfaceTree: SplitTree<Ghostty.SurfaceView>? = nil,
        registerUndo: Bool = true
    ) -> TerminalController? {
        // Making sure that we're dealing with a TerminalController. If not,
        // then we just create a new window.
        guard let parent,
              let parentController = parent.windowController as? TerminalController else {
            // A caller-owned tree must remain with its caller when there is no
            // valid tab parent; falling back to newWindow would register an
            // independent undo and break the pane-move transaction.
            guard surfaceTree == nil else { return nil }
            return newWindow(ghostty, withBaseConfig: baseConfig, withParent: parent)
        }

        // If our parent is in non-native fullscreen, then new tabs do not work.
        // See: https://github.com/mitchellh/ghostty/issues/392
        if let fullscreenStyle = parentController.fullscreenStyle,
           fullscreenStyle.isFullscreen && !fullscreenStyle.supportsTabs {
            let alert = NSAlert()
            alert.messageText = "Cannot Create New Tab"
            alert.informativeText = "New tabs are unsupported while in non-native fullscreen. Exit fullscreen and try again."
            alert.addButton(withTitle: "OK")
            alert.alertStyle = .warning
            alert.beginSheetModal(for: parent)
            return nil
        }

        // Menu and vertical-tab actions arrive without a base configuration.
        // Resolve the tab inheritance from the focused Surface here so those
        // paths receive the same SSH-safe local-directory handling as a core
        // new_tab notification.
        // OMG: a fresh tab applies the configured new-tab inheritance; moved
        // trees keep the plain directory contract.
        let inheritedLaunch: InheritedSessionLaunch? = if baseConfig == nil,
            let source = parentController.focusedSurface,
            let surface = source.surface {
            parentController.newTabLaunch(
                inherited: .init(from: ghostty_surface_inherited_config(
                    surface,
                    GHOSTTY_SURFACE_CONTEXT_TAB
                )),
                from: source,
                level: surfaceTree == nil ? .current(for: .tab) : .workingDirectory
            )
        } else {
            nil
        }
        let resolvedBaseConfig = baseConfig ?? inheritedLaunch?.configuration

        // A key-repeat burst can still target the old key window while the
        // latest tab awaits presentation. Insert after that latest intent, not
        // repeatedly after the stale event source (which reverses the new tabs).
        let insertionParent: NSWindow = if parentController.tabLayout == .vertical,
            surfaceTree == nil,
            let pendingID = parentController.tabLayoutState.pendingSelectedTabID,
            let pendingWindow = parentController.workspaceTabWindows.first(where: {
                ($0.windowController as? TerminalController).map(ObjectIdentifier.init) == pendingID
            }) {
            pendingWindow
        } else {
            parent
        }

        // Create a new window and add it to the parent
        let controller = TerminalController.init(
            ghostty,
            withBaseConfig: resolvedBaseConfig,
            withSurfaceTree: surfaceTree,
            parent: parent,
            tabLayout: parentController.tabLayout
        )
        defer {
            controller.finishWorkspaceTabAttachment()
            // Prime first-frame chrome only after this insertion is complete.
            // The shared attachment hook also runs inside workspace mutations.
            (controller.window as? TerminalWindow)?.omgTabChrome?.refresh()
        }
        controller.isBackgroundOpaque = parentController.isBackgroundOpaque
        controller.tabLayoutState = parentController.tabLayoutState
        if let inheritedLaunch, let surface = controller.surfaceTree.first {
            controller.adoptInheritedLaunch(inheritedLaunch, for: surface)
        }
        guard let window = controller.window else { return nil }

        // If the parent is miniaturized, then macOS exhibits really strange behaviors
        // so we have to bring it back out.
        if parent.isMiniaturized { parent.deminiaturize(self) }

        // If our parent tab group already has this window, macOS added it and
        // we need to remove it so we can set the correct order in the next line.
        // If we don't do this, macOS gets really confused and the tabbedWindows
        // state becomes incorrect.
        //
        // At the time of writing this code, the only known case this happens
        // is when the "+" button is clicked in the tab bar.
        if let tg = parent.tabGroup,
           tg.windows.firstIndex(of: window) != nil {
            tg.removeWindow(window)
        }

        // If we don't allow tabs then we create a new window instead.
        if window.tabbingMode != .disallowed {
            // Add the window to the tab group and show it.
            let addedToTabGroup: Bool
            switch ghostty.config.windowNewTabPosition {
            case "end":
                // If we already have a tab group and we want the new tab to open at the end,
                // then we use the last window in the tab group as the parent.
                if let last = parentController.workspaceTabWindows.last {
                    addedToTabGroup = last.addTabbedWindowSafely(
                        window,
                        ordered: .above
                    )
                } else {
                    addedToTabGroup = parent.addTabbedWindowSafely(
                        window,
                        ordered: .above
                    )
                }

            case "current": fallthrough
            default:
                addedToTabGroup = insertionParent.addTabbedWindowSafely(
                    window,
                    ordered: .above
                )
            }

            guard addedToTabGroup,
                  let tabGroup = parent.tabGroup,
                  window.tabGroup === tabGroup,
                  tabGroup.windows.contains(window) else {
                // Detach any caller-owned surface before closing the failed tab.
                // The caller can then restore its original split tree safely.
                controller.surfaceTree = .init()
                window.close()
                return nil
            }
            Self.refreshTabs(in: tabGroup)
            if parentController.tabLayout == .vertical {
                let sourceID = (tabGroup.selectedWindow?.windowController as? TerminalController)
                    .map(ObjectIdentifier.init)
                parentController.tabLayoutState.anticipateTabSelection(
                    ObjectIdentifier(controller), from: sourceID
                )
            }
        }

        let selectionState = controller.tabLayoutState
        let selectionTarget = ObjectIdentifier(controller)
        let selectionGeneration = parentController.tabLayout == .vertical
            ? selectionState.beginDeferredTabSelection(selectionTarget) : nil

        // Native presentation must wait a turn, but only the latest group intent
        // may focus a window. Earlier creations remain valid background tabs.
        controller.scheduleInitialPresentation {
            if let selectionGeneration {
                guard controller.tabLayoutState === selectionState,
                      selectionState.permitsDeferredTabSelection(
                        selectionTarget, generation: selectionGeneration
                      ) else { return }
            }
            defer {
                if let selectionGeneration {
                    selectionState.finishDeferredTabSelection(selectionTarget, generation: selectionGeneration)
                }
            }
            // Only cascade if we aren't fullscreen and are alone in the tab group.
            if !window.styleMask.contains(.fullScreen) &&
                window.tabGroup?.windows.count ?? 1 == 1 {
                let hasFixedPos = controller.derivedConfig.windowPositionX != nil && controller.derivedConfig.windowPositionY != nil
                Self.applyCascade(to: window, hasFixedPos: hasFixedPos)
            }

            // AppKit establishes fullscreen content geometry during selection.
            // Finish layout and drawing within the same presentation update.
            let shown = controller.withNewTabPresentation(from: window.tabGroup?.selectedWindow) {
                // Native tab selection must cross the Objective-C exception bridge.
                controller.showWindowSafely(self)
            }
            if !shown {
                parentController.tabLayoutState.cancelPendingTabSelection(
                    ObjectIdentifier(controller)
                )
            }

            // We also activate our app so that it becomes front. This may be
            // necessary for the dock menu.
            NSApp.activate(ignoringOtherApps: true)
        }

        // It takes an event loop cycle until the macOS tabGroup state becomes
        // consistent which causes our tab labeling to be off when the "+" button
        // is used in the tab bar. This fixes that. If we can find a more robust
        // solution we should do that.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            controller.relabelTabs()
            Self.refreshTabs(in: window.tabGroup)
        }

        // Setup our undo
        if registerUndo, let undoManager = parentController.undoManager {
            undoManager.setActionName("New Tab")
            undoManager.registerUndo(
                withTarget: controller,
                expiresAfter: controller.undoExpiration
            ) { target in
                // Close the tab when undoing
                undoManager.disableUndoRegistration {
                    target.closeTab(nil)
                }

                // Register redo action
                undoManager.registerUndo(
                    withTarget: ghostty,
                    expiresAfter: target.undoExpiration
                ) { ghostty in
                    _ = TerminalController.newTab(
                        ghostty,
                        from: parent,
                        withBaseConfig: resolvedBaseConfig,
                        withSurfaceTree: nil,
                        registerUndo: registerUndo)
                }
            }
        }

        return controller
    }

    // MARK: - Methods

    @objc private func ghosttyConfigDidChange(_ notification: Notification) {
        // Get our managed configuration object out
        guard let config = notification.userInfo?[
            Notification.Name.GhosttyConfigChangeKey
        ] as? Ghostty.Config else { return }

        // If this is an app-level config update then we update some things.
        if notification.object == nil {
            // Update our derived config
            self.derivedConfig = DerivedConfig(config)
            syncRestoration(config)

            // If we have no surfaces in our window (is that possible?) then we update
            // our window appearance based on the root config. If we have surfaces, we
            // don't call this because focused surface changes will trigger appearance updates.
            if surfaceTree.isEmpty {
                syncAppearance(.init(config))
            }

            return
        }
        /// Surface-level config will be updated in
        /// ``Ghostty/Ghostty/SurfaceView/derivedConfig`` then
        /// ``TerminalController/focusedSurfaceDidChange(to:)``
    }

    /// Updates the loaded window's restoration policy from the app configuration.
    private func syncRestoration(_ config: Ghostty.Config) {
        guard isWindowLoaded, let window else { return }
        // Setting all three of these is required for restoration to work.
        window.isRestorable = restorable && config.windowSaveState != "never"
        window.restorationClass = TerminalWindowRestoration.self
        window.identifier = .init(String(describing: TerminalWindowRestoration.self))
    }

    /// Update the accessory view of each tab according to the keyboard
    /// shortcut that activates it (if any). This is called when the key window
    /// changes, when a window is closed, and when tabs are reordered
    /// with the mouse.
    func relabelTabs() {
        guard !workspaceCoordinator.isTerminating else { return }
        // We only listen for frame changes if we have more than 1 window,
        // otherwise the accessory view doesn't matter.
        tabListenForFrame = window?.tabbedWindows?.count ?? 0 > 1

        if let windows = window?.tabbedWindows as? [TerminalWindow] {
            for (tab, window) in zip(1..., windows) {
                // We need to clear any windows beyond this because they have had
                // a keyEquivalent set previously.
                guard tab <= 9 else {
                    window.keyEquivalent = ""
                    continue
                }

                if let shortcut = tabShortcutLabel(for: tab) {
                    window.keyEquivalent = shortcut
                } else {
                    window.keyEquivalent = ""
                }
            }
        }
    }

    func tabShortcutLabel(for index: Int) -> String? {
        guard (1...9).contains(index),
              let shortcut = ghostty.config.keyboardShortcut(for: "goto_tab:\(index)") else {
            return nil
        }
        return "\(shortcut)"
    }

    @objc private func onFrameDidChange(_ notification: NSNotification) {
        // This is a huge hack to set the proper shortcut for tab selection
        // on tab reordering using the mouse. There is no event, delegate, etc.
        // as far as I can tell for when a tab is manually reordered with the
        // mouse in a macOS-native tab group, so the way we detect it is setting
        // the accessoryView "postsFrameChangedNotification" to true, listening
        // for the view frame to change, comparing the windows list, and
        // relabeling the tabs.
        guard tabListenForFrame else { return }
        guard let v = self.window?.tabbedWindows?.hashValue else { return }
        guard tabWindowsHash != v else { return }
        tabWindowsHash = v
        self.relabelTabs()
    }

    override func syncAppearance() {
        // When our focus changes, we update our window appearance based on the
        // currently focused surface.
        guard let focusedSurface else { return }
        syncAppearance(focusedSurface.derivedConfig)
    }

    func syncTabPresentationAppearance() {
        if let surface = focusedSurface ?? surfaceTree.first {
            syncAppearance(surface.derivedConfig, immediately: true)
        } else {
            syncAppearance(.init(ghostty.config), immediately: true)
        }
    }

    override func syncMissionControlPresentation() {
        guard let window, window.isVisible else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let surface = focusedSurface ?? surfaceTree.first {
            syncAppearance(surface.derivedConfig, immediately: true)
        } else {
            syncAppearance(.init(ghostty.config), immediately: true)
        }
        CATransaction.commit()
        MissionControlPresentationMonitor.logWindowSync(
            isOpaque: window.isOpaque,
            hasBackdropBlur: terminalViewContainer?.backdropBlurView != nil,
            hasGlass: terminalViewContainer?.glassEffectView != nil
        )
    }

    private func syncAppearance(_ surfaceConfig: Ghostty.SurfaceView.DerivedConfig, immediately: Bool = false) {
        // Let our window handle its own appearance
        guard let window = window as? TerminalWindow else { return }
        let backgroundColor = focusedSurface?.backgroundColor ?? surfaceConfig.backgroundColor
        let backgroundOpacity = surfaceConfig.backgroundOpacity
        // Mirrors the opaque-window condition in `TerminalWindow.syncAppearance`:
        // native fullscreen, the user's opaque-background toggle, and Mission
        // Control / off-Space / occluded blur suppression each force an opaque window.
        let windowIsOpaque = window.styleMask.contains(.fullScreen) ||
            isBackgroundOpaque ||
            NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency ||
            MissionControlPresentationMonitor.shared.shouldSuppressBehindWindowBlur(for: window)
        let chromeBackground = Self.chromeBackground(
            color: backgroundColor,
            opacity: backgroundOpacity,
            windowIsOpaque: windowIsOpaque,
            colorspaceIsDisplayP3: ghostty.config.windowColorspaceIsDisplayP3,
            linearBlending: ghostty.config.usesLinearAlphaBlending,
            usesWindowGlass: surfaceConfig.backgroundBlur.isGlassStyle
        )
        let dividerColor = ghostty.config.splitDividerColor(for: backgroundColor)
        chromeAppearanceGeneration &+= 1
        let appearanceGeneration = chromeAppearanceGeneration
        if terminalBackgroundColor != backgroundColor ||
            terminalBackgroundOpacity != backgroundOpacity ||
            terminalChromeBackground != chromeBackground ||
            sidebarDividerColor != dividerColor {
            let update = { [weak self] in
                guard let self, self.chromeAppearanceGeneration == appearanceGeneration else { return }
                if self.terminalBackgroundColor != backgroundColor {
                    self.terminalBackgroundColor = backgroundColor
                }
                if self.terminalBackgroundOpacity != backgroundOpacity {
                    self.terminalBackgroundOpacity = backgroundOpacity
                }
                if self.terminalChromeBackground != chromeBackground {
                    self.terminalChromeBackground = chromeBackground
                }
                if self.sidebarDividerColor != dividerColor {
                    self.sidebarDividerColor = dividerColor
                }
            }
            // Presentation runs outside SwiftUI's update pass and must paint
            // the fullscreen chrome before the native window becomes visible.
            if immediately {
                update()
            } else {
                DispatchQueue.main.async(execute: update)
            }
        }

        // Sync our zoom state for splits
        window.surfaceIsZoomed = surfaceTree.isZoomed

        // Set the font for the window and tab titles.
        if let titleFontName = surfaceConfig.windowTitleFontFamily {
            window.titlebarFont = NSFont(name: titleFontName, size: NSFont.systemFontSize)
        } else {
            window.titlebarFont = nil
        }

        // Call this last in case it uses any of the properties above.
        window.syncAppearance(surfaceConfig)
        terminalViewContainer?.ghosttyConfigDidChange(
            ghostty.config,
            preferredBackgroundColor: window.preferredBackgroundColor,
            isWindowOpaque: windowIsOpaque,
            immediately: immediately
        )
    }

    /// The background color app shell chrome should paint with.
    ///
    /// When the window is transparent, the chrome uses the terminal
    /// background at the configured opacity so it blends with whatever is
    /// behind the window, matching the terminal surface. When the window is
    /// opaque (fullscreen / opaque toggle), the terminal surface's alpha
    /// composited over the opaque same-colored window background yields the
    /// opaque background color, so the chrome must paint that same opaque
    /// color instead of relying on Core Animation to composite a second
    /// semi-transparent layer (which produces a visible mismatch).
    ///
    /// The opaque case must additionally reproduce the terminal renderer's
    /// exact output: the renderer converts sRGB to Display P3 in the shader
    /// and quantizes to the 8-bit IOSurface, while SwiftUI would otherwise
    /// paint the un-quantized sRGB value (a visible sub-1/255 mismatch in
    /// the blue channel, e.g. Catppuccin Mocha's #1e1e2e).
    /// Translucent native-blending fills match the renderer's premultiplied
    /// RGB and alpha bytes, retaining transparency rather than pre-blending
    /// against a guessed desktop color.
    static func chromeBackground(
        color: Color,
        opacity: Double,
        windowIsOpaque: Bool,
        colorspaceIsDisplayP3: Bool = false,
        linearBlending: Bool = false,
        usesWindowGlass: Bool = false
    ) -> Color {
        OMGThemeBackground.matchingChrome(
            color: color,
            opacity: opacity,
            windowIsOpaque: windowIsOpaque,
            colorspaceIsDisplayP3: colorspaceIsDisplayP3,
            linearBlending: linearBlending,
            usesWindowGlass: usesWindowGlass
        )
    }

    /// Adjusts the given frame for the configured window position.
    func adjustForWindowPosition(frame: NSRect, on screen: NSScreen) -> NSRect {
        guard let x = derivedConfig.windowPositionX else { return frame }
        guard let y = derivedConfig.windowPositionY else { return frame }

        // Convert top-left coordinates to bottom-left origin using our utility extension
        let origin = screen.origin(
            fromTopLeftOffsetX: CGFloat(x),
            offsetY: CGFloat(y),
            windowSize: frame.size)

        // Clamp the origin to ensure the window stays fully visible on screen
        var safeOrigin = origin
        let vf = screen.visibleFrame
        safeOrigin.x = min(max(safeOrigin.x, vf.minX), vf.maxX - frame.width)
        safeOrigin.y = min(max(safeOrigin.y, vf.minY), vf.maxY - frame.height)

        // Return our new origin
        var result = frame
        result.origin = safeOrigin
        return result
    }

    /// This is called anytime a node in the surface tree is being removed.
    override func closeSurface(
        _ node: SplitTree<Ghostty.SurfaceView>.Node,
        withConfirmation: Bool = true
    ) {
        let leafIDs = node.leaves().map(\.id)
        guard EditorWorkspaceStore.shared.prepareToClose(surfaceIDs: leafIDs, window: window, retry: { [weak self] in
            self?.closeSurface(node, withConfirmation: withConfirmation)
        }) else { return }

        // If this isn't the root then we're dealing with a split closure.
        if surfaceTree.root != node {
            guard surfaceTree.contains(node) else { return }
            if !withConfirmation {
                closeSplitNode(node)
                return
            }
            let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
            let closeCopy = SessionRuntimeCloseCopy(surfaces: node.leaves())
            confirmClose(
                messageText: "Close Terminal?",
                informativeText: closeCopy.splitMessage(
                    retentionMinutes: OhMyGhosttySettings.shared.closeUndoRetentionMinutes,
                    strings: strings
                )
            ) { [weak self] in
                guard let self else { return }
                self.closeSplitNode(node)
            }
            return
        }

        // More than 1 window means we have tabs and we're closing a tab
        if workspaceTabWindows.count > 1 {
            if withConfirmation {
                closeTab(nil)
            } else {
                closeTabImmediately()
            }
            return
        }

        // Closing the final terminal is still an explicit tab removal, unlike
        // closing its containing window with the traffic-light/window action.
        if withConfirmation {
            closeTab(nil)
        } else {
            closeTabImmediately()
        }
    }

    private static let lifecycleLogger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "oh-my-ghostty",
        category: "tab-lifecycle"
    )

    var requiresCloseTabConfirmation: Bool {
        if allTabSurfaces.contains(where: { $0.needsConfirmQuit }) { return true }
        guard ghostty.config.confirmCloseSurface else { return false }
        if allTabSurfaces.contains(where: { !$0.processExited && $0.runtimeInlineSession != nil }) {
            return true
        }
        return agentActivities.values.contains(where: { TabInboxModel.isContinue($0.state) })
    }

    private var closeUndoExpiration: Duration {
        OhMyGhosttySettings.shared.closeUndoRetentionDuration
    }

    private func resolvedLocalWorkingDirectory(for pane: Ghostty.SurfaceView?) -> String? {
        guard let pane else { return nil }
        let isLocalPane = pane.runtimeInlineSession == nil && pane.runtimeDescriptor?.isLocal != false
        if isLocalPane,
           let pwd = SessionRuntimeDescriptor.validWorkingDirectory(pane.pwd) {
            return pwd
        }
        if let context = paneSessionContext(for: pane),
           let localDir = SessionRuntimeDescriptor.validWorkingDirectory(context.local.workingDirectory) {
            return localDir
        }
        return SessionRuntimeDescriptor.validWorkingDirectory(
            pane.runtimeInlineSession?.descriptor.launchWorkingDirectory
                ?? pane.runtimeDescriptor?.launchWorkingDirectory
        )
    }

    private func makeClosedTabReopenEntry(
        for pane: Ghostty.SurfaceView? = nil
    ) -> ClosedTabReopenEntry? {
        guard let window else { return nil }
        return ClosedTabReopenEntry(
            workingDirectory: resolvedLocalWorkingDirectory(for: pane ?? focusedSurface ?? surfaceTree.first),
            workspaceID: workspaceID,
            windowSessionID: windowSessionID,
            workspaceGroupID: workspaceGroupID,
            tabIndex: workspaceTabWindows.firstIndex(of: window),
            frame: window.frame,
            tabColor: (window as? TerminalWindow)?.tabColor ?? .none,
            tabLayout: tabLayout,
            workspaceCoordinator: workspaceCoordinator
        )
    }

    private func closeSplitNode(_ node: SplitTree<Ghostty.SurfaceView>.Node) {
        guard surfaceTree.contains(node) else { return }
        let leaves = node.leaves()
        let leafIDs = leaves.map(\.id)
        let reopenEntry = makeClosedTabReopenEntry(for: leaves.first)
        let retention = closeUndoExpiration
        let canRegisterUndo = undoManager != nil
            && undoManager?.isUndoRegistrationEnabled == true
            && retention.timeInterval > 0

        guard canRegisterUndo, let undoManager else {
            guard SessionRuntimeClose.close(node) else { return }
            if let reopenEntry, undoManager?.isUndoRegistrationEnabled != false {
                ClosedTabReopenHistory.shared.record(reopenEntry)
            }
            EditorWorkspaceStore.shared.remove(surfaceIDs: leafIDs)
            removeSurfaceNode(node, registerUndo: false)
            return
        }

        let oldTree = surfaceTree
        let oldFocused = focusedSurface
        let paneSnapshots = Dictionary(
            uniqueKeysWithValues: leaves.compactMap { surface in
                capturePaneSessionState(for: surface.id).map { (surface.id, $0) }
            }
        )
        let deferredCloseToken = SessionRuntimeClose.deferClose(node)
        EditorWorkspaceStore.shared.remove(surfaceIDs: leafIDs)
        removeSurfaceNode(node, registerUndo: false)

        undoManager.setActionName("Close Split")
        undoManager.registerUndo(
            withTarget: self,
            expiresAfter: retention,
            onExpire: {
                SessionRuntimeClose.commitDeferredClose(deferredCloseToken)
                if let reopenEntry {
                    ClosedTabReopenHistory.shared.record(reopenEntry)
                }
            },
            handler: { target in
                SessionRuntimeClose.cancelDeferredClose(deferredCloseToken)
                for leaf in leaves {
                    leaf.resumeRuntimeAttachment()
                }
                TerminalSurfaceResizeInteraction.acquirePostResizeRenderFreeze(in: oldTree)
                target.surfaceTree = oldTree
                for (surfaceID, snapshot) in paneSnapshots {
                    guard let leaf = leaves.first(where: { $0.id == surfaceID }),
                          Self.canRestorePaneSessionState(for: leaf) else { continue }
                    target.restorePaneSessionState(snapshot, for: surfaceID)
                }
                if let oldFocused {
                    DispatchQueue.main.async {
                        Ghostty.moveFocus(to: oldFocused, from: target.focusedSurface)
                    }
                }
                undoManager.registerUndo(
                    withTarget: target,
                    expiresAfter: target.undoExpiration
                ) { target in
                    target.closeSplitNode(node)
                }
            }
        )
    }

    func closeTabImmediately(registerRedo: Bool = true) {
        guard let window = window else { return }
        guard EditorWorkspaceStore.shared.prepareToClose(tabIDs: [tabSessionID], window: window, retry: { [weak self] in
            self?.closeTabImmediately(registerRedo: registerRedo)
        }) else { return }
        workspaceCoordinator.recordLastWorkingDirectory(for: self)
        let reopenEntry = makeClosedTabReopenEntry()
        for surface in surfaceTree {
            surface.releaseAllRenderFreezes()
        }
        let wasWorkspaceParked = workspacePresentationIsParked
        let hasInlineSSH = surfaceTree.contains(where: { $0.runtimeInlineSession != nil })
        Self.lifecycleLogger.notice(
            "tab.closeImmediately tab=\(self.tabSessionID.uuidString, privacy: .public) ws=\(self.workspaceID.uuidString, privacy: .public) parked=\(wasWorkspaceParked, privacy: .public) panes=\(self.surfaceTree.count, privacy: .public) hasInlineSSH=\(hasInlineSSH, privacy: .public)"
        )
        var activeWindows = workspaceTabWindows
        let isClosingLastVisibleTabInWorkspace = !wasWorkspaceParked && activeWindows.count <= 1
        var capturedUndoState = undoState
        let retention = closeUndoExpiration
        let canRegisterUndo = undoManager != nil
            && undoManager?.isUndoRegistrationEnabled == true
            && retention.timeInterval > 0
            && capturedUndoState != nil
        var deferredCloseToken: UUID?
        var switchedToFallbackWorkspace = false

        func closeOrDeferRuntime() -> Bool {
            guard let root = surfaceTree.root else { return true }
            if canRegisterUndo {
                deferredCloseToken = SessionRuntimeClose.deferClose(root)
                capturedUndoState?.deferredCloseToken = deferredCloseToken
                return true
            }
            return SessionRuntimeClose.close(root)
        }

        if isClosingLastVisibleTabInWorkspace,
           workspaceCoordinator.fallbackWorkspaceID(closingLastTabOf: self) != nil {
            guard closeOrDeferRuntime() else { return }
            if workspaceCoordinator.switchToFallbackWorkspaceBeforeClosingLastTab(self) != nil {
                switchedToFallbackWorkspace = true
            } else if workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID),
                      !workspaceCoordinator.isolateWorkspaceTabs(from: self) {
                SessionRuntimeClose.cancelDeferredClose(deferredCloseToken)
                surfaceTree.forEach { $0.resumeRuntimeAttachment() }
                return
            }
        } else {
            if isClosingLastVisibleTabInWorkspace,
               workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID),
               !workspaceCoordinator.isolateWorkspaceTabs(from: self) {
                return
            }
            guard closeOrDeferRuntime() else { return }
        }
        let treatAsParked = wasWorkspaceParked || switchedToFallbackWorkspace
        activeWindows = workspaceTabWindows
        workspaceCoordinator.forget(self)

        func registerCloseTabUndo() {
            guard canRegisterUndo,
                  let undoManager,
                  let savedUndoState = capturedUndoState else {
                SessionRuntimeClose.commitDeferredClose(deferredCloseToken)
                if let reopenEntry, undoManager?.isUndoRegistrationEnabled != false {
                    ClosedTabReopenHistory.shared.record(reopenEntry)
                }
                return
            }
            let token = deferredCloseToken
            undoManager.setActionName("Close Tab")
            undoManager.registerUndo(
                withTarget: ghostty,
                expiresAfter: retention,
                onExpire: {
                    SessionRuntimeClose.commitDeferredClose(token)
                    if let reopenEntry {
                        ClosedTabReopenHistory.shared.record(reopenEntry)
                    }
                },
                handler: { ghostty in
                    guard let newController = TerminalController.restoreUndoneTab(
                        ghostty,
                        from: savedUndoState
                    ) else {
                        SessionRuntimeClose.commitDeferredClose(token)
                        if let reopenEntry {
                            ClosedTabReopenHistory.shared.record(reopenEntry)
                        }
                        return
                    }

                    if registerRedo {
                        undoManager.registerUndo(
                            withTarget: newController,
                            expiresAfter: newController.undoExpiration
                        ) { target in
                            target.closeTabImmediately()
                        }
                    }
                }
            )
        }

        guard let tabGroup = window.tabGroup,
              tabGroup.windows.count > 1 else {
            cancelPendingInitialPresentation()
            registerCloseTabUndo()
            tabPresentationIsClosing = true
            window.close()
            return
        }

        cancelPendingInitialPresentation()
        registerCloseTabUndo()

        // Remove the row before AppKit exposes the successor window. Otherwise
        // its sidebar first selects the successor at the old row position.
        let activeIndex = activeWindows.firstIndex(of: window) ?? 0
        let remaining = activeWindows.filter { $0 !== window }
        let selectedWindow = tabGroup.selectedWindow
        let selectedWindowIsActive = selectedWindow.map { remaining.contains($0) } ?? false
        let chooseActiveSuccessor = (selectedWindow.map { $0 === window } ?? false) ||
            !selectedWindowIsActive
        let nextWindow = if chooseActiveSuccessor, !remaining.isEmpty {
            remaining[min(activeIndex, remaining.count - 1)]
        } else {
            selectedWindow.flatMap {
                !treatAsParked ||
                    ($0.windowController as? TerminalController)?.workspaceID == workspaceID
                    ? $0 : nil
            }
        }
        let nextController = nextWindow?.windowController as? TerminalController
        tabPresentationIsClosing = true
        tabLayoutState.updateTabs(
            remaining.compactMap { $0.windowController as? TerminalController },
            selectedID: nextController.flatMap { $0.workspaceID == workspaceID ? ObjectIdentifier($0) : nil }
        )
        if !treatAsParked, chooseActiveSuccessor, let nextWindow {
            (nextWindow.windowController as? TerminalController)?.prepareTabPresentation(from: window)
            tabGroup.selectedWindow = nextWindow
        }
        window.close()
        // Do not leave the newly visible window rendering the pre-close rows
        // until the asynchronous KVO callbacks run.
        Self.refreshTabs(in: tabGroup)
    }

    func closeOtherTabsImmediately() {
        guard let window = window else { return }
        guard window.tabGroup != nil else { return }
        let activeWindows = workspaceTabWindows
        guard activeWindows.count > 1 else { return }

        // Start an undo grouping
        if let undoManager {
            undoManager.beginUndoGrouping()
        }
        defer {
            undoManager?.endUndoGrouping()
        }

        // Iterate through all tabs except the current one.
        for window in activeWindows where window !== self.window {
            // We ignore any non-terminal tabs. They don't currently exist and we can't
            // properly undo them anyways so I'd rather ignore them and get a bug report
            // later if and when we introduce non-terminal tabs.
            if let controller = window.windowController as? TerminalController {
                // We must not register a redo, because it messes with our own redo
                // that we register later.
                controller.closeTabImmediately(registerRedo: false)
            }
        }

        if let undoManager {
            undoManager.setActionName("Close Other Tabs")

            // We need to register an undo that refocuses this window. Otherwise, the
            // undo operation above for each tab will steal focus.
            undoManager.registerUndo(
                withTarget: self,
                expiresAfter: undoExpiration
            ) { target in
                DispatchQueue.main.async {
                    target.window?.makeKeyAndOrderFront(nil)
                }

                // Register redo action
                undoManager.registerUndo(
                    withTarget: target,
                    expiresAfter: target.undoExpiration
                ) { target in
                    target.closeOtherTabsImmediately()
                }
            }
        }
    }

    func closeTabsOnTheRightImmediately() {
        guard let window = window else { return }
        guard window.tabGroup != nil else { return }
        let activeWindows = workspaceTabWindows
        guard let currentIndex = activeWindows.firstIndex(of: window) else { return }

        let tabsToClose = activeWindows.enumerated().filter { $0.offset > currentIndex }
        guard !tabsToClose.isEmpty else { return }

        undoManager?.beginUndoGrouping()
        defer {
            undoManager?.endUndoGrouping()
        }

        for (_, candidate) in tabsToClose {
            if let controller = candidate.windowController as? TerminalController {
                controller.closeTabImmediately(registerRedo: false)
            }
        }

        if let undoManager {
            undoManager.setActionName("Close Tabs to the Right")

            undoManager.registerUndo(
                withTarget: self,
                expiresAfter: undoExpiration
            ) { target in
                DispatchQueue.main.async {
                    target.window?.makeKeyAndOrderFront(nil)
                }

                undoManager.registerUndo(
                    withTarget: target,
                    expiresAfter: target.undoExpiration
                ) { target in
                    target.closeTabsOnTheRightImmediately()
                }
            }
        }
    }

    /// Closes the current window (including any other tabs) immediately and without
    /// confirmation. This will setup proper undo state so the action can be undone.
    func closeWindowImmediately() {
        workspaceCoordinator.savePresentation()
        workspaceCoordinator.sessions.capture()
        guard let window = window else { return }
        let editorTabIDs = workspaceTabWindows.compactMap {
            ($0.windowController as? TerminalController)?.tabSessionID
        }
        guard EditorWorkspaceStore.shared.prepareToClose(tabIDs: editorTabIDs, window: window, retry: { [weak self] in
            self?.closeWindowImmediately()
        }) else { return }
        if !workspacePresentationIsParked,
           workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID),
           !workspaceCoordinator.isolateWorkspaceTabs(from: self) {
            return
        }
        let activeWindows = workspaceTabWindows
        workspaceCoordinator.recordLastWorkingDirectory(for: self)

        cancelPendingInitialPresentation()

        if window.tabGroup != nil, activeWindows.count > 1 {
            let controllers = activeWindows.compactMap { $0.windowController as? TerminalController }
            let wasStandalone = workspaceCoordinator.forgetClosedWindowIfStandalone(controllers)
            if wasStandalone {
                registerUndoForCloseWindow()
            }
            activeWindows.forEach { window in
                // Clear out the surfacetree to ensure there is no undo state.
                // This prevents unnecessary undos registered since AppKit may
                // process them on later ticks so we can't just disable undo registration.
                if let controller = window.windowController as? TerminalController {
                    controller.cancelPendingInitialPresentation()
                    controller.surfaceTree.forEach { $0.suspendRuntimeAttachment() }
                    controller.surfaceTree = .init()
                }

                window.close()
            }
        } else {
            let wasStandalone = workspaceCoordinator.forgetClosedWindowIfStandalone([self])
            if wasStandalone {
                registerUndoForCloseWindow()
            }
            window.close()
        }
    }

    /// Registers undo for closing window(s), handling both single windows and tab groups.
    private func registerUndoForCloseWindow() {
        guard let undoManager, undoManager.isUndoRegistrationEnabled else { return }
        guard let window else { return }

        // If we don't have a tab group or we don't have multiple tabs, then
        // do a normal single window close.
        guard window.tabGroup != nil,
              workspaceTabWindows.count > 1 else {
            // No tabs, just save this window's state
            if let undoState {
                // Register undo action to restore the window
                undoManager.setActionName("Close Window")
                undoManager.registerUndo(
                    withTarget: ghostty,
                    expiresAfter: undoExpiration) { ghostty in
                        // Restore the undo state
                        guard let newController = TerminalController.restoreUndoneTab(
                            ghostty,
                            from: undoState
                        ) else { return }

                        // Register redo action
                        undoManager.registerUndo(
                            withTarget: newController,
                            expiresAfter: newController.undoExpiration) { target in
                                target.closeWindowImmediately()
                            }
                    }
            }

            return
        }

        // Multiple windows in tab group - collect all undo states in sorted order
        // by tab ordering. Also track which window was key.
        let activeWindows = workspaceTabWindows
        let undoStates = activeWindows
            .compactMap { tabWindow -> UndoState? in
                guard let controller = tabWindow.windowController as? TerminalController,
                      var undoState = controller.undoState else { return nil }
                // Clear the tab group reference since it is unneeded. It should be
                // garbage collected but we want to be extra sure we don't try to
                // restore into it because we're going to recreate it.
                undoState.tabGroup = nil
                return undoState
            }
            .sorted { (lhs, rhs) in
                switch (lhs.tabIndex, rhs.tabIndex) {
                case let (l?, r?): return l < r
                case (_?, nil): return true
                case (nil, _?): return false
                case (nil, nil): return true
                }
            }

        // Find the index of the key window in our sorted states. This is a bit verbose
        // but we only need this for this style of undo so we don't want to add it to
        // UndoState.
        let keyWindowIndex: Int?
        if let keyWindow = activeWindows.first(where: { $0.isKeyWindow }),
            let keyController = keyWindow.windowController as? TerminalController,
            let keyUndoState = keyController.undoState {
            keyWindowIndex = undoStates.firstIndex {
                $0.tabIndex == keyUndoState.tabIndex }
        } else {
            keyWindowIndex = nil
        }

        // Register undo action to restore all windows
        guard !undoStates.isEmpty else { return }

        undoManager.setActionName("Close Window")
        undoManager.registerUndo(
            withTarget: ghostty,
            expiresAfter: undoExpiration
        ) { ghostty in
            guard let controllers = TerminalController.restoreUndoneWindowTabs(
                ghostty,
                from: undoStates,
                keyIndex: keyWindowIndex
            ), let firstController = controllers.first else { return }

            // Register redo action on the first controller
            undoManager.registerUndo(
                withTarget: firstController,
                expiresAfter: firstController.undoExpiration
            ) { target in
                target.closeWindowImmediately()
            }
        }
    }

    /// Close all windows, asking for confirmation if necessary.
    static func closeAllWindows() {
        let closeCopy = SessionRuntimeCloseCopy(
            surfaces: all.flatMap { Array($0.surfaceTree) }
        )
        // The window we use for confirmations. Try to find the first window that
        // needs quit confirmation. This lets us attach the confirmation to something
        // that is running.
        guard let confirmWindow = all
            .first(where: { $0.surfaceTree.contains(where: { $0.needsConfirmQuit }) })?
            .surfaceTree.first(where: { $0.needsConfirmQuit })?
            .window
        else {
            closeAllWindowsImmediately()
            return
        }

        let alert = NSAlert()
        alert.messageText = "Close All Windows?"
        alert.informativeText = closeCopy.windowMessage(
            allWindows: true,
            strings: SettingsStrings(language: OhMyGhosttySettings.shared.language)
        )
        alert.addButton(withTitle: "Close All Windows")
        alert.addButton(withTitle: "Cancel")
        alert.alertStyle = .warning
        alert.beginSheetModal(for: confirmWindow, completionHandler: { response in
            if response == .alertFirstButtonReturn {
                // This is important so that we avoid losing focus when Stage
                // Manager is used (#8336)
                alert.window.orderOut(nil)
                closeAllWindowsImmediately()
            }
        })
    }

    static private func closeAllWindowsImmediately() {
        let undoManager = (NSApp.delegate as? AppDelegate)?.undoManager
        undoManager?.beginUndoGrouping()
        all.forEach { $0.closeWindowImmediately() }
        undoManager?.setActionName("Close All Windows")
        undoManager?.endUndoGrouping()
    }

    // MARK: Undo/Redo

    /// The state that we require to recreate a TerminalController from an undo.
    struct UndoState {
        let frame: NSRect
        let surfaceTree: SplitTree<Ghostty.SurfaceView>
        let focusedSurface: UUID?
        let tabIndex: Int?
        weak var tabGroup: NSWindowTabGroup?
        let tabColor: TerminalTabColor
        let tabSessionID: UUID
        let tabCreatedAt: Date
        var workspaceID: UUID = TerminalWorkspace.defaultID
        var windowSessionID: UUID = UUID()
        var workspaceGroupID: UUID = UUID()
        let workspaceCoordinator: TerminalWorkspaceCoordinator
        let paneSessionStates: [UUID: PaneSessionStateSnapshot]
        var deferredCloseToken: UUID?
    }

    private static func canRestorePaneSessionState(for surface: Ghostty.SurfaceView) -> Bool {
        guard !surface.processExited else { return false }
        if case .failed = surface.runtimeConnectionState { return false }
        return true
    }

    @discardableResult
    static func reopenClosedTerminal(
        _ ghostty: Ghostty.App,
        from entry: ClosedTabReopenEntry
    ) -> TerminalController? {
        let coordinator = entry.workspaceCoordinator ?? .shared
        var config = Ghostty.SurfaceConfiguration()
        if let validDirectory = SessionRuntimeDescriptor.validWorkingDirectory(entry.workingDirectory) {
            config.workingDirectory = validDirectory
            if OhMyGhosttySettings.shared.localRuntimeEnabled,
               var descriptor = try? SessionRuntimeConnections.localDescriptor(
                   workingDirectory: validDirectory,
                   policy: OhMyGhosttySettings.shared.runtimePolicy
               ) {
                descriptor.initialWorkingDirectory = validDirectory
                try? descriptor.configure(&config)
                config.environmentVariables.removeValue(forKey: "OMG_RUNTIME_SOCKET")
                config.environmentVariables.removeValue(forKey: "OMG_RUNTIME_PANE_ID")
            }
        } else {
            config.environmentVariables[Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey] = "1"
        }

        return coordinator.restoreUndoneTabs(
            host: entry.windowSessionID,
            targetWorkspaceID: entry.workspaceID,
            tabIndices: [entry.tabIndex],
            selectingIndex: 0
        ) {
            let controller = TerminalController(
                ghostty,
                withBaseConfig: config,
                initialFrame: entry.frame,
                tabLayout: entry.tabLayout,
                workspaceID: entry.workspaceID,
                windowSessionID: entry.windowSessionID,
                workspaceGroupID: entry.workspaceGroupID,
                workspaceCoordinator: coordinator
            )
            if let loadedWindow = controller.window {
                (loadedWindow as? TerminalWindow)?.tabColor = entry.tabColor
                loadedWindow.setFrame(entry.frame, display: false)
                controller.cancelWorkspacePendingPresentation()
            }
            return [controller]
        }?.first
    }

    @discardableResult
    static func restoreUndoneTab(
        _ ghostty: Ghostty.App,
        from undoState: UndoState
    ) -> TerminalController? {
        undoState.workspaceCoordinator.restoreUndoneTabs(
            host: undoState.windowSessionID,
            targetWorkspaceID: undoState.workspaceID,
            tabIndices: [undoState.tabIndex],
            selectingIndex: 0
        ) {
            [TerminalController(ghostty, with: undoState, attachImmediately: false)]
        }?.first
    }

    @discardableResult
    static func restoreUndoneWindowTabs(
        _ ghostty: Ghostty.App,
        from undoStates: [UndoState],
        keyIndex: Int?
    ) -> [TerminalController]? {
        guard let first = undoStates.first else { return nil }
        return first.workspaceCoordinator.restoreUndoneTabs(
            host: first.windowSessionID,
            targetWorkspaceID: first.workspaceID,
            tabIndices: undoStates.map(\.tabIndex),
            selectingIndex: keyIndex
        ) {
            undoStates.map { TerminalController(ghostty, with: $0, attachImmediately: false) }
        }
    }

    convenience init(
        _ ghostty: Ghostty.App,
        with undoState: UndoState,
        attachImmediately: Bool = true
    ) {
        SessionRuntimeClose.cancelDeferredClose(undoState.deferredCloseToken)
        self.init(
            ghostty,
            withSurfaceTree: undoState.surfaceTree,
            initialFrame: undoState.frame,
            tabSessionID: undoState.tabSessionID,
            tabCreatedAt: undoState.tabCreatedAt,
            workspaceID: undoState.workspaceID,
            windowSessionID: undoState.windowSessionID,
            workspaceGroupID: undoState.workspaceGroupID,
            workspaceCoordinator: undoState.workspaceCoordinator
        )

        // Load the window first so `windowDidLoad()` resumes runtime attachment
        // before we decide whether each surface's cached session state is live.
        let loadedWindow = window
        for (surfaceID, snapshot) in undoState.paneSessionStates {
            guard let surface = surfaceTree.first(where: { $0.id == surfaceID }),
                  Self.canRestorePaneSessionState(for: surface) else { continue }
            restorePaneSessionState(snapshot, for: surfaceID)
        }

        if let loadedWindow {
            if let terminalWindow = loadedWindow as? TerminalWindow {
                terminalWindow.tabColor = undoState.tabColor
            }
            if attachImmediately {
                showWindow(nil)
                loadedWindow.setFrame(undoState.frame, display: true)

                // If we have a tab group and index, restore the tab to its original position
                if undoState.tabGroup != nil, let tabIndex = undoState.tabIndex {
                    let activeSiblings = workspaceTabWindows.filter { $0 !== loadedWindow }
                    let siblingWindows = activeSiblings.isEmpty
                        ? (undoState.tabGroup?.windows ?? []).filter {
                            $0 !== loadedWindow &&
                                ($0.windowController as? TerminalController)?.workspaceID == workspaceID
                        }
                        : activeSiblings
                    if siblingWindows.indices.contains(tabIndex) {
                        siblingWindows[tabIndex].addTabbedWindowSafely(loadedWindow, ordered: .below)
                    } else if let last = siblingWindows.last {
                        last.addTabbedWindowSafely(loadedWindow, ordered: .above)
                    }

                    // Make it the key window
                    loadedWindow.makeKeyAndOrderFront(nil)
                }
            } else {
                loadedWindow.setFrame(undoState.frame, display: false)
                cancelWorkspacePendingPresentation()
            }

            // Restore focus to the previously focused surface
            if let focusedUUID = undoState.focusedSurface,
               let focusTarget = surfaceTree.first(where: { $0.id == focusedUUID }) {
                self.focusedSurface = focusTarget
                DispatchQueue.main.async {
                    Ghostty.moveFocus(to: focusTarget, from: nil)
                }
            } else if let focusedSurface = surfaceTree.first {
                // No prior focused surface or we can't find it, let's focus
                // the first.
                self.focusedSurface = focusedSurface
                DispatchQueue.main.async {
                    Ghostty.moveFocus(to: focusedSurface, from: nil)
                }
            }
        }
    }

    /// The current undo state for this controller
    var undoState: UndoState? {
        guard let window else { return nil }
        guard !surfaceTree.isEmpty else { return nil }
        return .init(
            frame: window.frame,
            surfaceTree: surfaceTree,
            focusedSurface: focusedSurface?.id,
            tabIndex: workspaceTabWindows.firstIndex(of: window),
            tabGroup: window.tabGroup,
            tabColor: (window as? TerminalWindow)?.tabColor ?? .none,
            tabSessionID: tabSessionID,
            tabCreatedAt: tabCreatedAt,
            workspaceID: workspaceID,
            windowSessionID: windowSessionID,
            workspaceGroupID: workspaceGroupID,
            workspaceCoordinator: workspaceCoordinator,
            paneSessionStates: Dictionary(
                uniqueKeysWithValues: surfaceTree.compactMap { surface in
                    capturePaneSessionState(for: surface.id).map {
                        (surface.id, $0)
                    }
                }
            )
        )
    }

    // MARK: - NSWindowController

    override func windowWillLoad() {
        // We do NOT want to cascade because we handle this manually from the manager.
        shouldCascadeWindows = false
    }

    override func windowDidLoad() {
        super.windowDidLoad()
        surfaceTree.forEach { $0.resumeRuntimeAttachment() }
        guard let window else { return }
        DevMemoryDiagnostics.windowOpened()
        window.tabbingIdentifier = workspaceCoordinator.nativeTabbingIdentifier(for: self)

        // I copy this because we may change the source in the future but also because
        // I regularly audit our codebase for "ghostty.config" access because generally
        // you shouldn't use it. Its safe in this case because for a new window we should
        // use whatever the latest app-level config is.
        let config = ghostty.config

        syncRestoration(config)

        // If we have only a single surface (no splits) and there is a default size then
        // we should resize to that default size.
        if case let .leaf(view) = surfaceTree.root {
            // If this is our first surface then our focused surface will be nil
            // so we force the focused surface to the leaf.
            focusedSurface = view
        }

        // Give a new or restored tab its final frame before installing the SwiftUI root;
        // resizing an attached root forces an unnecessary initial 80x24 layout.
        if let initialTabParent {
            window.setFrame(initialTabParent.frame, display: false)
        } else if let initialRestoredFrame {
            window.setFrame(initialRestoredFrame, display: false)
            window.constrainToScreen()
        }

        // Initialize our content view to the SwiftUI root
        let container = TerminalViewContainer {
            TerminalView(ghostty: ghostty, viewModel: self, delegate: self)
        }

        // Set the initial content size on the container so that
        // intrinsicContentSize returns the correct value immediately,
        // without waiting for @FocusedValue to propagate through the
        // SwiftUI focus chain.
        container.initialContentSize = focusedSurface?.initialSize

        window.contentView = container

        // A tab must join at the group's current frame. Applying a fresh
        // window's default size makes AppKit resize every inactive tab on attach.
        if initialTabParent == nil, initialRestoredFrame == nil, let defaultSize {
            defaultSize.apply(to: window)

            if case .contentIntrinsicSize = defaultSize {
                if let screen = window.screen ?? NSScreen.main {
                    let frame = self.adjustForWindowPosition(frame: window.frame, on: screen)
                    window.setFrameOrigin(frame.origin)
                }
            }
        }

        // In various situations, macOS automatically tabs new windows. Ghostty handles
        // its own tabbing so we DONT want this behavior. This detects this scenario and undoes
        // it.
        //
        // Example scenarios where this happens:
        //   - When the system user tabbing preference is "always"
        //   - When the "+" button in the tab bar is clicked
        //
        // We don't run this logic in fullscreen because in fullscreen this will end up
        // removing the window and putting it into its own dedicated fullscreen, which is not
        // the expected or desired behavior of anyone I've found.
        //
        // We also only run this when the system tabbing preference is "always",
        // which is the only scenario AppKit will have auto-tabbed a fresh window
        // at this point: the tab bar "+" button goes through newWindowForTab
        // which we route through our own tab logic. This check matters because
        // accessing `window.tabGroup` materializes the window's tab group
        // machinery, which takes ~15-20ms and is otherwise not needed during
        // window creation.
        if NSWindow.userTabbingPreference == .always,
           !window.styleMask.contains(.fullScreen) {
            // If we have more than 1 window in our tab group we know we're a new window.
            // Since Ghostty manages tabbing manually this will never be more than one
            // at this point in the AppKit lifecycle (we add to the group after this).
            if let tabGroup = window.tabGroup, tabGroup.windows.count > 1 {
                window.tabGroup?.removeWindow(window)
            }
        }

        (window as? VerticalTabsTerminalWindow)?.installSidebarToggle(controller: self)
        (window as? TerminalWindow)?.installOMGTabChrome(controller: self)
        if let appDelegate = NSApp.delegate as? AppDelegate {
            (window as? TerminalWindow)?.installInspectorToggle(
                controller: self,
                registry: appDelegate.inspectorRegistry
            )
        }

        // Apply any additional appearance-related properties to the new window. We
        // apply this based on the root config but change it later based on surface
        // config (see focused surface change callback).
        syncAppearance(.init(config))
        // newTab installs observation after attachment. Reading tabGroup here
        // otherwise builds a temporary native stack and a second sidebar host.
        if initialTabParent == nil && !TerminalWorkspacePresentation.isChanging { setupTabObservation() }
        syncSurfaceTreeOcclusionState()
    }

    /// Setup correct window frame before showing the window
    override func showWindow(_ sender: Any?) {
        guard let terminalWindow = window as? TerminalWindow else { return }

        // Workspace switching/restoration has already prepared this frame.
        // Replaying the global last-window position can visibly resize the
        // incoming tab and discard the restored window's own geometry.
        if TerminalWorkspacePresentation.isChanging {
            super.showWindow(sender)
            syncAppearance()
            return
        }

        // Fullscreen tabs already inherit their group's frame. Restoring or
        // centering one can move the native fullscreen stack during selection.
        if let group = terminalWindow.tabGroup, group.windows.count > 1,
           group.windows.contains(where: { $0.styleMask.contains(.fullScreen) }) {
            super.showWindow(sender)
            syncAppearance()
            return
        }

        // Set the initial window position. This must happen after the window
        // is fully set up (content view, toolbar, default size) so that
        // decorations added by subclass awakeFromNib (e.g. toolbar for tabs
        // style) don't change the frame after the position is restored.
        let originChanged = terminalWindow.setInitialWindowPosition(
            x: derivedConfig.windowPositionX,
            y: derivedConfig.windowPositionY,
        )
        let restored = LastWindowPosition.shared.restore(
            terminalWindow,
            origin: !originChanged,
            size: defaultSize == nil,
        )

        // If nothing is changed for the frame,
        // we should center the window
        if !originChanged, !restored {
            // This doesn't work in `windowDidLoad` somehow
            terminalWindow.center()
        }

        super.showWindow(sender)

        syncAppearance()
    }

    // Shows the "+" button in the tab bar, responds to that click.
    override func newWindowForTab(_ sender: Any?) {
        // Finish native selection before AppKit's "+" action returns, keeping
        // its selected tab item and fully configured window in sync.
        guard let controller = Self.newTab(ghostty, from: window) else { return }
        controller.performInitialPresentationNow()
    }

    // MARK: NSWindowDelegate

    // TabGroupCloseCoordinator.Controller
    lazy private(set) var tabGroupCloseCoordinator = TabGroupCloseCoordinator()

    override func windowShouldClose(_ sender: NSWindow) -> Bool {
        if workspaceCoordinator.isTerminating { return true }
        // Native bulk close can snapshot foreign tabs before AppKit asks each
        // controller, so a parked workspace always declines this delegate
        // path. Explicit tab/window actions use the workspace projection.
        if workspacePresentationIsParked { return false }
        if workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID) {
            guard workspaceCoordinator.isolateWorkspaceTabs(from: self) else { return false }
        }
        tabGroupCloseCoordinator.windowShouldClose(sender) { [weak self] scope in
            guard let self else { return }
            switch scope {
            case .tab: closeTab(nil)
            case .window:
                guard self.window?.isFirstWindowInTabGroup ?? false else { return }
                closeWindow(nil)
            }
        }

        // We will always explicitly close the window using the above
        return false
    }

    override func windowWillClose(_ notification: Notification) {
        for surface in surfaceTree {
            cancelRevisionHandoff(for: surface.id)
        }
        let terminating = workspaceCoordinator.isTerminating
        if !terminating {
            workspacePopover.close()
            workspaceCoordinator.sessions.capture()
        }
        tabPresentationIsClosing = true
        workspaceCoordinator.didClose(self)
        tabLayoutState.cancelPendingTabSelection(ObjectIdentifier(self))
        verticalTabWindowsObservation?.invalidate()
        verticalTabSelectionObservation?.invalidate()
        if !terminating {
            // Native close/window-close paths also need to transfer the group's
            // single observer after AppKit removes this window.
            Self.scheduleTabRefresh(in: window?.tabGroup, coordinator: workspaceCoordinator)
        }
        DevMemoryDiagnostics.tabClosed()
        DevMemoryDiagnostics.windowClosing()
        // During app teardown AppKit owns the close pass. Rebuilding the native
        // tab group here selects each successor and reattaches the sidebar.
        if !terminating {
            if let window, let group = window.tabGroup {
                let remaining = group.windows.filter { $0 !== window }
                let nextIndex = min(group.windows.firstIndex(of: window) ?? 0, max(0, remaining.count - 1))
                let successor = remaining.first(where: {
                    ($0.windowController as? TerminalController).map(ObjectIdentifier.init) == tabLayoutState.tabSnapshot.selectedID
                }) ?? (remaining.isEmpty ? nil : remaining[nextIndex])
                // closeTabImmediately already prepares its successor before closing.
                // Cover native window-close paths while their old selection is still
                // published, without redrawing every background tab on each resize.
                if tabLayoutState.tabSnapshot.selectedID == ObjectIdentifier(self) {
                    (successor?.windowController as? TerminalController)?.prepareTabPresentation(from: window)
                }
                tabLayoutState.sidebarHost.windowWillClose(window, successor: successor)
            }
        }
        super.windowWillClose(notification)
        let closingSurfaceIDs = surfaceTree.map(\.id)
        agentActivities = [:]
        EditorWorkspaceStore.shared.remove(tabID: tabSessionID)
        (NSApp.delegate as? AppDelegate)?.releaseInspectorState(tabID: tabSessionID)
        if let tabActivities = (NSApp.delegate as? AppDelegate)?.tabActivities {
            tabActivities.removeSession(tabSessionID)
            for surfaceID in closingSurfaceIDs {
                tabActivities.removeSession(surfaceID)
            }
        }
        TerminalFocusRouter.clearDockAttention(for: closingSurfaceIDs + [tabSessionID])
        cancelPendingInitialPresentation()
        guard !terminating else { return }
        relabelTabs()

        // If we remove a window, we reset the cascade point to the key window so that
        // the next window cascade's from that one.
        if let focusedWindow = NSApplication.shared.keyWindow {
            // If we are NOT the focused window, then we are a tabbed window. If we
            // are closing a tabbed window, we want to set the cascade point to be
            // the next cascade point from this window.
            if focusedWindow != window {
                // The cascadeTopLeft call below should NOT move the window. Starting with
                // macOS 15, we found that specifically when used with the new window snapping
                // features of macOS 15, this WOULD move the frame. So we keep track of the
                // old frame and restore it if necessary. Issue:
                // https://github.com/ghostty-org/ghostty/issues/2565
                let oldFrame = focusedWindow.frame

                Self.lastCascadePoint = focusedWindow.cascadeTopLeft(from: .zero)

                if focusedWindow.frame != oldFrame {
                    focusedWindow.setFrame(oldFrame, display: true)
                }

                return
            }

            // If we are the focused window, then we set the last cascade point to
            // our own frame so that it shows up in the same spot.
            let frame = focusedWindow.frame
            Self.lastCascadePoint = NSPoint(x: frame.minX, y: frame.maxY)
        }
    }

    override func fullscreenDidChange() {
        super.fullscreenDidChange()
        workspaceCoordinator.fullscreenDidChange(self)
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        workspaceCoordinator.native.fullscreenTransitionFailed(in: windowSessionID)
    }

    func windowDidFailToExitFullScreen(_ window: NSWindow) {
        workspaceCoordinator.native.fullscreenTransitionFailed(in: windowSessionID)
    }

    override func windowDidBecomeKey(_ notification: Notification) {
        guard !workspaceCoordinator.isTerminating else { return }
        super.windowDidBecomeKey(notification)
        guard !TerminalWorkspacePresentation.isChanging else { return }
        markTabActivated()
        setupTabObservation()
        Self.refreshTabs(in: window?.tabGroup)
        self.relabelTabs()
    }

    override func windowDidMove(_ notification: Notification) {
        super.windowDidMove(notification)

        // Whenever we move save our last position for the next start.
        LastWindowPosition.shared.save(window)
        workspaceCoordinator.savePresentation()
    }

    override func windowDidResize(_ notification: Notification) {
        super.windowDidResize(notification)

        // Whenever we resize save our last position and size for the next start.
        LastWindowPosition.shared.save(window)
        workspaceCoordinator.savePresentation()

        if let window = self.window as? TerminalWindow {
            // Expand the title frame to new width.
            // This is needed because when the new window size becomes bigger,
            // window's title will be clipped again.
            window.syncWindowTitleAppearance()
        }
    }

    func windowDidBecomeMain(_ notification: Notification) {
        guard !workspaceCoordinator.isTerminating else { return }
        // Whenever we get focused, use that as our last window position for
        // restart. This differs from Terminal.app but matches iTerm2 behavior
        // and I think its sensible.
        LastWindowPosition.shared.save(window)

        // Remember our last main and invalidate the app-level selected-tab
        // snapshot as well as the window's own focused-Surface state.
        Self.lastMain = self
        workspaceCoordinator.didActivate(self)
        NSApp.invalidateRestorableState()
    }

    // Called when the window will be encoded. We handle the data encoding here in the
    // window controller.
    func window(_ window: NSWindow, willEncodeRestorableState state: NSCoder) {
        let data = TerminalRestorableState(from: self)
        data.encode(with: state)
    }

    // MARK: First Responder

    @IBAction func newWindow(_ sender: Any?) {
        guard let surface = focusedSurface?.surface else { return }
        ghostty.newWindow(surface: surface)
    }

    @IBAction func newTab(_ sender: Any?) {
        guard let surface = focusedSurface?.surface else { return }
        ghostty.newTab(surface: surface)
    }

    @IBAction func closeTab(_ sender: Any?) {
        guard let window = window else { return }
        guard window.attachedSheet == nil else { return }

        let needsConfirm = requiresCloseTabConfirmation
        Self.lifecycleLogger.notice(
            "tab.closeRequested tab=\(self.tabSessionID.uuidString, privacy: .public) ws=\(self.workspaceID.uuidString, privacy: .public) parked=\(self.workspacePresentationIsParked, privacy: .public) needsConfirm=\(needsConfirm, privacy: .public)"
        )
        guard needsConfirm else {
            closeTabImmediately()
            return
        }

        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        let closeCopy = SessionRuntimeCloseCopy(surfaces: Array(surfaceTree))
        confirmClose(
            messageText: "Close Tab?",
            informativeText: closeCopy.tabMessage(
                retentionMinutes: OhMyGhosttySettings.shared.closeUndoRetentionMinutes,
                strings: strings
            )
        ) {
            self.closeTabImmediately()
        }
    }

    @IBAction func closeOtherTabs(_ sender: Any?) {
        guard let window = window else { return }
        guard window.tabGroup != nil else { return }
        let activeWindows = workspaceTabWindows

        // If we only have one window then we have no other tabs to close
        guard activeWindows.count > 1 else { return }

        // Check if we have to confirm close.
        guard activeWindows.contains(where: { window in
            // Ignore ourself
            if window == self.window { return false }

            // Ignore non-terminals
            guard let controller = window.windowController as? TerminalController else {
                return false
            }

            // Check if any surfaces require confirmation
            return controller.allTabSurfaces.contains(where: { $0.needsConfirmQuit })
        }) else {
            self.closeOtherTabsImmediately()
            return
        }

        confirmClose(
            messageText: "Close Other Tabs?",
            informativeText: "At least one other tab still has a running process. If you close the tab the process will be killed."
        ) {
            self.closeOtherTabsImmediately()
        }
    }

    @IBAction func closeTabsOnTheRight(_ sender: Any?) {
        guard let window = window else { return }
        guard window.tabGroup != nil else { return }
        let activeWindows = workspaceTabWindows
        guard let currentIndex = activeWindows.firstIndex(of: window) else { return }

        let tabsToClose = activeWindows.enumerated().filter { $0.offset > currentIndex }
        guard !tabsToClose.isEmpty else { return }

        let needsConfirm = tabsToClose.contains { (_, candidate) in
            guard let controller = candidate.windowController as? TerminalController else {
                return false
            }

            return controller.allTabSurfaces.contains(where: { $0.needsConfirmQuit })
        }

        if !needsConfirm {
            self.closeTabsOnTheRightImmediately()
            return
        }

        confirmClose(
            messageText: "Close Tabs on the Right?",
            informativeText: "At least one tab to the right still has a running process. If you close the tab the process will be killed."
        ) {
            self.closeTabsOnTheRightImmediately()
        }
    }

    @IBAction func returnToDefaultSize(_ sender: Any?) {
        guard let window, let defaultSize else { return }
        defaultSize.apply(to: window)
    }

    /// Resize the window so that the given surface is the given size, keeping
    /// any zero dimension as is. This is only done if the surface is the only
    /// terminal in the window, since otherwise it would resize other terminals
    /// (including other tabs, which share the window frame).
    func resizeWindow(_ surfaceView: Ghostty.SurfaceView, to size: NSSize) -> Bool {
        guard let window,
              let screen = window.screen ?? NSScreen.main,
              case .leaf(let view) = surfaceTree.root, view == surfaceView,
              !surfaceView.inspectorVisible,
              (window.tabGroup?.windows.count ?? 1) == 1,
              !(fullscreenStyle?.isFullscreen ?? false) else { return false }

        // Resize the window by the change in surface size so the titlebar and
        // any other views are accounted for.
        let dw = size.width > 0 ? size.width - surfaceView.frame.width : 0
        let dh = size.height > 0 ? size.height - surfaceView.frame.height : 0

        // Clamp to the screen first so the terminal is only resized once, and
        // keep the top-left corner in place (the origin is the bottom-left).
        let visible = screen.visibleFrame
        var frame = window.frame
        frame.size.width = min(frame.width + dw, visible.width)
        frame.size.height = min(frame.height + dh, visible.height)
        frame.origin.y = window.frame.maxY - frame.height
        window.setFrame(frame, display: true)
        window.constrainToScreen()
        return true
    }

    @IBAction override func closeWindow(_ sender: Any?) {
        guard let window = self.window else { return }

        // We need to check all the windows in our active workspace tab group for confirmation
        // if we're closing the window.
        let windows = workspaceTabWindows
        let confirmControllers = windows
            .compactMap({ $0.windowController as? TerminalController })
            .filter({ $0.allTabSurfaces.contains(where: { $0.needsConfirmQuit }) })
        guard
            !confirmControllers.isEmpty
        else {
            closeWindowImmediately()
            return
        }
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        if confirmControllers.count == 1 {
            // We call confirmClose on the proper controller so the alert is
            // attached to the window that needs confirmation.
            let confirmController = confirmControllers[0]
            confirmController.confirmClose(
                messageText: "Close Window?",
                informativeText: SessionRuntimeCloseCopy(surfaces: Array(confirmController.surfaceTree)).windowMessage(
                    allWindows: false,
                    strings: strings
                )
            ) {
                self.closeWindowImmediately()
            }
            return
        }

        let combinedSurfaces = confirmControllers.flatMap { Array($0.surfaceTree) }
        Task {
            let alert = NSAlert.reviewWindowsAlert(
                messageText: "You have \(confirmControllers.count) windows with running processes. Do you want to review these windows before closing?",
                informativeText: SessionRuntimeCloseCopy(surfaces: combinedSurfaces).windowMessage(
                    allWindows: false,
                    strings: strings
                ),
                terminateNowButtonTitle: "Close"
            )
            switch await alert.beginSheetModal(for: window) {
            case .alertFirstButtonReturn:
                await reviewWindows(confirmControllers, window: window)
            case .alertSecondButtonReturn:
                closeWindowImmediately()
            default:
                break
            }
        }
    }

    private func reviewWindows(_ controllers: [TerminalController], window: NSWindow) async {
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        for controller in controllers {
            let response = await controller.confirmCloseAsync(
                messageText: "Close Window?",
                informativeText: SessionRuntimeCloseCopy(surfaces: Array(controller.surfaceTree)).windowMessage(
                    allWindows: false,
                    strings: strings
                )
            )

            if [.OK, .alertFirstButtonReturn].contains(response) {
                // Close this tab
                controller.closeTabImmediately()
                continue
            } else {
                // Cancel the review
                return
            }
        }
    }

    @IBAction func toggleGhosttyFullScreen(_ sender: Any?) {
        guard let surface = focusedSurface?.surface else { return }
        ghostty.toggleFullscreen(surface: surface)
    }

    override func toggleFullscreen(mode: FullscreenMode) {
        let exitingNonNativeFullscreen = fullscreenStyle?.isFullscreen == true &&
            fullscreenStyle?.fullscreenMode != .native
        if mode != .native, !exitingNonNativeFullscreen,
           workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID),
           !workspaceCoordinator.isolateWorkspaceTabs(from: self) {
            return
        }
        if mode != .native || exitingNonNativeFullscreen {
            // Removing the titlebar temporarily selects another native tab.
            // That AppKit callback is not a user request to switch terminals.
            TerminalWorkspacePresentation.begin()
            super.toggleFullscreen(mode: mode)
            TerminalWorkspacePresentation.end()
            workspaceCoordinator.fullscreenDidChange(self)
            return
        }
        super.toggleFullscreen(mode: mode)
    }

    @IBAction func toggleTerminalInspector(_ sender: Any?) {
        guard let surface = focusedSurface?.surface else { return }
        ghostty.toggleTerminalInspector(surface: surface)
    }

    // MARK: - TerminalViewDelegate

    override func focusedSurfaceDidChange(to: Ghostty.SurfaceView?) {
        super.focusedSurfaceDidChange(to: to)
        tabPaneFocusHistory.record(to?.id, liveIDs: Set(surfaceTree.map(\.id)))

        // We always cancel our event listener
        surfaceAppearanceCancellables.removeAll()

        guard let focusedSurface else { return }
        quickInputModel.bindGlobalTarget { [weak self] in
            (self?.focusedSurface ?? self?.surfaceTree.first)?.id
        }
        syncAppearance(focusedSurface.derivedConfig)

        // We also want to get notified of certain changes to update our appearance.
        focusedSurface.$derivedConfig
            .dropFirst()
            .sink { [weak self, weak focusedSurface] _ in self?.syncAppearanceOnPropertyChange(focusedSurface) }
            .store(in: &surfaceAppearanceCancellables)
        focusedSurface.$backgroundColor
            .dropFirst()
            .sink { [weak self, weak focusedSurface] _ in self?.syncAppearanceOnPropertyChange(focusedSurface) }
            .store(in: &surfaceAppearanceCancellables)
    }

    private func syncAppearanceOnPropertyChange(_ surface: Ghostty.SurfaceView?) {
        guard let surface else { return }
        DispatchQueue.main.async { [weak self, weak surface] in
            guard let surface else { return }
            guard let self else { return }
            guard self.focusedSurface == surface else { return }
            self.syncAppearance(surface.derivedConfig)
        }
    }

    // MARK: - Notifications

    @objc private func onAgentIntegrationChanged(_ notification: SwiftUI.Notification) {
        guard let rawAgent = notification.userInfo?[
            AgentHookInstaller.changedAgentUserInfoKey
        ] as? String,
        let agent = SupportedAgent(rawValue: rawAgent) else { return }
        let installer = AgentHookInstaller()
        let staleSurfaceIDs = detectedAgentInstances.compactMap { surfaceID, detected in
            detected.agent == agent && !installer.isInstalled(agent)
                ? surfaceID : nil
        }
        for surfaceID in staleSurfaceIDs {
            clearDetectedAgent(for: surfaceID, force: true)
        }
        observedForegroundProcessIDs = [:]
        pollLocalAgentProcesses()
    }

    @objc private func onOhMyGhosttySettingsChanged(_ notification: SwiftUI.Notification) {
        let settings = OhMyGhosttySettings.shared
        let changedKey = notification.userInfo?[
            OhMyGhosttySettings.changedKeyUserInfoKey
        ] as? String
        if changedKey == "tabs.layout", Self.lastMain === self {
            workspaceCoordinator.requestTabLayout(settings.tabLayout, from: self)
        }
        if changedKey == nil || changedKey == "agents.statusHooks" {
            if !settings.agentStatusHooksEnabled {
                agentActivities = [:]
                agentReducers = [:]
                agentProgramStatuses = [:]
                agentRuntimeSnapshots = [:]
                agentRuntimeSyncRestore = [:]
                agentCompletionArrivedUptime = [:]
                typedAgentHookContextIDs = [:]
                agentResumeDescriptors = [:]
                agentResumeContextIDs = [:]
                observedForegroundProcessIDs = [:]
                detectedAgentInstances = [:]
                conversationDiscoveryPending = []
                agentScreenSignatures = [:]
                agentScreenStableTicks = [:]
                agentValidationWorkItems.values.forEach { $0.cancel() }
                agentValidationWorkItems = [:]
                agentTier3TitleIdleWorkItems.values.forEach { $0.cancel() }
                agentTier3TitleIdleWorkItems = [:]
                agentBackgroundPhaseWorkItems.values.forEach { $0.cancel() }
                agentBackgroundPhaseWorkItems = [:]
                pendingBackgroundAgentActivities = [:]
                agentProcessExitSources.values.forEach { $0.source.cancel() }
                agentProcessExitSources = [:]
            }
        }
        if changedKey == nil || changedKey == "sessions.startupMode" {
            let hasResume = surfaceTree.contains {
                $0.runtimeDescriptor != nil || $0.agentResumeDescriptor != nil || $0.sshResumeDescriptor != nil
            }
            let next = Self.canRestoreWindow(
                customCommand: startedWithCustomCommand,
                mode: settings.startupMode,
                hasResumeDescriptor: hasResume
            )
            if restorable != next {
                restorable = next
                window?.isRestorable = next
                if next {
                    window?.restorationClass = TerminalWindowRestoration.self
                    window?.identifier = .init(String(describing: TerminalWindowRestoration.self))
                }
                invalidateRestorableState()
            }
        }
        if changedKey == nil || changedKey == "keyboard.quickInputHeight" {
            let ignoreForeignSettings = (notification.object as? OhMyGhosttySettings)
                .map { $0 !== settings } ?? false
            if !ignoreForeignSettings {
                let storedHeight = workspaceCoordinator.store.presentation(for: workspaceID).quickInputHeight
                if settings.quickInputHeight != storedHeight {
                    workspaceCoordinator.store.quickInputPresentation(for: workspaceID)
                        .setHeight(settings.quickInputHeight)
                }
                quickInputModel.applyConfiguredDockHeight(
                    CGFloat(settings.quickInputHeight),
                    availableHeight: quickInputAvailableHeight(defaultHeight: 720)
                )
            }
        }
        guard supportsSidebar,
              window?.tabGroup?.selectedWindow === window else { return }
        if changedKey == nil ||
            changedKey == "tabs.sidebarVisible" ||
            changedKey == "tabs.sidebarWidth" {
            let presentation = workspaceCoordinator.store.presentation(for: workspaceID)
            tabLayoutState.applySidebarPreferences(
                visible: presentation.sidebarVisible,
                width: CGFloat(presentation.sidebarWidth),
                availableWidth: window?.contentLayoutRect.width ?? 960
            )
        }
        if tabLayoutState.groupingMode != settings.groupingMode ||
            tabLayoutState.orderingMode != settings.orderingMode {
            reconcileTabOrganization(
                grouping: settings.groupingMode,
                ordering: settings.orderingMode
            )
            tabLayoutState.applyPreferences(
                grouping: settings.groupingMode,
                ordering: settings.orderingMode
            )
        }
    }

    @objc private func onMoveTab(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard target == self.focusedSurface else { return }
        guard let window = self.window else { return }

        // Get the move action
        guard let action = notification.userInfo?[Notification.Name.GhosttyMoveTabKey] as? Ghostty.Action.MoveTab else { return }
        guard action.amount != 0 else { return }

        // Determine our current selected index
        guard let tabGroup = window.tabGroup,
              let selectedWindow = workspaceSelectedTabWindow else { return }
        let tabbedWindows = workspaceTabWindows
        guard tabbedWindows.count > 0 else { return }
        guard let selectedIndex = tabbedWindows.firstIndex(where: { $0 == selectedWindow }) else { return }

        // Determine the final index we want to insert our tab
        let finalIndex: Int
        if action.amount < 0 {
            finalIndex = selectedIndex - min(selectedIndex, -action.amount)
        } else {
            let remaining: Int = tabbedWindows.count - 1 - selectedIndex
            finalIndex = selectedIndex + min(remaining, action.amount)
        }

        // If our index is the same we do nothing
        guard finalIndex != selectedIndex else { return }

        if supportsSidebar || workspaceCoordinator.usesRetainedNativeTabs(in: windowSessionID) {
            let insertionIndex = finalIndex > selectedIndex ? finalIndex + 1 : finalIndex
            _ = reorderTab(self, toInsertionIndex: insertionIndex)
            return
        }

        // Get our target window
        let targetWindow = tabbedWindows[finalIndex]

        // Moving tabs on macOS 26 RC causes very nasty visual glitches in the titlebar tabs.
        // I believe this is due to messed up constraints for our hacky tab bar. I'd like to
        // find a better workaround. For now, this improves things dramatically.
        //
        // Reproduction: titlebar tabs, create two tabs, "move tab left"
        if #available(macOS 26, *) {
            if window is TitlebarTabsTahoeTerminalWindow {
                // Move the tabs we pass over to the other side of our tab
                // instead of moving our tab: removing the selected tab makes
                // AppKit briefly show a neighbor.
                if action.amount < 0 {
                    for passed in tabbedWindows[finalIndex..<selectedIndex].reversed() {
                        tabGroup.removeWindow(passed)
                        selectedWindow.addTabbedWindowSafely(passed, ordered: .above)
                    }
                } else {
                    for passed in tabbedWindows[(selectedIndex + 1)...finalIndex] {
                        tabGroup.removeWindow(passed)
                        selectedWindow.addTabbedWindowSafely(passed, ordered: .below)
                    }
                }

                return
            }
        }

        // Begin a group of window operations to minimize visual updates
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0

        // Remove and re-add the window in the correct position
        tabGroup.removeWindow(selectedWindow)
        targetWindow.addTabbedWindowSafely(selectedWindow, ordered: action.amount < 0 ? .below : .above)

        // Ensure our window remains selected
        selectedWindow.makeKey()

        NSAnimationContext.endGrouping()
    }

    @objc private func onGotoTab(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard target == self.focusedSurface else { return }
        guard let window = self.window else { return }

        // Get the tab index from the notification
        guard let tabEnumAny = notification.userInfo?[Ghostty.Notification.GotoTabKey] else { return }
        guard let tabEnum = tabEnumAny as? ghostty_action_goto_tab_e else { return }
        let tabIndex: Int32 = tabEnum.rawValue
        if workspaceCoordinator.hasNonNativeFullscreen(in: windowSessionID) {
            let tabs = tabsInShortcutOrder(tabControllers)
            guard !tabs.isEmpty, let selected = tabs.firstIndex(where: { $0 === self }) else { return }
            let index: Int
            switch tabIndex {
            case GHOSTTY_GOTO_TAB_PREVIOUS.rawValue: index = (selected + tabs.count - 1) % tabs.count
            case GHOSTTY_GOTO_TAB_NEXT.rawValue: index = (selected + 1) % tabs.count
            case GHOSTTY_GOTO_TAB_LAST.rawValue: index = tabs.count - 1
            default:
                guard tabIndex > 0 else { return }
                index = min(Int(tabIndex - 1), tabs.count - 1)
            }
            _ = workspaceCoordinator.selectNonNativeTab(tabs[index])
            return
        }

        guard let tabGroup = window.tabGroup else { return }
        // While the inbox is shown, numbers, last, next and previous all
        // count its rows.
        let tabbedWindows = tabWindowsInShortcutOrder(workspaceTabWindows)
        guard !tabbedWindows.isEmpty else { return }

        // This will be the index we want to actual go to
        let finalIndex: Int

        // An index that is invalid is used to signal some special values.
        if tabIndex <= 0 {
            guard let selectedWindow = workspaceSelectedTabWindow else { return }
            guard let selectedIndex = tabbedWindows.firstIndex(where: { $0 == selectedWindow }) else { return }

            if tabIndex == GHOSTTY_GOTO_TAB_PREVIOUS.rawValue {
                if selectedIndex == 0 {
                    finalIndex = tabbedWindows.count - 1
                } else {
                    finalIndex = selectedIndex - 1
                }
            } else if tabIndex == GHOSTTY_GOTO_TAB_NEXT.rawValue {
                if selectedIndex == tabbedWindows.count - 1 {
                    finalIndex = 0
                } else {
                    finalIndex = selectedIndex + 1
                }
            } else if tabIndex == GHOSTTY_GOTO_TAB_LAST.rawValue {
                finalIndex = tabbedWindows.count - 1
            } else {
                return
            }
        } else {
            // The configured value is 1-indexed.
            guard tabIndex >= 1 else { return }

            // If our index is outside our boundary then we use the max
            finalIndex = min(Int(tabIndex - 1), tabbedWindows.count - 1)
        }

        guard finalIndex >= 0 else { return }
        let targetWindow = tabbedWindows[finalIndex]
        if tabLayout == .vertical, let target = targetWindow.windowController as? TerminalController {
            selectVerticalTab(target)
            return
        }
        tabGroup.selectedWindow = targetWindow
        (targetWindow.windowController as? TerminalController)?.markTabActivated()
        targetWindow.makeKeyAndOrderFront(nil)
        Self.refreshTabs(in: tabGroup)
    }

    @discardableResult
    static func selectTab(digit: Int, in window: NSWindow?) -> Bool {
        guard let controller = window?.windowController as? TerminalController else { return false }
        if controller.workspaceCoordinator.hasNonNativeFullscreen(in: controller.windowSessionID) {
            let tabs = controller.tabsInShortcutOrder(controller.tabControllers)
            let index = digit == 9 ? tabs.count - 1 : digit - 1
            guard tabs.indices.contains(index) else { return false }
            return controller.workspaceCoordinator.selectNonNativeTab(tabs[index])
        }
        guard let tabGroup = window?.tabGroup else { return false }
        let tabbedWindows = controller.tabWindowsInShortcutOrder(controller.workspaceTabWindows)
        guard tabbedWindows.count > 1 else { return false }
        let targetIndex = digit == 9 ? (tabbedWindows.count - 1) : (digit - 1)
        guard targetIndex >= 0, targetIndex < tabbedWindows.count else { return false }
        let targetWindow = tabbedWindows[targetIndex]
        guard let target = targetWindow.windowController as? TerminalController,
              target.workspaceID == controller.workspaceID else { return false }
        if target.tabLayout == .vertical {
            target.selectVerticalTab(target)
            return true
        }
        tabGroup.selectedWindow = targetWindow
        (targetWindow.windowController as? TerminalController)?.markTabActivated()
        targetWindow.makeKeyAndOrderFront(nil)
        Self.refreshTabs(in: tabGroup)
        return true
    }

    @objc private func onCloseTab(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard surfaceTree.contains(target) else { return }
        closeTab(self)
    }

    @objc private func onCloseOtherTabs(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard surfaceTree.contains(target) else { return }
        closeOtherTabs(self)
    }

    @objc private func onCloseTabsOnTheRight(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard surfaceTree.contains(target) else { return }
        closeTabsOnTheRight(self)
    }

    @objc private func onCloseWindow(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard surfaceTree.contains(target) else { return }
        closeWindow(self)
    }

    @objc private func onResetWindowSize(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard surfaceTree.contains(target) else { return }
        returnToDefaultSize(nil)
    }

    @objc private func onToggleFullscreen(notification: SwiftUI.Notification) {
        guard let target = notification.object as? Ghostty.SurfaceView else { return }
        guard target == self.focusedSurface else { return }

        // Get the fullscreen mode we want to toggle
        let fullscreenMode: FullscreenMode
        if let any = notification.userInfo?[Ghostty.Notification.FullscreenModeKey],
           let mode = any as? FullscreenMode {
            fullscreenMode = mode
        } else {
            Ghostty.logger.warning("no fullscreen mode specified or invalid mode, doing nothing")
            return
        }

        toggleFullscreen(mode: fullscreenMode)
    }

    struct DerivedConfig {
        let backgroundColor: Color
        let macosWindowButtons: Ghostty.MacOSWindowButtons
        let macosTitlebarStyle: Ghostty.Config.MacOSTitlebarStyle
        let maximize: Bool
        let windowPositionX: Int16?
        let windowPositionY: Int16?

        init() {
            self.backgroundColor = Color(NSColor.windowBackgroundColor)
            self.macosWindowButtons = .visible
            self.macosTitlebarStyle = .default
            self.maximize = false
            self.windowPositionX = nil
            self.windowPositionY = nil
        }

        init(_ config: Ghostty.Config) {
            self.backgroundColor = config.backgroundColor
            self.macosWindowButtons = config.macosWindowButtons
            self.macosTitlebarStyle = config.macosTitlebarStyle
            self.maximize = config.maximize
            self.windowPositionX = config.windowPositionX
            self.windowPositionY = config.windowPositionY
        }
    }
}

private nonisolated(unsafe) var verticalTabLayoutStateAssociationKey: UInt8 = 0

extension NSWindowTabGroup {
    @MainActor
    func setGhosttyTerminalShellLayoutState(
        _ state: VerticalTabWindowLayoutState
    ) {
        state.nativeTabGroup = self
        objc_setAssociatedObject(
            self,
            &verticalTabLayoutStateAssociationKey,
            state,
            .OBJC_ASSOCIATION_RETAIN_NONATOMIC
        )
    }

    @MainActor
    var ghosttyTerminalShellLayoutState: VerticalTabWindowLayoutState {
        if let state = objc_getAssociatedObject(
            self,
            &verticalTabLayoutStateAssociationKey
        ) as? VerticalTabWindowLayoutState {
            return state
        }

        let existing = windows
            .compactMap { $0.windowController as? TerminalController }
            .first?.tabLayoutState
        let state: VerticalTabWindowLayoutState
        if let existing {
            if let owner = existing.nativeTabGroup, owner !== self {
                state = existing.detachedCopy()
            } else {
                state = existing
            }
        } else {
            state = VerticalTabWindowLayoutState(
                isSidebarVisible: OhMyGhosttySettings.shared.tabLayout == .vertical &&
                    OhMyGhosttySettings.shared.sidebarVisible,
                isInspectorVisible: false
            )
        }
        setGhosttyTerminalShellLayoutState(state)
        return state
    }

    /// Compatibility name for vertical-tab call sites and tests.
    @MainActor
    var ghosttyVerticalTabLayoutState: VerticalTabWindowLayoutState {
        ghosttyTerminalShellLayoutState
    }
}

// MARK: NSMenuItemValidation

extension TerminalController {
    override func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(closeTabsOnTheRight):
            guard let window, window.tabGroup != nil else { return false }
            let activeWindows = workspaceTabWindows
            guard let currentIndex = activeWindows.firstIndex(of: window) else { return false }
            return activeWindows.indices.contains { $0 > currentIndex }

        case #selector(returnToDefaultSize):
            guard let window else { return false }

            // Native fullscreen windows can't revert to default size.
            if window.styleMask.contains(.fullScreen) {
                return false
            }

            // If we're fullscreen at all then we can't change size
            if fullscreenStyle?.isFullscreen ?? false {
                return false
            }

            // If our window is already the default size or we don't have a
            // default size, then disable.
            return defaultSize?.isChanged(for: window) ?? false

        default:
            return super.validateMenuItem(item)
        }
    }
}

// MARK: Default Size

extension TerminalController {
    /// The possible default sizes for a terminal. The size can't purely be known as a
    /// window frame because if we set `window-width/height` then it is based
    /// on content size.
    enum DefaultSize {
        /// A frame, set with `window.setFrame`
        case frame(NSRect)

        /// A content size, set with `window.setContentSize`
        case contentIntrinsicSize

        func isChanged(for window: NSWindow) -> Bool {
            switch self {
            case .frame(let rect):
                return window.frame != rect
            case .contentIntrinsicSize:
                guard let view = window.contentView else {
                    return false
                }

                return view.frame.size != view.intrinsicContentSize
            }
        }

        func apply(to window: NSWindow) {
            switch self {
            case .frame(let rect):
                window.setFrame(rect, display: true)
            case .contentIntrinsicSize:
                guard let size = window.contentView?.intrinsicContentSize else {
                    return
                }

                window.setContentSize(size)
                window.constrainToScreen()
            }
        }
    }

    private var defaultSize: DefaultSize? {
        if derivedConfig.maximize, let screen = window?.screen ?? NSScreen.main {
            // Maximize takes priority, we take up the full screen we're on.
            return .frame(screen.visibleFrame)
        } else if focusedSurface?.initialSize != nil {
            // Initial size as requested by the configuration (e.g. `window-width`)
            // takes next priority.
            return .contentIntrinsicSize
        } else {
            return nil
        }
    }
}
