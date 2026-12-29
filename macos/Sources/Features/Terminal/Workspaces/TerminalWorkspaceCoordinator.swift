import AppKit
import Combine
import GhosttyKit
import OSLog

@MainActor
enum TerminalWorkspacePresentation {
    private static var depth = 0
    static var isChanging: Bool { depth > 0 }
    static func begin() { depth += 1 }
    static func end() { precondition(depth > 0); depth -= 1 }
}

/// Owns commands and the live registry. All ownership/order lives in store's
/// committed graph; Controller fields and native groups are adapter projections.
@MainActor
final class TerminalWorkspaceCoordinator: ObservableObject {
    static let shared = TerminalWorkspaceCoordinator()
    private static let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "oh-my-ghostty",
        category: "workspaces"
    )
    @Published private(set) var revision = 0
    @Published private(set) var operationError: String?
    private var registry: [UUID: Weak<TerminalController>] = [:]
    private var retainedParked: [UUID: TerminalController] = [:]
    private var draft: TerminalWorkspaceState?
    private var restoring = true
    private var quitting = false
    private(set) var isTerminating = false
    private var applying = false
    private var deferredSwitches: [UUID: UUID] = [:]
    private var scheduledSwitches = Set<UUID>()
    private struct SwitchDismissal {
        let token: UUID
        let source: UUID
    }
    private var switchDismissals: [UUID: SwitchDismissal] = [:]
    enum SwitchOutcome: Equatable { case committed, superseded, failed }
    private var deferredSwitchCompletions: [UUID: (SwitchOutcome) -> Void] = [:]
    private var deferredTabLayouts: [UUID: Ghostty.Config.MacOSTabLayout] = [:]
    let store: TerminalWorkspaceStore
    let native: TerminalWorkspaceNativeAdapter
    private var suppliedSessions: TerminalWorkspaceSessionStore?
    private let usesSharedSessions: Bool
    var sessions: TerminalWorkspaceSessionStore {
        if let suppliedSessions { return suppliedSessions }
        if usesSharedSessions { return .shared }
        let isolated = TerminalWorkspaceSessionStore(testing: false, workspaces: store)
        isolated.coordinator = self
        suppliedSessions = isolated
        return isolated
    }
    var isChanging: Bool { applying }
    var parked: [UUID: TerminalController] { retainedParked }
    var liveControllers: [TerminalController] {
        registry.values.compactMap(\.value).filter(\.isAvailableForWorkspace)
    }

    init(store: TerminalWorkspaceStore? = nil, sessions: TerminalWorkspaceSessionStore? = nil,
         native: TerminalWorkspaceNativeAdapter? = nil) {
        self.usesSharedSessions = store == nil && sessions == nil
        self.store = store ?? .shared
        self.suppliedSessions = sessions
        self.native = native ?? TerminalWorkspaceNativeAdapter()
        sessions?.coordinator = self
        self.native.transitionCompleted = { [weak self] host in
            guard let self, !self.isTerminating else { return }
            self.scheduleWorkspaceSwitch(in: host)
            if let mode = self.deferredTabLayouts.removeValue(forKey: host),
               let source = self.liveControllers.first(where: { $0.windowSessionID == host }) {
                self.requestTabLayout(mode, from: source)
            }
            for controller in self.liveControllers where controller.windowSessionID == host &&
                !controller.workspacePresentationIsParked { controller.finishWorkspacePresentation() }
            self.savePresentation()
        }
    }

    func useSessions(_ sessions: TerminalWorkspaceSessionStore) {
        suppliedSessions = sessions
        sessions.coordinator = self
    }

    func requestTabLayout(_ mode: Ghostty.Config.MacOSTabLayout, from source: TerminalController) {
        let host = source.windowSessionID
        guard source.isAvailableForWorkspace, !quitting else { return }
        if applying || native.transitioningWindows.contains(host) {
            deferredTabLayouts[host] = mode
            return
        }
        deferredTabLayouts.removeValue(forKey: host)
        let members = liveControllers.filter { $0.windowSessionID == host }
        guard members.contains(where: { $0.tabLayout != mode }) else {
            store.transaction { $0.windows?[host]?.tabLayout = mode.rawValue }
            sessions.capture()
            return
        }
        NSDisableScreenUpdates()
        defer { NSEnableScreenUpdates() }
        for member in members where member.workspaceSwitcherIsPresented { member.workspacePopover.close() }
        guard perform(hosts: [host], focus: source, change: { state in
            state.windows?[host]?.tabLayout = mode.rawValue
            return true
        }) else {
            return
        }
        var states = Set<ObjectIdentifier>()
        for member in members {
            if member.tabLayout == .vertical, states.insert(ObjectIdentifier(member.tabLayoutState)).inserted {
                member.tabLayoutState.setSidebarVisible(true)
            }
            (member.window as? TerminalWindow)?.installOMGTabChrome(controller: member)
            member.window?.contentView?.needsLayout = true
            member.window?.invalidateRestorableState()
        }
        source.finishWorkspacePresentation()
        sessions.capture()
    }

    func tabLayout(in host: UUID, fallback: Ghostty.Config.MacOSTabLayout) -> Ghostty.Config.MacOSTabLayout {
        store.snapshot.windows?[host]?.tabLayout.flatMap(Ghostty.Config.MacOSTabLayout.init(rawValue:)) ?? fallback
    }

    func usesRetainedNativeTabs(in host: UUID) -> Bool {
        native.retainedVerticalHosts.contains(host)
    }

    func nativeTabbingIdentifier(for controller: TerminalController) -> String {
        let host = "omg.window.\(controller.windowSessionID)"
        return usesRetainedNativeTabs(in: controller.windowSessionID)
            ? host : "\(host).workspace.\(controller.workspaceID)"
    }

    /// Window close and borderless mode need an actual per-workspace native
    /// group. Isolate only at these boundaries, not on every workspace switch.
    @discardableResult
    func isolateWorkspaceTabs(from controller: TerminalController) -> Bool {
        guard usesRetainedNativeTabs(in: controller.windowSessionID) else { return true }
        return perform(hosts: [controller.windowSessionID], focus: controller, retainVerticalTabs: false) { _ in true }
    }

    func controllers(in id: UUID) -> [TerminalController] {
        orderedControllers(state: store.snapshot).filter { store.snapshot.owner(of: $0.tabSessionID)?.workspace == id }
    }

    func register(_ controller: TerminalController) {
        registry[controller.tabSessionID] = Weak(controller)
        sessions.didRegister(controller)
        let owner = TerminalWorkspaceState.Owner(window: controller.windowSessionID,
            workspace: controller.workspaceID, group: controller.workspaceGroupID)
        if draft != nil {
            if draft?.owner(of: controller.tabSessionID) == nil { draft?.register(controller.tabSessionID, owner: owner) }
        } else {
            store.transaction {
                let newHost = $0.windows?[owner.window] == nil
                if $0.owner(of: controller.tabSessionID) == nil { $0.register(controller.tabSessionID, owner: owner) }
                if newHost, OhMyGhosttySettings.shared.rememberSidebarWidth,
                   let seed = $0.presentations?[owner.workspace]?.sidebarWidth {
                    $0.windows?[owner.window]?.sidebarWidth = .resized(seed)
                }
                if $0.windows?[owner.window]?.tabLayout == nil {
                    $0.windows?[owner.window]?.tabLayout = controller.tabLayout.rawValue
                }
            }
        }
    }

    /// Used by migration/tests to explicitly transfer a host object to a runtime.
    /// Normal controllers receive their runtime at construction.
    func adopt(_ controller: TerminalController) {
        guard controller.workspaceCoordinator !== self else { return }
        controller.workspaceCoordinator.registry.removeValue(forKey: controller.tabSessionID)
        controller.workspaceCoordinator.retainedParked.removeValue(forKey: controller.tabSessionID)
        controller.workspaceCoordinator = self
        register(controller)
        controller.tabLayoutState.bindWorkspace(controller.workspaceID, store: store, window: controller.windowSessionID)
    }

    /// The incoming window is built before catalog commit. Presentation must
    /// resolve against that same transaction, never substitute the default label.
    func presentationWorkspace(_ id: UUID) -> TerminalWorkspace? {
        (draft ?? store.snapshot).workspaces.first { $0.id == id }
    }

    func workspaceID(for tab: UUID, inheriting parent: UUID?) -> UUID {
        let state = draft ?? store.snapshot
        let id = state.membership[tab] ?? parent ?? state.defaultID
        return state.workspaces.contains { $0.id == id } ? id : state.defaultID
    }

    func previousWorkspaceID(in controller: TerminalController) -> UUID? {
        store.snapshot.windows?[controller.windowSessionID]?.previousWorkspace
    }

    /// Native user joins/detaches/reorders enter the model only at this boundary.
    /// A command's temporary mixed native group can never become authoritative.
    func reconcileNativeGroup(_ members: [TerminalController]) {
        guard !(restoring && sessions.ownsRestoration), !quitting, !applying,
              !TerminalWorkspacePresentation.isChanging, let first = members.first,
              members.allSatisfy({ $0.workspaceCoordinator === self && !$0.workspacePresentationIsParked }),
              !native.nonNativeProjectionWindows.contains(first.windowSessionID),
              !hasNonNativeFullscreen(in: first.windowSessionID) else { return }
        let nativeGroup = first.window?.tabGroup
        let anchor = members.first { $0.tabLayoutState.nativeTabGroup === nativeGroup } ?? first
        if members.count == 1, anchor.workspaceTabAttachmentIsPending { return }
        var host = anchor.windowSessionID
        var groupID = anchor.workspaceGroupID
        let orderedIDs = members.map(\.tabSessionID)
        let ids = Set(orderedIDs)
        if let old = anchor.tabLayoutState.nativeTabGroup, old !== nativeGroup,
           old.windows.contains(where: {
               guard let other = $0.windowController as? TerminalController else { return false }
               return other.isAvailableForWorkspace && !other.workspacePresentationIsParked &&
                   other.workspaceGroupID == groupID && !ids.contains(other.tabSessionID)
           }) {
            host = UUID()
            groupID = UUID()
        }
        // A singleton may lose its old AppKit association before refresh runs.
        // The committed group still provides the split boundary in that case.
        if !restoring, members.count == 1, !anchor.workspaceTabAttachmentIsPending,
           let owner = store.snapshot.owner(of: anchor.tabSessionID),
           let original = store.group(window: owner.window, workspace: owner.workspace),
           original.tabs.contains(where: { id in
               guard id != anchor.tabSessionID, let sibling = registry[id]?.value else { return false }
               return sibling.isAvailableForWorkspace && !sibling.workspacePresentationIsParked &&
                   sibling.window?.tabGroup !== nativeGroup
           }) {
            host = UUID()
            groupID = UUID()
        }
        let selected = (nativeGroup?.selectedWindow?.windowController as? TerminalController)?.tabSessionID
        store.transaction { state in
            let detached = state.windows?[host] == nil
            let existing = state.windows?[host]?.groups[anchor.workspaceID]
            let registered = existing?.id == groupID ? Set(existing?.tabs ?? []) : []
            for id in orderedIDs where !registered.contains(id) {
                state.register(id, owner: .init(window: host, workspace: anchor.workspaceID, group: groupID))
            }
            var group = state.windows?[host]?.groups[anchor.workspaceID] ?? .init(id: groupID)
            // Suspended records stay restorable, but are not part of the live
            // native order. Preserve them behind live members until restored.
            let suspended = group.tabs.filter { !ids.contains($0) && registry[$0]?.value?.isAvailableForWorkspace != true }
            group.tabs = orderedIDs + suspended
            group.selected = selected.flatMap { group.tabs.contains($0) ? $0 : nil } ?? group.selected ?? group.tabs.first
            group.scrollOffset = anchor.tabLayoutState.sidebarHost.scrollOffset ?? group.scrollOffset
            state.windows?[host]?.groups[anchor.workspaceID] = group
            if detached, OhMyGhosttySettings.shared.rememberSidebarWidth {
                state.windows?[host]?.sidebarWidth = .resized(Double(anchor.tabLayoutState.committedSidebarWidth))
            }
            state.updateLegacyPresentation()
        }
        projectIdentities(store.snapshot, controllers: members)
        let mode = tabLayout(in: host, fallback: anchor.tabLayout)
        for member in members where member.tabLayout != mode {
            member.adoptTabLayout(mode)
            (member.window as? TerminalWindow)?.installOMGTabChrome(controller: member)
        }
    }

    func didActivate(_ controller: TerminalController) {
        guard !applying, !restoring, !quitting, !TerminalWorkspacePresentation.isChanging,
              controller.isAvailableForWorkspace,
              controller.window?.isVisible == true else { return }
        if usesRetainedNativeTabs(in: controller.windowSessionID),
           controller.window?.tabGroup?.selectedWindow !== controller.window { return }
        // Native focus notifications from the outgoing fullscreen stack are
        // observations, not a newer command than a queued picker/key request.
        guard deferredSwitches[controller.windowSessionID] == nil else { return }
        if store.snapshot.isParked(controller.tabSessionID) {
            _ = perform(hosts: [controller.windowSessionID], focus: controller) { state in
                state.select(controller.workspaceID, in: controller.windowSessionID)
                state.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
                return true
            }
            return
        }
        if hasNonNativeFullscreen(in: controller.windowSessionID),
           store.group(window: controller.windowSessionID, workspace: controller.workspaceID)?.selected != controller.tabSessionID {
            _ = selectNonNativeTab(controller)
            return
        }
        let members = nativeMembers(controller)
        reconcileNativeGroup(members)
        store.transaction { state in
            state.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
            state.select(controller.workspaceID, in: controller.windowSessionID)
        }
        savePresentation()
    }

    func didClose(_ controller: TerminalController) {
        if isTerminating {
            // The checkpoint was committed before teardown; release retained
            // parked controllers without publishing another workspace state.
            registry.removeValue(forKey: controller.tabSessionID)
            retainedParked.removeValue(forKey: controller.tabSessionID)
            return
        }
        guard !quitting else { return }
        let host = controller.windowSessionID
        if switchDismissals[host]?.source == controller.tabSessionID { cancelWorkspaceSwitch(in: host) }
        guard !applying else { return }
        registry.removeValue(forKey: controller.tabSessionID)
        retainedParked.removeValue(forKey: controller.tabSessionID)
        let hostClosed = !liveControllers.contains { $0.windowSessionID == host && !$0.workspacePresentationIsParked }
        if hostClosed {
            cancelWorkspaceSwitch(in: host)
            deferredTabLayouts.removeValue(forKey: host)
        }
        if !liveControllers.contains(where: { $0.windowSessionID == host }) { native.forgetRetainedHost(host) }
        revision &+= 1
        if !restoring { sessions.capture() }
    }

    func forget(_ controller: TerminalController) {
        forget([controller])
    }

    func forget(_ controllers: [TerminalController]) {
        guard !quitting, !controllers.isEmpty else { return }
        sessions.forget(controllers)
        store.transaction { state in
            for controller in controllers {
                state.remove(controller.tabSessionID)
            }
            state.pruneEmptyWindows()
        }
    }

    /// Forgets closed window tabs from the workspace checkpoint only when no
    /// sibling or parked workspaces remain on the same host window. When other
    /// workspaces share the host window, the closing workspace's tabs stay
    /// suspended in the session store so switching back restores them.
    /// Returns `true` when the tabs were forgotten (standalone window close).
    @discardableResult
    func forgetClosedWindowIfStandalone(_ controllers: [TerminalController]) -> Bool {
        guard !quitting, !controllers.isEmpty else { return false }
        let closingIDs = Set(controllers.map(\.tabSessionID))
        let closingObjects = Set(controllers.map(ObjectIdentifier.init))
        let state = store.snapshot
        let standalone = controllers.filter { controller in
            let host = controller.windowSessionID
            let hasOtherSavedTabs = state.windows?[host]?.groups.values.contains { group in
                group.tabs.contains { !closingIDs.contains($0) }
            } ?? false
            if hasOtherSavedTabs { return false }
            let hasOtherLiveControllers = liveControllers.contains { other in
                other.windowSessionID == host
                    && !closingObjects.contains(ObjectIdentifier(other))
                    && !closingIDs.contains(other.tabSessionID)
            }
            return !hasOtherLiveControllers
        }
        guard !standalone.isEmpty else { return false }
        forget(standalone)
        return true
    }

    func recordLastWorkingDirectory(for controller: TerminalController) {
        guard let directory = resolvedLocalWorkingDirectory(for: controller) else { return }
        recordLastWorkingDirectory(directory, for: controller.workspaceID)
    }

    func recordLastWorkingDirectory(_ directory: String?, for workspaceID: UUID) {
        guard let valid = SessionRuntimeDescriptor.validWorkingDirectory(directory) else { return }
        if draft != nil {
            if let index = draft?.workspaces.firstIndex(where: { $0.id == workspaceID }),
               draft?.workspaces[index].lastWorkingDirectory != valid {
                draft?.workspaces[index].lastWorkingDirectory = valid
            }
            return
        }
        store.transaction { state in
            guard let index = state.workspaces.firstIndex(where: { $0.id == workspaceID }),
                  state.workspaces[index].lastWorkingDirectory != valid else { return }
            state.workspaces[index].lastWorkingDirectory = valid
        }
    }

    private func resolvedLocalWorkingDirectory(for controller: TerminalController) -> String? {
        guard let pane = controller.focusedSurface ?? controller.surfaceTree.first else { return nil }
        let isLocalPane = pane.runtimeInlineSession == nil && pane.runtimeDescriptor?.isLocal != false
        if isLocalPane,
           let pwd = SessionRuntimeDescriptor.validWorkingDirectory(pane.pwd) {
            return pwd
        }
        if let context = controller.paneSessionContext(for: pane),
           let localDir = SessionRuntimeDescriptor.validWorkingDirectory(context.local.workingDirectory) {
            return localDir
        }
        return SessionRuntimeDescriptor.validWorkingDirectory(
            pane.runtimeInlineSession?.descriptor.launchWorkingDirectory
                ?? pane.runtimeDescriptor?.launchWorkingDirectory
        )
    }

    /// Restores one or more tabs from an undo operation inside a single atomic
    /// workspace transaction so native tab attachment, shared `tabLayoutState`,
    /// and workspace switching (e.g. returning to a workspace emptied on close)
    /// happen without detached windows or presentation flashes.
    @discardableResult
    func restoreUndoneTabs(
        host: UUID,
        targetWorkspaceID: UUID,
        tabIndices: [Int?],
        selectingIndex: Int? = nil,
        makeControllers: () -> [TerminalController]
    ) -> [TerminalController]? {
        guard !quitting, !isTerminating, !applying,
              !native.transitioningWindows.contains(host) else { return nil }
        let existingVisible = liveControllers.filter {
            $0.windowSessionID == host && !$0.workspacePresentationIsParked
        }
        if let anchor = existingVisible.first {
            reconcileNativeGroup(nativeMembers(anchor))
        }
        var created: [TerminalController] = []
        var selectedController: TerminalController?
        let resolvedWorkspace = store.snapshot.workspaces.contains(where: { $0.id == targetWorkspaceID })
            ? targetWorkspaceID
            : (store.snapshot.windows?[host]?.currentWorkspace ?? store.defaultID)
        let succeeded = perform(
            hosts: [host],
            focus: existingVisible.first,
            desiredFocus: { selectedController ?? created.last },
            change: { state in
                created = makeControllers()
                guard !created.isEmpty else { return false }
                state = self.draft ?? state
                let wsID = state.workspaces.contains(where: { $0.id == resolvedWorkspace })
                    ? resolvedWorkspace : state.defaultID
                let groupID = state.windows?[host]?.groups[wsID]?.id
                    ?? created.first?.workspaceGroupID ?? UUID()
                for (offset, controller) in created.enumerated() {
                    let tabIndex = offset < tabIndices.count ? tabIndices[offset] : nil
                    state.insert(
                        controller.tabSessionID,
                        owner: .init(window: host, workspace: wsID, group: groupID),
                        at: tabIndex
                    )
                }
                let chosen = selectingIndex.flatMap {
                    created.indices.contains($0) ? created[$0] : nil
                } ?? created.last
                selectedController = chosen
                state.windows?[host]?.groups[wsID]?.selected = chosen?.tabSessionID
                state.select(wsID, in: host)
                return true
            }
        )
        return succeeded ? created : nil
    }

    func handle(_ event: NSEvent, in controller: TerminalController) -> Bool {
        guard controller.window?.attachedSheet == nil,
              (controller.window?.firstResponder as? NSTextView)?.hasMarkedText() != true else { return false }
        for slot in 0...min(9, store.workspaces.count) {
            guard let shortcut = OMGKeyboardShortcut(storageValue: store.shortcut(slot: slot)), shortcut.matches(event) else { continue }
            if slot == 0 { controller.workspaceSwitcherIsPresented.toggle() } else {
                requestWorkspaceSwitch(to: store.workspaces[slot - 1].id, from: controller) { _ in }
            }
            return true
        }
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if event.type == .keyDown, modifiers == [.control, .command],
           event.keyCode == 123 || event.keyCode == 124 {
            let current = deferredSwitches[controller.windowSessionID] ?? controller.workspaceID
            if let index = store.workspaces.firstIndex(where: { $0.id == current }) {
                let next = index + (event.keyCode == 123 ? -1 : 1)
                if store.workspaces.indices.contains(next) {
                    requestWorkspaceSwitch(to: store.workspaces[next].id, from: controller) { _ in }
                }
            }
            return true
        }
        return false
    }

    @discardableResult
    func createWorkspace(name: String, symbol: String, color: String, from source: TerminalController) -> TerminalController? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 40, store.workspaces.count < 100,
              TerminalWorkspace.symbols.contains(symbol), TerminalWorkspace.colors.contains(color) else {
            operationError = WorkspaceL10n.text("Enter a name of up to 40 characters; at most 100 workspaces are supported.",
                "请输入不超过 40 个字符的名称；最多支持 100 个工作区。")
            return nil
        }
        let workspace = TerminalWorkspace(id: UUID(), name: name, symbol: symbol, color: color)
        return switchWorkspace(to: workspace.id, from: source, creating: workspace)
    }

    @discardableResult
    func switchWorkspace(to id: UUID, from source: TerminalController) -> TerminalController? {
        switchWorkspace(to: id, from: source, creating: nil)
    }

    /// Resolves the best remaining non-empty workspace in the same host window
    /// when `controller` is closing the final tab of its workspace.
    /// Prefers `previousWorkspace`, then the nearest workspace to the left,
    /// then the nearest workspace to the right.
    func fallbackWorkspaceID(closingLastTabOf controller: TerminalController) -> UUID? {
        let state = store.snapshot
        let host = controller.windowSessionID
        let currentID = controller.workspaceID
        let closingTabID = controller.tabSessionID
        let groups = state.windows?[host]?.groups ?? [:]

        func hasRemainingTabs(_ workspaceID: UUID) -> Bool {
            guard workspaceID != currentID,
                  state.workspaces.contains(where: { $0.id == workspaceID }) else { return false }
            if groups[workspaceID]?.tabs.contains(where: { $0 != closingTabID }) == true {
                return true
            }
            return liveControllers.contains {
                $0.windowSessionID == host
                    && $0.workspaceID == workspaceID
                    && $0.tabSessionID != closingTabID
            }
        }

        if let previous = state.windows?[host]?.previousWorkspace,
           hasRemainingTabs(previous) {
            return previous
        }
        if let currentIndex = state.workspaces.firstIndex(where: { $0.id == currentID }) {
            if currentIndex > 0 {
                for index in stride(from: currentIndex - 1, through: 0, by: -1) {
                    let candidate = state.workspaces[index].id
                    if hasRemainingTabs(candidate) { return candidate }
                }
            }
            if currentIndex + 1 < state.workspaces.count {
                for index in (currentIndex + 1)..<state.workspaces.count {
                    let candidate = state.workspaces[index].id
                    if hasRemainingTabs(candidate) { return candidate }
                }
            }
        }
        return state.workspaces.first(where: { hasRemainingTabs($0.id) })?.id
    }

    /// Switches the host window to another non-empty workspace before closing
    /// the last tab of the current workspace so the host window (and fullscreen
    /// space) stays alive instead of closing and stranding parked workspaces.
    @discardableResult
    func switchToFallbackWorkspaceBeforeClosingLastTab(_ controller: TerminalController) -> TerminalController? {
        guard !quitting, !applying, controller.isAvailableForWorkspace,
              !native.transitioningWindows.contains(controller.windowSessionID),
              let targetID = fallbackWorkspaceID(closingLastTabOf: controller) else {
            return nil
        }
        return switchWorkspace(to: targetID, from: controller)
    }

    /// Management UI waits for the committed result rather than treating a queued request as failure.
    func requestWorkspaceSwitch(to id: UUID, from source: TerminalController,
                                completion: @escaping (SwitchOutcome) -> Void) {
        guard let ready = prepareWorkspaceSwitch(to: id, from: source, completion: completion) else { return }
        source.workspaceSwitcherIsPresented = false
        source.workspacePopover.close(after: ready)
    }

    /// Register the intent before closing the picker. A late popover callback
    /// can release its own request, but cannot replace a newer keyboard intent.
    func prepareWorkspaceSwitch(to id: UUID, from source: TerminalController,
                                completion: @escaping (SwitchOutcome) -> Void) -> (() -> Void)? {
        guard !quitting, source.isAvailableForWorkspace, store.workspaces.contains(where: { $0.id == id }) else {
            completion(.failed)
            return nil
        }
        let host = source.windowSessionID
        let dismissal = UUID()
        let superseded = deferredSwitchCompletions.removeValue(forKey: host)
        deferredSwitches[host] = id
        deferredSwitchCompletions[host] = completion
        switchDismissals[host] = SwitchDismissal(token: dismissal, source: source.tabSessionID)
        operationError = nil
        superseded?(.superseded)
        guard switchDismissals[host]?.token == dismissal else { return nil }
        return { [weak self] in
            guard let self, self.switchDismissals[host]?.token == dismissal else { return }
            self.switchDismissals.removeValue(forKey: host)
            self.scheduleWorkspaceSwitch(in: host)
        }
    }

    private func scheduleWorkspaceSwitch(in host: UUID) {
        guard deferredSwitches[host] != nil, scheduledSwitches.insert(host).inserted else { return }
        // Input delivery and AppKit's nested window callbacks may submit several
        // intents before presentation is safe. Only the latest one is applied.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduledSwitches.remove(host)
            guard !self.quitting, !self.applying, self.switchDismissals[host] == nil,
                  !self.native.transitioningWindows.contains(host),
                  let target = self.deferredSwitches.removeValue(forKey: host) else { return }
            let completion = self.deferredSwitchCompletions.removeValue(forKey: host)
            let record = self.store.snapshot.windows?[host]
            let selected = record?.groups[record?.currentWorkspace ?? self.store.defaultID]?.selected
            // The key event may still name the outgoing tab. Resolve the source
            // from committed host state instead of reactivating that old window.
            let candidates = self.liveControllers.filter { $0.windowSessionID == host }
            guard let source = candidates.first(where: { $0.tabSessionID == selected }) ??
                    candidates.first(where: { !$0.workspacePresentationIsParked }) else {
                completion?(.superseded)
                return
            }
            let destination = self.switchWorkspace(to: target, from: source)
            completion?(destination == nil ? .failed : .committed)
        }
    }

    private func cancelWorkspaceSwitch(in host: UUID) {
        deferredSwitches.removeValue(forKey: host)
        switchDismissals.removeValue(forKey: host)
        deferredSwitchCompletions.removeValue(forKey: host)?(.superseded)
    }

    private func switchWorkspace(to id: UUID, from source: TerminalController,
                                 creating: TerminalWorkspace?) -> TerminalController? {
        guard creating != nil || store.workspaces.contains(where: { $0.id == id }), !quitting, !applying,
              source.isAvailableForWorkspace else {
            operationError = WorkspaceL10n.text("The workspace could not be opened. Try again after the current operation.", "当前无法打开工作区，请等待当前操作完成后重试。")
            return nil
        }
        adopt(source)
        source.workspaceSwitcherIsPresented = false
        source.workspacePopover.close()
        // Every new valid request supersedes the older intent for this host,
        // including "stay here" and requests arriving before a queued drain.
        deferredSwitches.removeValue(forKey: source.windowSessionID)
        switchDismissals.removeValue(forKey: source.windowSessionID)
        deferredSwitchCompletions.removeValue(forKey: source.windowSessionID)?(.superseded)
        if source.workspaceID == id {
            operationError = nil
            return source
        }
        if native.transitioningWindows.contains(source.windowSessionID) {
            if creating == nil { deferredSwitches[source.windowSessionID] = id }
            operationError = WorkspaceL10n.text("The window is changing fullscreen mode. Try again when it finishes.", "窗口正在切换全屏状态，请完成后重试。")
            return nil
        }
        reconcileNativeGroup(nativeMembers(source))
        let host = source.windowSessionID
        var destination: TerminalController?
        let success = perform(hosts: [host], focus: source, desiredFocus: { destination }, change: { state in
            if let creating {
                state.workspaces.append(creating)
                self.draft = state
            }
            let group = state.windows?[host]?.groups[id]
            self.restoreMissing(workspace: id, host: host, app: source.ghostty, parent: source.window)
            state = self.draft ?? state
            let members = self.members(host: host, workspace: id, state: state)
            destination = members.first { $0.tabSessionID == group?.selected } ?? members.first
            if destination == nil {
                destination = TerminalController(source.ghostty,
                    withBaseConfig: self.localShellConfiguration(forEmptyWorkspace: id, from: source),
                    parent: source.window, tabLayout: source.tabLayout,
                    workspaceID: id, windowSessionID: host, workspaceGroupID: group?.id, workspaceCoordinator: self)
                destination?.isBackgroundOpaque = source.isBackgroundOpaque
                _ = destination?.window
                state = self.draft ?? state
            }
            guard let destination, destination.isAvailableForWorkspace else { return false }
            state.windows?[host]?.groups[id]?.selected = destination.tabSessionID
            state.select(id, in: host)
            return true
        })
        return success ? destination : nil
    }

    @discardableResult
    func move(_ controller: TerminalController, to id: UUID, replacingLastTab: Bool = true) -> Bool {
        guard !quitting, !applying, controller.workspaceID != id,
              store.workspaces.contains(where: { $0.id == id }) else { return false }
        adopt(controller)
        recordLastWorkingDirectory(for: controller)
        if !store.snapshot.isParked(controller.tabSessionID) { reconcileNativeGroup(nativeMembers(controller)) }
        let host = controller.windowSessionID
        let sourceWorkspace = controller.workspaceID
        let sourceGroup = controller.workspaceGroupID
        var focus: TerminalController? = liveControllers.first { $0.window?.isKeyWindow == true }
        let moved = perform(hosts: [host], focus: focus, desiredFocus: { focus }, change: { state in
            self.restoreMissing(workspace: id, host: host, app: controller.ghostty, parent: nil)
            state = self.draft ?? state
            guard state.move(controller.tabSessionID, to: id) else { return false }
            self.draft = state
            if state.windows?[host]?.currentWorkspace == sourceWorkspace {
                let remaining = self.members(host: host, workspace: sourceWorkspace, state: state)
                if remaining.isEmpty && replacingLastTab {
                    let replacement = TerminalController(controller.ghostty, withBaseConfig: self.localShellConfiguration(from: controller),
                        parent: controller.window, tabLayout: controller.tabLayout, workspaceID: sourceWorkspace, windowSessionID: host,
                        workspaceGroupID: sourceGroup, workspaceCoordinator: self)
                    _ = replacement.window
                    state = self.draft ?? state
                    focus = replacement
                } else { focus = remaining.first }
            }
            return true
        })
        if moved {
            controller.noteWorkspaceMove()
            sessions.capture()
        }
        Self.logger.notice(
            "workspace.move tab=\(controller.tabSessionID.uuidString, privacy: .public) from=\(sourceWorkspace.uuidString, privacy: .public) to=\(id.uuidString, privacy: .public) host=\(host.uuidString, privacy: .public) succeeded=\(moved, privacy: .public) parked=\(controller.workspacePresentationIsParked, privacy: .public) error=\(self.operationError ?? "none", privacy: .public)"
        )
        return moved
    }

    @discardableResult
    func deleteWorkspace(_ id: UUID, from source: TerminalController? = nil) -> Bool {
        let focus = source ?? liveControllers.first { $0.window?.isKeyWindow == true }
        let current = focus?.workspaceID
        guard !quitting, !applying, store.workspaces.count > 1,
              store.workspaces.contains(where: { $0.id == id }) else { return false }
        guard current != id else {
            operationError = WorkspaceL10n.text("Switch to another workspace before deleting this one.", "请先切换到其他工作区，再删除此工作区。")
            return false
        }
        let fallback = current ?? store.workspaces.first(where: { $0.id != id })!.id
        let hosts = Set((store.snapshot.windows ?? [:]).filter { $0.value.groups[id] != nil }.map(\.key))
        return perform(hosts: hosts, focus: focus) { state in state.deleteWorkspace(id, movingTo: fallback) }
    }

    /// Build the entire next graph before touching native ownership. Every host
    /// affected by delete/move is preflighted before the first native mutation.
    private func perform(hosts: Set<UUID>, focus: TerminalController?,
                         desiredFocus: (() -> TerminalController?)? = nil,
                         retainVerticalTabs: Bool = true,
                         change: (inout TerminalWorkspaceState) -> Bool) -> Bool {
        guard !applying else { return false }
        let before = store.snapshot
        let previous = groups(state: before, hosts: hosts)
        let retainedBefore = native.retainedVerticalHosts
        let existing = Set(registry.keys)
        if let error = native.preflightError(previous.flatMap(\.members)) {
            operationError = error
            return false
        }
        applying = true
        draft = before
        let transaction = TerminalWorkspacePresentationTransaction(previous.flatMap(\.members))
        var next = before
        var succeeded = change(&next)
        draft = next
        let proposed = groups(state: next, hosts: hosts)
        let preflightError = native.preflightError(proposed.flatMap(\.members))
        succeeded = succeeded && next.validationErrors.isEmpty && preflightError == nil
        if succeeded {
            succeeded = native.apply(proposed, previous: previous, focus: desiredFocus?() ?? focus,
                                     retainingVerticalHosts: retainVerticalTabs ? nil : [])
        }
        if succeeded {
            projectIdentities(next, controllers: proposed.flatMap(\.members))
            for group in proposed where group.visible {
                let host = group.selected.windowSessionID
                next.windows?[host]?.frame = group.selected.window?.frame
                next.windows?[host]?.fullscreen = group.selected.fullscreenStyle?.isFullscreen == true
                next.windows?[host]?.fullscreenMode = group.selected.fullscreenStyle?.isFullscreen == true
                    ? group.selected.fullscreenStyle?.fullscreenMode : nil
            }
            store.commit(next)
            operationError = nil
        } else {
            operationError = preflightError ?? WorkspaceL10n.text("The window could not display the workspace. Your previous workspace is retained.",
                "窗口未能显示该工作区，原工作区已保留。")
            if !native.rollback(previous, attempted: proposed, focus: focus, retainingVerticalHosts: retainedBefore) {
                operationError = WorkspaceL10n.text("Could not restore the window arrangement. Your sessions are retained.",
                    "无法恢复窗口布局，会话仍然保留。")
            }
            for id in Set(registry.keys).subtracting(existing) {
                let controller = registry.removeValue(forKey: id)?.value
                controller?.cancelWorkspacePendingPresentation()
                controller?.window?.close()
            }
            projectIdentities(before, controllers: previous.flatMap(\.members))
        }
        draft = nil
        // Keep command echo notifications suppressed while native snapshots and
        // first frames are published. The adapter alone performs the projection.
        let finalGroups = succeeded ? proposed : previous
        for group in finalGroups {
            for controller in group.members { controller.workspacePresentationIsParked = !group.visible }
        }
        transaction.publish { native.publish(finalGroups, switchingFrom: succeeded ? before : nil) }
        applying = false
        updateRetention()
        revision &+= 1
        sessions.capture()
        for host in deferredSwitches.keys { scheduleWorkspaceSwitch(in: host) }
        for host in hosts where !native.transitioningWindows.contains(host) {
            if let mode = deferredTabLayouts.removeValue(forKey: host),
               let source = liveControllers.first(where: { $0.windowSessionID == host && !$0.workspacePresentationIsParked }) {
                requestTabLayout(mode, from: source)
            }
        }
        return succeeded
    }

    /// Use the host's existing new-tab configuration contract. Besides keeping
    /// SSH/runtime directories local, this supplies launch metadata before OSC
    /// title/cwd events arrive, so the first row need not flash a generic title.
    private func localShellConfiguration(from source: TerminalController) -> Ghostty.SurfaceConfiguration? {
        guard let pane = source.focusedSurface ?? source.surfaceTree.first,
              let surface = pane.surface else { return nil }
        return source.tabConfiguration(inherited: .init(from: ghostty_surface_inherited_config(
            surface, GHOSTTY_SURFACE_CONTEXT_TAB)), from: pane)
    }

    /// Empty workspaces must not borrow the outgoing workspace's working
    /// directory. Prefer the directory of the last tab closed in `id`, falling
    /// back to a fresh default shell when none is recorded.
    func localShellConfiguration(
        forEmptyWorkspace id: UUID,
        from source: TerminalController
    ) -> Ghostty.SurfaceConfiguration? {
        let savedDirectory = (draft ?? store.snapshot).workspaces
            .first(where: { $0.id == id })?
            .lastWorkingDirectory
            .flatMap(SessionRuntimeDescriptor.validWorkingDirectory)
        var config: Ghostty.SurfaceConfiguration
        if let pane = source.focusedSurface ?? source.surfaceTree.first,
           let surface = pane.surface,
           let base = source.tabConfiguration(
               inherited: .init(from: ghostty_surface_inherited_config(
                   surface, GHOSTTY_SURFACE_CONTEXT_TAB)),
               from: pane,
               localRuntimeEnabled: false,
               inheritsWorkingDirectory: false
           ) {
            config = base
        } else {
            config = .init()
        }
        let targetDirectory = savedDirectory
            ?? (config.workingDirectory.flatMap(SessionRuntimeDescriptor.validWorkingDirectory))
            ?? FileManager.default.homeDirectoryForCurrentUser.path
        config.workingDirectory = targetDirectory
        config.environmentVariables.removeValue(
            forKey: Ghostty.SurfaceConfiguration.suppressInheritCwdEnvironmentKey
        )
        let settings = OhMyGhosttySettings.shared
        SessionRuntimeConnections.automaticallyConfigureLocalRuntime(
            &config, policy: settings.runtimePolicy, enabled: settings.localRuntimeEnabled
        )
        return config
    }

    func hasNonNativeFullscreen(in host: UUID) -> Bool {
        liveControllers.contains { $0.windowSessionID == host && $0.fullscreenStyle?.isFullscreen == true &&
            $0.fullscreenStyle?.supportsTabs == false }
    }

    /// Borderless fullscreen temporarily detaches the selected native tab. Its
    /// logical group remains complete and continues to drive the sidebar.
    @discardableResult
    func projectNonNativeTabs(for controller: TerminalController) -> Bool {
        // exit() restores key status before fullscreenDidChange reattaches the
        // native group. Keep its complete logical membership during that gap;
        // otherwise windowDidBecomeKey commits the temporary singleton.
        guard hasNonNativeFullscreen(in: controller.windowSessionID) ||
                native.nonNativeProjectionWindows.contains(controller.windowSessionID),
              let group = store.group(window: controller.windowSessionID, workspace: controller.workspaceID) else { return false }
        let members = members(host: controller.windowSessionID, workspace: controller.workspaceID, state: store.snapshot)
        let selected = members.first { $0.tabSessionID == group.selected } ?? controller
        for member in members {
            member.tabLayoutState = selected.tabLayoutState
            member.applyWorkspaceTabProjection(members, selected: selected)
        }
        selected.tabLayoutState.sidebarHost.presentSelectedWindow()
        return true
    }

    @discardableResult
    func selectNonNativeTab(_ controller: TerminalController) -> Bool {
        guard hasNonNativeFullscreen(in: controller.windowSessionID) else { return false }
        return perform(hosts: [controller.windowSessionID], focus: controller) { state in
            state.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
            return true
        }
    }

    /// Reveals `controller` by switching to its workspace when parked/inactive
    /// and selecting its tab within that workspace's group.
    @discardableResult
    func revealTab(_ controller: TerminalController) -> Bool {
        guard !quitting, controller.isAvailableForWorkspace else { return false }
        let host = controller.windowSessionID
        controller.workspaceSwitcherIsPresented = false
        controller.workspacePopover.close()
        cancelWorkspaceSwitch(in: host)

        let snapshot = store.snapshot
        let needsWorkspaceActivation = controller.workspacePresentationIsParked
            || snapshot.isParked(controller.tabSessionID)
            || (snapshot.owner(of: controller.tabSessionID) != nil
                && snapshot.windows?[host]?.currentWorkspace != controller.workspaceID)

        if needsWorkspaceActivation {
            if native.transitioningWindows.contains(host) || applying {
                store.transaction { state in
                    state.windows?[host]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
                }
                deferredSwitches[host] = controller.workspaceID
                scheduleWorkspaceSwitch(in: host)
                return false
            }
            return perform(
                hosts: [host],
                focus: controller,
                desiredFocus: { controller },
                change: { state in
                    self.restoreMissing(
                        workspace: controller.workspaceID,
                        host: host,
                        app: controller.ghostty,
                        parent: controller.window
                    )
                    state = self.draft ?? state
                    state.windows?[host]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
                    state.select(controller.workspaceID, in: host)
                    return true
                }
            )
        }

        if hasNonNativeFullscreen(in: host),
           store.group(window: host, workspace: controller.workspaceID)?.selected != controller.tabSessionID {
            return selectNonNativeTab(controller)
        }

        if let window = controller.window {
            if window.isMiniaturized {
                window.deminiaturize(nil)
            }
            if let tabGroup = window.tabGroup, tabGroup.selectedWindow !== window {
                tabGroup.selectWindowSafely(window)
            }
        }
        if snapshot.owner(of: controller.tabSessionID) != nil {
            store.transaction { state in
                state.windows?[host]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
                state.select(controller.workspaceID, in: host)
            }
            savePresentation()
        }
        return true
    }

    func fullscreenDidChange(_ controller: TerminalController) {
        guard !applying, !restoring, !quitting, !TerminalWorkspacePresentation.isChanging else { return }
        if let fullscreen = liveControllers.first(where: {
            $0.windowSessionID == controller.windowSessionID &&
                $0.fullscreenStyle?.isFullscreen == true && $0.fullscreenStyle?.supportsTabs == false
        }) {
            native.beginNonNativeProjection(in: controller.windowSessionID)
            store.transaction {
                $0.windows?[fullscreen.windowSessionID]?.groups[fullscreen.workspaceID]?.selected = fullscreen.tabSessionID
            }
            for member in members(host: fullscreen.windowSessionID, workspace: fullscreen.workspaceID, state: store.snapshot)
                where member !== fullscreen { member.window?.orderOut(nil) }
            _ = projectNonNativeTabs(for: fullscreen)
        } else if native.nonNativeProjectionWindows.contains(controller.windowSessionID) {
            native.finishNonNativeProjection(in: controller.windowSessionID)
            _ = perform(hosts: [controller.windowSessionID], focus: controller) {
                $0.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.selected = controller.tabSessionID
                return true
            }
        }
        savePresentation()
    }

    func warmParkedWorkspace(_ workspace: UUID, host: UUID, tabs: Set<UUID>) {
        guard !restoring, !applying, !quitting, !isTerminating,
              !native.transitioningWindows.contains(host),
              let window = store.snapshot.windows?[host], window.currentWorkspace != workspace,
              window.groups[workspace] != nil,
              let current = members(host: host, workspace: window.currentWorkspace, state: store.snapshot).first,
              current.window?.isMiniaturized == false, current.fullscreenStyle?.isFullscreen != true else { return }
        _ = perform(hosts: [host], focus: nil) { _ in
            !self.sessions.restoreWorkspace(workspace, window: host, group: window.groups[workspace]?.id,
                app: current.ghostty, parent: nil, including: tabs).isEmpty
        }
    }

    private func restoreMissing(workspace: UUID, host: UUID, app: Ghostty.App, parent: NSWindow?) {
        _ = sessions.restoreWorkspace(workspace, window: host,
            group: (draft ?? store.snapshot).windows?[host]?.groups[workspace]?.id,
            app: app, parent: parent)
    }

    private func members(host: UUID, workspace: UUID, state: TerminalWorkspaceState) -> [TerminalController] {
        (state.windows?[host]?.groups[workspace]?.tabs ?? []).compactMap { registry[$0]?.value }.filter(\.isAvailableForWorkspace)
    }

    private func orderedControllers(state: TerminalWorkspaceState) -> [TerminalController] {
        (state.windows ?? [:]).keys.sorted { $0.uuidString < $1.uuidString }.flatMap { host in
            state.workspaces.flatMap { members(host: host, workspace: $0.id, state: state) }
        }
    }

    private func groups(state: TerminalWorkspaceState, hosts: Set<UUID>) -> [TerminalWorkspaceNativeAdapter.Group] {
        hosts.sorted { $0.uuidString < $1.uuidString }.flatMap { host in
            state.workspaces.compactMap { workspace in
                guard let window = state.windows?[host], let group = window.groups[workspace.id] else { return nil }
                let controllers = members(host: host, workspace: workspace.id, state: state)
                guard let selected = controllers.first(where: { $0.tabSessionID == group.selected }) ?? controllers.first else { return nil }
                let layoutOwner = controllers.first { $0.workspaceID == workspace.id }
                let layout = layoutOwner?.tabLayoutState ?? selected.tabLayoutState.detachedCopy()
                // Different workspaces must not share a host inherited during
                // fullscreen child creation, even before native attachment.
                let bound = layout.workspaceBindingID
                let ownLayout = bound == nil || bound == workspace.id ? layout : layout.detachedCopy()
                ownLayout.bindWorkspace(workspace.id, store: store, window: host)
                let tabLayout = window.tabLayout.flatMap(Ghostty.Config.MacOSTabLayout.init(rawValue:))
                    ?? selected.tabLayout
                return .init(members: controllers, selected: selected, tabLayout: tabLayout,
                    visible: window.currentWorkspace == workspace.id, layout: ownLayout, scrollOffset: group.scrollOffset)
            }
        }
    }

    func projectIdentities(_ state: TerminalWorkspaceState, controllers: [TerminalController]) {
        for controller in controllers {
            guard let owner = state.owner(of: controller.tabSessionID) else { continue }
            controller.windowSessionID = owner.window
            controller.workspaceGroupID = owner.group
            // @Published emits before didSet, even for an identical UUID.
            // Reconciliation runs for every native tab; unchanged assignments
            // must not rebuild every hidden terminal during an AppKit flush.
            if controller.workspaceID != owner.workspace { controller.workspaceID = owner.workspace }
            let identifier = nativeTabbingIdentifier(for: controller)
            if controller.window?.tabbingIdentifier != identifier { controller.window?.tabbingIdentifier = identifier }
        }
    }

    private func updateRetention() {
        retainedParked = Dictionary(uniqueKeysWithValues: liveControllers.filter {
            store.snapshot.isParked($0.tabSessionID)
        }.map { ($0.tabSessionID, $0) })
    }

    private func nativeMembers(_ controller: TerminalController) -> [TerminalController] {
        (controller.window?.tabGroup?.windows ?? [controller.window].compactMap { $0 }).compactMap {
            $0.windowController as? TerminalController
        }.filter {
            $0.workspaceCoordinator === self && $0.isAvailableForWorkspace &&
                (!usesRetainedNativeTabs(in: controller.windowSessionID) || $0.workspaceID == controller.workspaceID)
        }
    }

    func finishRestoring() {
        guard restoring, !isTerminating else { return }
        restoring = false
        let allGroups = groups(state: store.snapshot, hosts: Set((store.snapshot.windows ?? [:]).keys))
        let transaction = TerminalWorkspacePresentationTransaction(allGroups.flatMap(\.members))
        applying = true
        for group in allGroups where !group.visible {
            for member in group.members {
                member.workspacePresentationIsParked = true
                // The adapter already parked these windows. Ordering out a
                // retained tab removes it from the just-restored native group.
                if !usesRetainedNativeTabs(in: member.windowSessionID) {
                    member.window?.orderOut(nil)
                }
            }
        }
        transaction.publish { native.publish(allGroups) }
        applying = false
        updateRetention()
        ensureVisibleWorkspace()
        sessions.scheduleWarmup()
    }

    @discardableResult
    func ensureVisibleWorkspace() -> Bool {
        guard !restoring, !quitting, !isTerminating, !applying,
              native.transitioningWindows.isEmpty else { return false }
        let state = store.snapshot
        let ordered = orderedControllers(state: state)
        let current = ordered.filter { !state.isParked($0.tabSessionID) }
        guard !current.contains(where: {
            guard let window = $0.window, window.isVisible, !window.isMiniaturized else { return false }
            return window.isSelectedInTabGroup
        }) else { return false }
        let selected = current.first {
            state.windows?[$0.windowSessionID]?.groups[$0.workspaceID]?.selected == $0.tabSessionID
        }
        guard let target = selected ?? current.first ?? ordered.first else { return false }
        return perform(hosts: [target.windowSessionID], focus: target) { state in
            state.select(target.workspaceID, in: target.windowSessionID)
            return true
        }
    }

    func prepareToQuit() {
        guard !quitting, !isTerminating else { return }
        savePresentation()
        quitting = true
        let completions = Array(deferredSwitchCompletions.values)
        deferredSwitches.removeAll()
        switchDismissals.removeAll()
        deferredTabLayouts.removeAll()
        deferredSwitchCompletions.removeAll()
        completions.forEach { $0(.superseded) }
    }

    /// Commit only after NSApp accepts termination; quit prompts can still cancel.
    func commitTermination() {
        guard !isTerminating else { return }
        isTerminating = true
        TerminalController.cancelPendingTabRefreshesForTermination(in: self)
    }

    /// Call after the final checkpoint and scrollback capture. Keep each selected
    /// window for AppKit's final close pass so it does not promote every remaining
    /// tab into fullscreen while tearing down a native group.
    func closeBackgroundTabsForTermination() {
        guard isTerminating else { return }
        var seen = Set<ObjectIdentifier>()
        var closing: [NSWindow] = []
        for controller in liveControllers {
            guard let group = controller.window?.tabGroup,
                  seen.insert(ObjectIdentifier(group)).inserted,
                  let selected = group.selectedWindow else { continue }
            closing += group.windows.filter { window in
                guard window !== selected,
                      let terminal = window.windowController as? TerminalController else { return false }
                return terminal.workspaceCoordinator === self && terminal.isAvailableForWorkspace
            }
        }
        // Snapshot before closing anything; reading a dismantled group's
        // tabGroup can cause AppKit to reconstruct its stack controller.
        for window in closing { window.close() }
    }

    func cancelQuit() {
        guard !isTerminating else { return }
        quitting = false
        savePresentation()
    }

    /// Presentation sampling updates geometry only. Ownership/order enter via
    /// native events or commands, never through the persistence timer.
    func savePresentation() {
        guard !quitting, !restoring, !applying else { return }
        store.transaction { state in
            for controller in liveControllers where !state.isParked(controller.tabSessionID) {
                guard state.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.selected == controller.tabSessionID,
                      let window = controller.window else { continue }
                state.windows?[controller.windowSessionID]?.frame = window.frame
                if !native.transitioningWindows.contains(controller.windowSessionID) {
                    state.windows?[controller.windowSessionID]?.fullscreen = controller.fullscreenStyle?.isFullscreen == true
                    state.windows?[controller.windowSessionID]?.fullscreenMode = controller.fullscreenStyle?.isFullscreen == true
                        ? controller.fullscreenStyle?.fullscreenMode : nil
                }
                state.windows?[controller.windowSessionID]?.groups[controller.workspaceID]?.scrollOffset =
                    controller.tabLayoutState.sidebarHost.scrollOffset
            }
        }
        revision &+= 1
        sessions.capture()
    }
}
