import AppKit
import Combine
import Foundation

/// Observes live OMG workspace, window, tab, and surface state changes and
/// forwards them into `OMGControlService` for the Section 5.5 event topic catalog.
///
/// Only started when `OMGControlService` runs with `OMGControlLiveHostBackend`,
/// keeping unit tests with mock backends completely isolated.
@MainActor
final class OMGControlEventBridge {
    private weak var service: OMGControlService?
    private var cancellables: Set<AnyCancellable> = []
    private var notificationObservers: [NSObjectProtocol] = []
    private var surfaceCancellables: [UUID: Set<AnyCancellable>] = [:]

    private var lastWorkspaceState: TerminalWorkspaceState?
    private var lastPaneTitles: [UUID: String] = [:]
    private var lastTabTitles: [UUID: String] = [:]
    private var lastFocusedPaneID: UUID?
    private var lastFocusedWindowID: UUID?
    private var knownPaneIDs: Set<UUID> = []

    init(service: OMGControlService) {
        self.service = service
    }

    func start() {
        let store = TerminalWorkspaceCoordinator.shared.store
        lastWorkspaceState = store.snapshot
        store.$snapshot
            .dropFirst()
            .sink { [weak self] next in
                self?.reconcileWorkspaceState(next)
            }
            .store(in: &cancellables)

        let center = NotificationCenter.default
        notificationObservers.append(
            center.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] note in
                let window = note.object as? NSWindow
                Task { @MainActor in
                    self?.handleWindowDidBecomeKey(window)
                }
            }
        )
        notificationObservers.append(
            center.addObserver(forName: TerminalWindow.terminalDidAwake, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.reconcileControllers()
                }
            }
        )
        notificationObservers.append(
            center.addObserver(forName: .ghosttyTabPresentationDidChange, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.reconcileControllers()
                }
            }
        )

        reconcileControllers(emitInitialOpen: false)
    }

    func stop() {
        cancellables.removeAll()
        for observer in notificationObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        notificationObservers.removeAll()
        surfaceCancellables.removeAll()
        lastWorkspaceState = nil
        lastPaneTitles.removeAll()
        lastTabTitles.removeAll()
        lastFocusedPaneID = nil
        lastFocusedWindowID = nil
        knownPaneIDs.removeAll()
    }

    // MARK: - Workspace / Window / Tab Graph Diffing

    private func reconcileWorkspaceState(_ next: TerminalWorkspaceState) {
        guard let service else { return }
        guard let previous = lastWorkspaceState else {
            lastWorkspaceState = next
            return
        }
        lastWorkspaceState = next

        let prevWorkspaces = Dictionary(uniqueKeysWithValues: previous.workspaces.map { ($0.id, $0) })
        let nextWorkspaces = Dictionary(uniqueKeysWithValues: next.workspaces.map { ($0.id, $0) })

        for (id, ws) in nextWorkspaces {
            if let old = prevWorkspaces[id] {
                if old.name != ws.name {
                    service.notifyWorkspaceRenamed(
                        workspaceID: id.uuidString,
                        name: ws.name,
                        previousName: old.name
                    )
                }
            } else {
                service.notifyWorkspaceCreated(workspaceID: id.uuidString, name: ws.name)
            }
        }
        for id in prevWorkspaces.keys where nextWorkspaces[id] == nil {
            service.notifyWorkspaceDeleted(workspaceID: id.uuidString)
        }

        let prevWindows = previous.windows ?? [:]
        let nextWindows = next.windows ?? [:]

        for (winID, win) in nextWindows {
            if let old = prevWindows[winID] {
                if old.currentWorkspace != win.currentWorkspace {
                    let wsName = nextWorkspaces[win.currentWorkspace]?.name
                    service.notifyWorkspaceSwitched(
                        workspaceID: win.currentWorkspace.uuidString,
                        windowID: winID.uuidString,
                        name: wsName
                    )
                }
            } else {
                service.notifyWindowCreated(
                    windowID: winID.uuidString,
                    workspaceID: win.currentWorkspace.uuidString
                )
            }
        }
        for winID in prevWindows.keys where nextWindows[winID] == nil {
            service.notifyWindowClosed(windowID: winID.uuidString)
        }

        // Diff tab membership, selection, and order.
        let prevTabs = Self.tabPositions(in: previous)
        let nextTabs = Self.tabPositions(in: next)

        for (tabID, pos) in nextTabs {
            if let oldPos = prevTabs[tabID] {
                if oldPos.windowID != pos.windowID || oldPos.workspaceID != pos.workspaceID || oldPos.index != pos.index {
                    service.notifyTabMoved(
                        tabID: tabID.uuidString,
                        windowID: pos.windowID.uuidString,
                        workspaceID: pos.workspaceID.uuidString,
                        index: pos.index
                    )
                }
            } else {
                service.notifyTabCreated(
                    tabID: tabID.uuidString,
                    windowID: pos.windowID.uuidString,
                    workspaceID: pos.workspaceID.uuidString,
                    index: pos.index
                )
            }
        }
        for (tabID, oldPos) in prevTabs where nextTabs[tabID] == nil {
            service.notifyTabClosed(
                tabID: tabID.uuidString,
                windowID: oldPos.windowID.uuidString,
                workspaceID: oldPos.workspaceID.uuidString
            )
            lastTabTitles.removeValue(forKey: tabID)
        }

        for (winID, win) in nextWindows {
            for (wsID, group) in win.groups {
                let prevSelected = prevWindows[winID]?.groups[wsID]?.selected
                if let selected = group.selected, selected != prevSelected {
                    service.notifyTabSelected(
                        tabID: selected.uuidString,
                        windowID: winID.uuidString,
                        workspaceID: wsID.uuidString
                    )
                }
            }
        }
    }

    private struct TabPosition {
        let windowID: UUID
        let workspaceID: UUID
        let index: Int
    }

    private static func tabPositions(in state: TerminalWorkspaceState) -> [UUID: TabPosition] {
        var result: [UUID: TabPosition] = [:]
        for (winID, win) in state.windows ?? [:] {
            for (wsID, group) in win.groups {
                for (index, tabID) in group.tabs.enumerated() {
                    result[tabID] = TabPosition(windowID: winID, workspaceID: wsID, index: index)
                }
            }
        }
        return result
    }

    // MARK: - Window / Tab / Surface Reconciliation

    private func handleWindowDidBecomeKey(_ window: NSWindow?) {
        guard let service, let controller = window?.windowController as? TerminalController else { return }
        if lastFocusedWindowID != controller.windowSessionID {
            lastFocusedWindowID = controller.windowSessionID
            service.notifyWindowFocused(
                windowID: controller.windowSessionID.uuidString,
                workspaceID: controller.workspaceID.uuidString
            )
        }
        reconcileControllers()
    }

    private func reconcileControllers(emitInitialOpen: Bool = true) {
        guard let service else { return }
        let controllers = TerminalFocusRouter.allTerminalControllers()
        var activePaneIDs: Set<UUID> = []

        for controller in controllers {
            let tabID = controller.tabSessionID.uuidString
            let windowID = controller.windowSessionID.uuidString
            let workspaceID = controller.workspaceID.uuidString

            let tabTitle = controller.window?.title ?? controller.focusedSurface?.title ?? ""
            if let oldTitle = lastTabTitles[controller.tabSessionID], oldTitle != tabTitle {
                service.notifyTabTitleChanged(
                    tabID: tabID,
                    title: tabTitle,
                    windowID: windowID,
                    workspaceID: workspaceID
                )
            }
            lastTabTitles[controller.tabSessionID] = tabTitle

            for surface in controller.surfaceTree {
                activePaneIDs.insert(surface.id)
                let isNew = knownPaneIDs.insert(surface.id).inserted
                if isNew {
                    if emitInitialOpen {
                        service.notifyPaneOpened(
                            paneID: surface.id,
                            tabID: tabID,
                            windowID: windowID,
                            workspaceID: workspaceID,
                            title: surface.title,
                            cwd: surface.pwd
                        )
                    }
                    lastPaneTitles[surface.id] = surface.title
                    attachSurfaceObservers(surface: surface, controller: controller)
                } else if let oldTitle = lastPaneTitles[surface.id], oldTitle != surface.title {
                    lastPaneTitles[surface.id] = surface.title
                    service.notifyPaneTitleChanged(
                        paneID: surface.id,
                        title: surface.title,
                        tabID: tabID,
                        windowID: windowID,
                        workspaceID: workspaceID
                    )
                }

                if surface.focused && controller.window?.isKeyWindow == true && lastFocusedPaneID != surface.id {
                    lastFocusedPaneID = surface.id
                    service.notifyPaneFocused(
                        paneID: surface.id,
                        tabID: tabID,
                        windowID: windowID,
                        workspaceID: workspaceID
                    )
                }
            }
        }

        // Prune observers for surfaces that are no longer mounted.
        let removed = knownPaneIDs.subtracting(activePaneIDs)
        for id in removed {
            knownPaneIDs.remove(id)
            surfaceCancellables.removeValue(forKey: id)
            lastPaneTitles.removeValue(forKey: id)
        }
    }

    private func attachSurfaceObservers(surface: Ghostty.SurfaceView, controller: TerminalController) {
        guard surfaceCancellables[surface.id] == nil else { return }
        var bag: Set<AnyCancellable> = []
        let paneID = surface.id

        surface.$pwd
            .dropFirst()
            .removeDuplicates()
            .sink { [weak self, weak controller] pwd in
                guard let self, let service = self.service, let pwd, !pwd.isEmpty else { return }
                service.notifyPaneCwdChanged(
                    paneID: paneID,
                    cwd: pwd,
                    tabID: controller?.tabSessionID.uuidString,
                    windowID: controller?.windowSessionID.uuidString,
                    workspaceID: controller?.workspaceID.uuidString
                )
            }
            .store(in: &bag)

        surface.$bell
            .dropFirst()
            .removeDuplicates()
            .sink { [weak self, weak controller] bell in
                guard let self, let service = self.service, bell else { return }
                service.notifyPaneBell(
                    paneID: paneID,
                    tabID: controller?.tabSessionID.uuidString,
                    windowID: controller?.windowSessionID.uuidString,
                    workspaceID: controller?.workspaceID.uuidString
                )
            }
            .store(in: &bag)

        surface.$progressReport
            .dropFirst()
            .sink { [weak self, weak controller] report in
                guard let self, let service = self.service else { return }
                let stateName: String = switch report?.state {
                case .set: "set"
                case .error: "error"
                case .indeterminate: "indeterminate"
                case .pause: "pause"
                case .remove, .none: "remove"
                }
                service.notifyPaneProgressChanged(
                    paneID: paneID,
                    state: stateName,
                    progress: report?.progress.map(Int.init),
                    tabID: controller?.tabSessionID.uuidString,
                    windowID: controller?.windowSessionID.uuidString,
                    workspaceID: controller?.workspaceID.uuidString
                )
            }
            .store(in: &bag)

        surface.$passwordInput
            .dropFirst()
            .removeDuplicates()
            .sink { [weak self, weak controller] blocked in
                guard let self, let service = self.service else { return }
                service.notifyPaneInputBlockedChanged(
                    paneID: paneID,
                    blocked: blocked,
                    tabID: controller?.tabSessionID.uuidString,
                    windowID: controller?.windowSessionID.uuidString,
                    workspaceID: controller?.workspaceID.uuidString
                )
            }
            .store(in: &bag)

        surfaceCancellables[paneID] = bag
    }
}
