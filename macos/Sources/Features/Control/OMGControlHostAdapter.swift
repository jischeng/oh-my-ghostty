import AppKit
import GhosttyKit

// MARK: - SplitTree Ratio Helper

extension SplitTree {
    /// Inserts a new view at `at` in `direction` with a custom split ratio
    /// clamped to `[0.1, 0.9]`. `ratio` is the fraction given to the new pane.
    func inserting(view: ViewType, at target: ViewType, direction: NewDirection, ratio: Double) throws -> Self {
        guard let root else { throw SplitError.viewNotFound }
        let clamped = Swift.min(Swift.max(ratio, 0.1), 0.9)
        guard let path = root.path(to: .leaf(view: target)) else {
            throw SplitError.viewNotFound
        }
        let splitDirection: SplitTree.Direction
        let newViewOnLeft: Bool
        switch direction {
        case .left:
            splitDirection = .horizontal
            newViewOnLeft = true
        case .right:
            splitDirection = .horizontal
            newViewOnLeft = false
        case .up:
            splitDirection = .vertical
            newViewOnLeft = true
        case .down:
            splitDirection = .vertical
            newViewOnLeft = false
        }
        // In SplitTree.Node.Split, `ratio` is the left/top child's fraction.
        let leftRatio = newViewOnLeft ? clamped : (1.0 - clamped)
        let newNode: Node = .leaf(view: view)
        let existingNode: Node = .leaf(view: target)
        let newSplit: Node = .split(.init(
            direction: splitDirection,
            ratio: leftRatio,
            left: newViewOnLeft ? newNode : existingNode,
            right: newViewOnLeft ? existingNode : newNode
        ))
        return .init(root: try root.replacingNode(at: path, with: newSplit), zoomed: nil)
    }
}

// MARK: - Command Wrapper for macOS Exit-Code Fidelity

enum OMGControlCommandWrapper {
    /// Wraps an explicit argv command so its real exit code (including `128 + sig`)
    /// is emitted via OSC 133 `D;<code>` before exiting. This guarantees exact
    /// exit-code fidelity on macOS even when Ghostty's `Exec` backend uses
    /// `/usr/bin/login -flp`, which otherwise masks non-zero exit codes as 0.
    static func wrappedCommand(_ argv: [String]) -> String {
        let quotedArgs = argv.map { Ghostty.Shell.quote($0) }.joined(separator: " ")
        let script = "\(quotedArgs); rc=$?; printf '\\033]133;D;%d\\007' \"$rc\"; exit \"$rc\""
        return "/bin/sh -c \(Ghostty.Shell.quote(script))"
    }

    /// Interprets POSIX shell exit status into `(exitCode, signal)`.
    static func decodeExitStatus(_ rawCode: Int) -> (exitCode: Int, signal: Int?) {
        if rawCode > 128 && rawCode <= 192 {
            return (rawCode, rawCode - 128)
        }
        return (rawCode, nil)
    }
}

// MARK: - Text Bounding Helper

enum OMGControlTextBounds {
    /// Truncates `text` to the last `lines` (if provided) and at most `maxBytes`
    /// UTF-8 bytes from the tail, returning `(bounded, truncated)`.
    static func bound(_ text: String, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool) {
        let byteLimit = min(max(1, maxBytes ?? OMGControlProtocol.maximumReadBytes), OMGControlProtocol.maximumReadBytes)
        var result = text
        var truncated = false

        if let lines, lines > 0 {
            let split = result.split(separator: "\n", omittingEmptySubsequences: false)
            if split.count > lines {
                result = split.suffix(lines).joined(separator: "\n")
                truncated = true
            }
        }

        if result.utf8.count > byteLimit {
            let utf8 = result.utf8
            var start = utf8.index(utf8.endIndex, offsetBy: -byteLimit)
            while start < utf8.endIndex && (utf8[start] & 0xC0) == 0x80 {
                start = utf8.index(after: start)
            }
            result = String(bytes: utf8[start..<utf8.endIndex], encoding: .utf8) ?? ""
            truncated = true
        }

        return (result, truncated)
    }
}

// MARK: - Host Backend Protocol

/// Abstraction over live OMG windows/tabs/panes/workspaces/quick-terminal so
/// `OMGControlService` can be thoroughly unit-tested without live AppKit windows.
@MainActor
protocol OMGControlHostBackend: AnyObject {
    func listWorkspaces() -> [OMGControlWorkspaceInfo]
    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo
    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo

    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo]
    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo)
    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo
    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String

    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo]
    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo)
    func focusTab(id: String) throws -> OMGControlTabInfo
    func closeTab(_ params: OMGControlTabTargetParams) throws -> String

    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo]
    func splitPane(_ params: OMGControlPaneSplitParams, waitAfterCommand: Bool) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?)
    func focusPane(id: String) throws -> OMGControlPaneInfo
    func closePane(_ params: OMGControlPaneTargetParams) throws -> String
    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool)
    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int)
    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult
    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo?
    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)?

    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool
    func insertQuickInputDraft(text: String, paneID: String?, replace: Bool) throws -> String
    func liveLayerStack(forTabID tabID: String?) throws -> TabLayerStack?
    func allLiveLayerStacks() -> [TabLayerStack]
    func allLiveControllers() -> [TerminalController]
    func moveTab(_ params: OMGControlTabMoveParams) throws -> OMGControlTabInfo
    func listOmgdSessions(_ params: OMGControlSessionListParams) throws -> [OMGControlSessionInfo]
    func attachOmgdSession(
        _ params: OMGControlSessionAttachParams,
        owner: String?,
        ownerConnectionID: ObjectIdentifier?
    ) throws -> OMGControlJSON
    func terminateOmgdSession(_ params: OMGControlSessionTerminateParams) throws -> OMGControlSessionTerminateResult
    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String)
}

extension OMGControlHostBackend {
    func insertQuickInputDraft(text: String, paneID: String?, replace: Bool) throws -> String {
        throw OMGControlError.unavailable("QuickInput draft insertion is unavailable in this host backend")
    }

    func liveLayerStack(forTabID tabID: String?) throws -> TabLayerStack? {
        nil
    }

    func allLiveLayerStacks() -> [TabLayerStack] {
        []
    }

    func allLiveControllers() -> [TerminalController] {
        []
    }

    func moveTab(_ params: OMGControlTabMoveParams) throws -> OMGControlTabInfo {
        throw OMGControlError.unavailable("tab.move is unavailable in this host backend")
    }

    func listOmgdSessions(_ params: OMGControlSessionListParams) throws -> [OMGControlSessionInfo] {
        []
    }

    func attachOmgdSession(
        _ params: OMGControlSessionAttachParams,
        owner: String?,
        ownerConnectionID: ObjectIdentifier?
    ) throws -> OMGControlJSON {
        throw OMGControlError.unavailable("omgd session attach is unavailable in this host backend")
    }

    func terminateOmgdSession(_ params: OMGControlSessionTerminateParams) throws -> OMGControlSessionTerminateResult {
        throw OMGControlError.notFound("omgd session `\(params.sessionID)` not found")
    }
}

enum QuickTerminalControlAction {
    case toggle
    case show
    case hide
}

// MARK: - Live Host Backend

@MainActor
final class OMGControlLiveHostBackend: OMGControlHostBackend {
    static let shared = OMGControlLiveHostBackend()

    private var coordinator: TerminalWorkspaceCoordinator { .shared }
    private var appDelegate: AppDelegate? { NSApp.delegate as? AppDelegate }

    // MARK: Info

    func appVersionInfo() -> (appVersion: String, ghosttyVersion: String, buildMode: String) {
        let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
        let info = Ghostty.info
        let mode: String = switch info.mode {
        case GHOSTTY_BUILD_MODE_DEBUG: ".debug"
        case GHOSTTY_BUILD_MODE_RELEASE_SAFE: ".safe"
        case GHOSTTY_BUILD_MODE_RELEASE_FAST: ".fast"
        case GHOSTTY_BUILD_MODE_RELEASE_SMALL: ".small"
        default: ".unknown"
        }
        return (appVersion, info.version, mode)
    }

    // MARK: Workspaces

    func listWorkspaces() -> [OMGControlWorkspaceInfo] {
        let snapshot = coordinator.store.snapshot
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        let activeWorkspaceID = activeController()?.workspaceID ?? snapshot.defaultID

        return snapshot.workspaces.map { workspace in
            let wsControllers = controllers.filter { workspaceID(for: $0, snapshot: snapshot) == workspace.id }
            let windowIDs = Set(wsControllers.map(\.windowSessionID))
            return OMGControlWorkspaceInfo(
                id: workspace.id.uuidString,
                name: workspace.name,
                isActive: workspace.id == activeWorkspaceID,
                windowCount: windowIDs.count,
                tabCount: wsControllers.count
            )
        }
    }

    func switchWorkspace(_ identifier: String) throws -> OMGControlWorkspaceInfo {
        let workspace = try resolveWorkspace(identifier)
        guard let source = activeController() ?? TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).first else {
            throw OMGControlError.unavailable("No terminal window available to switch workspace")
        }
        if source.workspaceID != workspace.id {
            _ = coordinator.switchWorkspace(to: workspace.id, from: source)
        }
        return listWorkspaces().first(where: { $0.id == workspace.id.uuidString }) ?? OMGControlWorkspaceInfo(
            id: workspace.id.uuidString,
            name: workspace.name,
            isActive: true,
            windowCount: 1,
            tabCount: 1
        )
    }

    func newWorkspace(name: String?, switchToNew: Bool) throws -> OMGControlWorkspaceInfo {
        let trimmed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedName = trimmed.isEmpty ? "Workspace \(coordinator.store.workspaces.count + 1)" : trimmed
        guard resolvedName.count <= 40 else {
            throw OMGControlError.invalidParams("Workspace name must be 40 characters or fewer")
        }
        if switchToNew, let source = activeController() ?? TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).first {
            guard coordinator.createWorkspace(name: resolvedName, symbol: "terminal", color: "accent", from: source) != nil else {
                throw OMGControlError.failed(coordinator.operationError ?? "Failed to create workspace")
            }
            if let created = listWorkspaces().last(where: { $0.name == resolvedName }) {
                return created
            }
        }
        let created = TerminalWorkspace(id: UUID(), name: resolvedName, symbol: "terminal", color: "accent")
        coordinator.store.transaction { state in
            state.workspaces.append(created)
        }
        return OMGControlWorkspaceInfo(
            id: created.id.uuidString,
            name: created.name,
            isActive: false,
            windowCount: 0,
            tabCount: 0
        )
    }

    // MARK: Windows

    func listWindows(workspace: String?, allWorkspaces: Bool) -> [OMGControlWindowInfo] {
        let snapshot = coordinator.store.snapshot
        let filterWorkspaceID = workspace.flatMap { try? resolveWorkspace($0).id }
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        let activeWorkspaceID = activeController()?.workspaceID ?? snapshot.defaultID

        let grouped = Dictionary(grouping: controllers, by: \.windowSessionID)
        var results: [OMGControlWindowInfo] = []
        for (windowID, members) in grouped {
            let currentWorkspaceID = snapshot.windows?[windowID]?.currentWorkspace
                ?? members.first(where: { !$0.workspacePresentationIsParked })?.workspaceID
                ?? members.first?.workspaceID
            if let filterWorkspaceID {
                guard members.contains(where: { workspaceID(for: $0, snapshot: snapshot) == filterWorkspaceID }) else { continue }
            } else if !allWorkspaces, let currentWorkspaceID, currentWorkspaceID != activeWorkspaceID {
                // Keep windows whose active workspace matches or include all visible windows.
                let anyVisible = members.contains { !$0.workspacePresentationIsParked }
                if !anyVisible { continue }
            }
            let selected = members.first(where: { $0.window?.isKeyWindow == true })
                ?? members.first(where: { $0.window?.tabGroup?.selectedWindow === $0.window && !$0.workspacePresentationIsParked })
                ?? members.first(where: { !$0.workspacePresentationIsParked })
                ?? members.first
            guard let representative = selected else { continue }
            let wsID = filterWorkspaceID ?? currentWorkspaceID
            let wsName = wsID.flatMap { id in snapshot.workspaces.first(where: { $0.id == id })?.name }
            let visibleTabs = members.filter { controller in
                if let wsID { return workspaceID(for: controller, snapshot: snapshot) == wsID }
                return !controller.workspacePresentationIsParked
            }
            let isParked = members.allSatisfy(\.workspacePresentationIsParked)
            let isFullscreen = representative.window?.styleMask.contains(.fullScreen) == true
                || representative.fullscreenStyle?.isFullscreen == true
            results.append(OMGControlWindowInfo(
                id: windowID.uuidString,
                title: representative.window?.title ?? representative.focusedSurface?.title ?? "",
                workspaceID: wsID?.uuidString,
                workspaceName: wsName,
                isFocused: representative.window?.isKeyWindow == true,
                isFullscreen: isFullscreen,
                isParked: isParked,
                tabCount: visibleTabs.count,
                activeTabID: representative.tabSessionID.uuidString
            ))
        }
        return results.sorted { $0.id < $1.id }
    }

    func newWindow(_ params: OMGControlWindowNewParams) throws -> (window: OMGControlWindowInfo, tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        guard let ghostty = appDelegate?.ghostty else {
            throw OMGControlError.unavailable("Ghostty app is not initialized")
        }
        if let workspace = params.workspace {
            _ = try switchWorkspace(workspace)
        }
        let config = try makeSurfaceConfiguration(
            cwd: params.cwd,
            command: params.command,
            env: params.env,
            waitAfterCommand: false,
            persist: false,
            context: GHOSTTY_SURFACE_CONTEXT_WINDOW
        )
        let controller = TerminalController.newWindow(ghostty, withBaseConfig: config)
        if let title = params.title, !title.isEmpty {
            controller.window?.title = title
        }
        if params.focus == false {
            controller.window?.orderBack(nil)
        }
        guard let surface = controller.focusedSurface ?? controller.surfaceTree.first else {
            throw OMGControlError.failed("New window created without a terminal surface")
        }
        let snapshot = coordinator.store.snapshot
        let tabInfo = makeTabInfo(controller, index: 0, snapshot: snapshot)
        let paneInfo = makePaneInfo(surface, in: controller, snapshot: snapshot)
        let windowInfo = listWindows(workspace: nil, allWorkspaces: true)
            .first(where: { $0.id == controller.windowSessionID.uuidString })
            ?? OMGControlWindowInfo(
                id: controller.windowSessionID.uuidString,
                title: controller.window?.title ?? controller.focusedSurface?.title ?? "",
                workspaceID: controller.workspaceID.uuidString,
                workspaceName: snapshot.workspaces.first(where: { $0.id == controller.workspaceID })?.name,
                isFocused: controller.window?.isKeyWindow == true,
                isFullscreen: false,
                isParked: false,
                tabCount: 1,
                activeTabID: controller.tabSessionID.uuidString
            )
        return (windowInfo, tabInfo, paneInfo)
    }

    func focusWindow(_ params: OMGControlWindowTargetParams) throws -> OMGControlWindowInfo {
        let controller = try resolveWindowController(window: params.window, callerPane: params.callerPane, callerTab: params.callerTab)
        if let surface = controller.focusedSurface ?? controller.surfaceTree.first {
            _ = TerminalFocusRouter.focus(surface: surface, activateApp: true)
        } else {
            controller.window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        return listWindows(workspace: nil, allWorkspaces: true)
            .first(where: { $0.id == controller.windowSessionID.uuidString })
            ?? OMGControlWindowInfo(
                id: controller.windowSessionID.uuidString,
                title: controller.window?.title ?? controller.focusedSurface?.title ?? "",
                workspaceID: controller.workspaceID.uuidString,
                workspaceName: coordinator.store.snapshot.workspaces.first(where: { $0.id == controller.workspaceID })?.name,
                isFocused: true,
                isFullscreen: false,
                isParked: false,
                tabCount: 1,
                activeTabID: controller.tabSessionID.uuidString
            )
    }

    func closeWindow(_ params: OMGControlWindowTargetParams) throws -> String {
        let controller = try resolveWindowController(window: params.window, callerPane: params.callerPane, callerTab: params.callerTab)
        let windowID = controller.windowSessionID.uuidString
        let members = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
            .filter { $0.windowSessionID == controller.windowSessionID }
        if params.force == true {
            for member in members {
                for view in member.surfaceTree {
                    OMGControlService.shared.notifyPaneClosed(paneID: view.id)
                }
                member.window?.close()
            }
        } else {
            controller.window?.performClose(nil)
        }
        return windowID
    }

    // MARK: Tabs

    func listTabs(window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlTabInfo] {
        let snapshot = coordinator.store.snapshot
        let filterWindowID = window.flatMap(UUID.init(uuidString:))
        let filterWorkspaceID = workspace.flatMap { try? resolveWorkspace($0).id }
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)

        var filtered = controllers.filter { controller in
            if let filterWindowID, controller.windowSessionID != filterWindowID { return false }
            let wsID = workspaceID(for: controller, snapshot: snapshot)
            if let filterWorkspaceID, wsID != filterWorkspaceID { return false }
            if filterWorkspaceID == nil && !allWorkspaces && controller.workspacePresentationIsParked {
                return false
            }
            return true
        }
        filtered.sort { lhs, rhs in
            if lhs.windowSessionID != rhs.windowSessionID {
                return lhs.windowSessionID.uuidString < rhs.windowSessionID.uuidString
            }
            return tabIndex(of: lhs, snapshot: snapshot) < tabIndex(of: rhs, snapshot: snapshot)
        }
        return filtered.enumerated().map { idx, controller in
            makeTabInfo(controller, index: tabIndex(of: controller, snapshot: snapshot, fallback: idx), snapshot: snapshot)
        }
    }

    func newTab(_ params: OMGControlTabNewParams) throws -> (tab: OMGControlTabInfo, pane: OMGControlPaneInfo) {
        guard let ghostty = appDelegate?.ghostty else {
            throw OMGControlError.unavailable("Ghostty app is not initialized")
        }
        if let workspace = params.workspace {
            _ = try switchWorkspace(workspace)
        }
        let parentController = (try? resolveWindowController(
            window: params.window,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )) ?? activeController()
        let config = try makeSurfaceConfiguration(
            cwd: params.cwd,
            command: params.command,
            env: params.env,
            waitAfterCommand: false,
            persist: false,
            context: GHOSTTY_SURFACE_CONTEXT_TAB
        )
        guard let created = TerminalController.newTab(
            ghostty,
            from: parentController?.window,
            withBaseConfig: config
        ) else {
            throw OMGControlError.failed("Failed to create new tab")
        }
        if let title = params.title, !title.isEmpty {
            created.window?.title = title
        }
        if params.focus == false, let parentController, let surface = parentController.focusedSurface {
            _ = TerminalFocusRouter.focus(surface: surface, activateApp: false)
        }
        guard let surface = created.focusedSurface ?? created.surfaceTree.first else {
            throw OMGControlError.failed("New tab created without a terminal surface")
        }
        let snapshot = coordinator.store.snapshot
        return (
            makeTabInfo(created, index: tabIndex(of: created, snapshot: snapshot), snapshot: snapshot),
            makePaneInfo(surface, in: created, snapshot: snapshot)
        )
    }

    func focusTab(id: String) throws -> OMGControlTabInfo {
        let controller = try resolveTabController(tab: id, callerPane: nil, callerTab: nil)
        guard let surface = controller.focusedSurface ?? controller.surfaceTree.first else {
            throw OMGControlError.notFound("Tab `\(id)` has no terminal surface")
        }
        _ = TerminalFocusRouter.focus(surface: surface, activateApp: true)
        let snapshot = coordinator.store.snapshot
        return makeTabInfo(controller, index: tabIndex(of: controller, snapshot: snapshot), snapshot: snapshot)
    }

    func closeTab(_ params: OMGControlTabTargetParams) throws -> String {
        let controller = try resolveTabController(tab: params.tab, callerPane: params.callerPane, callerTab: params.callerTab)
        let tabID = controller.tabSessionID.uuidString
        if params.force == true {
            for view in controller.allTabSurfaces {
                OMGControlService.shared.notifyPaneClosed(paneID: view.id)
            }
            controller.window?.close()
        } else {
            controller.window?.performClose(nil)
        }
        return tabID
    }

    // MARK: Panes

    func listPanes(tab: String?, window: String?, workspace: String?, allWorkspaces: Bool) -> [OMGControlPaneInfo] {
        let snapshot = coordinator.store.snapshot
        let filterTabID = tab.flatMap(UUID.init(uuidString:))
        let filterWindowID = window.flatMap(UUID.init(uuidString:))
        let filterWorkspaceID = workspace.flatMap { try? resolveWorkspace($0).id }

        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        var panes: [OMGControlPaneInfo] = []
        for controller in controllers {
            if let filterTabID, controller.tabSessionID != filterTabID { continue }
            if let filterWindowID, controller.windowSessionID != filterWindowID { continue }
            let wsID = workspaceID(for: controller, snapshot: snapshot)
            if let filterWorkspaceID, wsID != filterWorkspaceID { continue }
            if filterTabID == nil && filterWorkspaceID == nil && !allWorkspaces && controller.workspacePresentationIsParked {
                continue
            }
            for view in controller.allTabSurfaces {
                panes.append(makePaneInfo(view, in: controller, snapshot: snapshot))
            }
        }
        return panes
    }

    func splitPane(
        _ params: OMGControlPaneSplitParams,
        waitAfterCommand: Bool
    ) throws -> (pane: OMGControlPaneInfo, tabID: String, windowID: String?) {
        let (targetSurface, owner) = try resolveSurfaceAndController(
            pane: params.pane,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )
        let direction = try parseSplitDirection(params.direction ?? "right")
        let shouldFocus = params.focus ?? true
        let explicitCommand = params.command
        let hasExplicitCommand = explicitCommand.map { !$0.isEmpty } ?? false
        let persist = params.persist ?? false

        var config = try makeSurfaceConfiguration(
            cwd: params.cwd ?? (hasExplicitCommand ? nil : targetSurface.pwd),
            command: explicitCommand,
            env: params.env,
            waitAfterCommand: waitAfterCommand,
            persist: persist,
            context: GHOSTTY_SURFACE_CONTEXT_SPLIT
        )
        if let terminalController = owner as? TerminalController {
            config = TerminalController.injectingSessionID(terminalController.tabSessionID, into: config) ?? config
        }

        guard let ghosttyApp = owner.ghostty.app else {
            throw OMGControlError.unavailable("Ghostty app is not initialized")
        }

        let ratio = params.ratio.map { min(max($0, 0.1), 0.9) } ?? 0.5
        let targetSize: CGSize?
        if targetSurface.frame.width.isFinite, targetSurface.frame.height.isFinite,
           targetSurface.frame.width > 20, targetSurface.frame.height > 20 {
            switch direction {
            case .left, .right:
                targetSize = CGSize(width: max(20, (targetSurface.frame.width - 1) * ratio), height: targetSurface.frame.height)
            case .up, .down:
                targetSize = CGSize(width: targetSurface.frame.width, height: max(20, (targetSurface.frame.height - 1) * ratio))
            }
        } else {
            targetSize = nil
        }

        // Bypass TerminalController.newSplit's SSH/Agent inheritance when launching
        // an explicit command or control-plane split without persist.
        let newView: Ghostty.SurfaceView
        if !hasExplicitCommand && params.ratio == nil && shouldFocus && persist {
            guard let split = owner.newSplit(at: targetSurface, direction: direction, baseConfig: config) else {
                throw OMGControlError.failed("Failed to split pane")
            }
            newView = split
        } else {
            newView = Ghostty.SurfaceView(ghosttyApp, baseConfig: config, initialSize: targetSize)
            let newTree: SplitTree<Ghostty.SurfaceView>
            do {
                newTree = try owner.surfaceTree.inserting(view: newView, at: targetSurface, direction: direction, ratio: ratio)
            } catch {
                throw OMGControlError.failed("Failed to insert split: \(error.localizedDescription)")
            }
            owner.replaceSurfaceTree(
                newTree,
                moveFocusTo: shouldFocus ? newView : targetSurface,
                moveFocusFrom: shouldFocus ? targetSurface : nil,
                undoAction: "New Split"
            )
        }

        let snapshot = coordinator.store.snapshot
        let terminalController = owner as? TerminalController
        let paneInfo = makePaneInfo(newView, in: terminalController, snapshot: snapshot)
        return (paneInfo, paneInfo.tabID, paneInfo.windowID)
    }

    func focusPane(id: String) throws -> OMGControlPaneInfo {
        let (surface, owner) = try resolveSurfaceAndController(pane: id, callerPane: nil, callerTab: nil)
        guard TerminalFocusRouter.focus(surface: surface, activateApp: true) else {
            throw OMGControlError.failed("Could not focus pane `\(id)`")
        }
        return makePaneInfo(surface, in: owner as? TerminalController, snapshot: coordinator.store.snapshot)
    }

    func closePane(_ params: OMGControlPaneTargetParams) throws -> String {
        let (surface, owner) = try resolveSurfaceAndController(
            pane: params.pane,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )
        let paneID = surface.id.uuidString
        owner.closeSurface(surface, withConfirmation: params.force != true)
        return paneID
    }

    func zoomPane(_ params: OMGControlPaneZoomParams) throws -> (paneID: String, isZoomed: Bool) {
        let (surface, owner) = try resolveSurfaceAndController(
            pane: params.pane,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )
        guard let targetNode = owner.surfaceTree.root?.node(view: surface) else {
            throw OMGControlError.notFound("Pane `\(surface.id.uuidString)` not found in split tree")
        }
        let state = (params.state ?? "toggle").lowercased()
        let shouldZoom: Bool
        switch state {
        case "on": shouldZoom = true
        case "off": shouldZoom = false
        case "toggle": shouldZoom = (owner.surfaceTree.zoomed != targetNode)
        default:
            throw OMGControlError.invalidParams("`state` must be one of on, off, toggle")
        }
        owner.surfaceTree = SplitTree(
            root: owner.surfaceTree.root,
            zoomed: shouldZoom ? targetNode : nil
        )
        return (surface.id.uuidString, owner.surfaceTree.zoomed == targetNode)
    }

    func sendToPane(_ params: OMGControlPaneSendParams) throws -> (paneID: String, sentBytes: Int) {
        let (surface, _) = try resolveSurfaceAndController(
            pane: params.pane,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )
        try enforceProgrammaticAccess(for: surface, operation: "pane.send")
        guard let model = surface.surfaceModel else {
            throw OMGControlError.failed("Pane `\(surface.id.uuidString)` has no active terminal surface")
        }

        var sentBytes = 0
        if let text = params.text, !text.isEmpty {
            if params.bracketedPaste == true {
                model.sendText("\u{1B}[200~" + text + "\u{1B}[201~")
            } else {
                model.sendText(text)
            }
            sentBytes += text.utf8.count
        }
        if let keys = params.keys {
            for keyName in keys {
                let event = try parseKeyEvent(keyName)
                model.sendKeyEvent(event)
                sentBytes += 1
            }
        }
        if params.enter == true {
            model.sendKeyEvent(.init(key: .enter))
            sentBytes += 1
        }
        return (surface.id.uuidString, sentBytes)
    }

    func readPane(_ params: OMGControlPaneReadParams) throws -> OMGControlPaneReadResult {
        let (surface, _) = try resolveSurfaceAndController(
            pane: params.pane,
            callerPane: params.callerPane,
            callerTab: params.callerTab
        )
        try enforceProgrammaticAccess(for: surface, operation: "pane.read")
        let scope = (params.scope ?? "viewport").lowercased()
        guard scope == "viewport" || scope == "scrollback" else {
            throw OMGControlError.invalidParams("`scope` must be `viewport` or `scrollback`")
        }
        let rawText = readSurfaceText(surface, scrollback: scope == "scrollback")
        let bounded = OMGControlTextBounds.bound(rawText, lines: params.lines, maxBytes: params.maxBytes)
        let cols = Int(surface.surfaceSize?.columns ?? 0)
        let rows = Int(surface.surfaceSize?.rows ?? 0)
        return OMGControlPaneReadResult(
            paneID: surface.id.uuidString,
            scope: scope,
            text: bounded.text,
            truncated: bounded.truncated,
            cols: cols,
            rows: rows
        )
    }

    func paneInfo(id: String?, callerPane: String?, callerTab: String?) -> OMGControlPaneInfo? {
        guard let (surface, owner) = try? resolveSurfaceAndController(
            pane: id,
            callerPane: callerPane,
            callerTab: callerTab
        ) else {
            return nil
        }
        return makePaneInfo(surface, in: owner as? TerminalController, snapshot: coordinator.store.snapshot)
    }

    func readPaneOutputIfAllowed(paneID: UUID, lines: Int?, maxBytes: Int?) -> (text: String, truncated: Bool)? {
        guard let surface = TerminalFocusRouter.findSurface(forUUID: paneID),
              !surface.blocksProgrammaticInput,
              !surface.readonly else {
            return nil
        }
        let raw = readSurfaceText(surface, scrollback: true)
        return OMGControlTextBounds.bound(raw, lines: lines, maxBytes: maxBytes)
    }

    // MARK: Quick Terminal

    func quickTerminal(action: QuickTerminalControlAction) throws -> Bool {
        guard let delegate = appDelegate else {
            throw OMGControlError.unavailable("AppDelegate is not available")
        }
        let quick = delegate.quickController
        switch action {
        case .toggle:
            quick.toggle()
        case .show:
            if !quick.visible { quick.animateIn() }
        case .hide:
            if quick.visible { quick.animateOut() }
        }
        return quick.visible
    }

    func insertQuickInputDraft(text: String, paneID: String?, replace: Bool) throws -> String {
        let (surface, owner) = try resolveSurfaceAndController(
            pane: paneID,
            callerPane: nil,
            callerTab: nil
        )
        guard let controller = owner as? TerminalController else {
            throw OMGControlError.unsupported("QuickInput is only supported on terminal tab panes")
        }
        if !controller.quickInputModel.isPresented || controller.quickInputModel.targetSurfaceID != surface.id {
            controller.presentQuickInput(for: surface, requestFocus: false)
        }
        if controller.quickInputModel.isEditingQueuedItem {
            controller.quickInputModel.cancelQueuedItemEdit()
        }
        // Draft-only insertion: never submits to PTY (docs/omg-extensibility-design.md Section 9.6).
        controller.quickInputModel.useHistoryText(text, mode: replace ? .replace : .append)
        return surface.id.uuidString
    }

    // MARK: - Private Helpers

    private func enforceProgrammaticAccess(for surface: Ghostty.SurfaceView, operation: String) throws {
        if surface.blocksProgrammaticInput {
            throw OMGControlError.blocked("`\(operation)` rejected: pane is in secure/password input mode")
        }
        if surface.readonly {
            throw OMGControlError.blocked("`\(operation)` rejected: pane is read-only")
        }
    }

    private func readSurfaceText(_ surfaceView: Ghostty.SurfaceView, scrollback: Bool) -> String {
        guard let surface = surfaceView.surface else { return "" }
        var text = ghostty_text_s()
        let tag: ghostty_point_tag_e = scrollback ? GHOSTTY_POINT_SCREEN : GHOSTTY_POINT_VIEWPORT
        let sel = ghostty_selection_s(
            top_left: ghostty_point_s(tag: tag, coord: GHOSTTY_POINT_COORD_TOP_LEFT, x: 0, y: 0),
            bottom_right: ghostty_point_s(tag: tag, coord: GHOSTTY_POINT_COORD_BOTTOM_RIGHT, x: 0, y: 0),
            rectangle: false
        )
        guard ghostty_surface_read_text(surface, sel, &text) else { return "" }
        defer { ghostty_surface_free_text(surface, &text) }
        guard let ptr = text.text else { return "" }
        return String(cString: ptr)
    }

    private func makeSurfaceConfiguration(
        cwd: String?,
        command: [String]?,
        env: [String: String]?,
        waitAfterCommand: Bool,
        persist: Bool,
        context: ghostty_surface_context_e
    ) throws -> Ghostty.SurfaceConfiguration {
        var config = Ghostty.SurfaceConfiguration()
        config.context = context
        config.waitAfterCommand = waitAfterCommand
        if let cwd {
            guard cwd.hasPrefix("/"), cwd.utf8.count <= 4_096, !cwd.contains("\0") else {
                throw OMGControlError.invalidParams("`cwd` must be an absolute path")
            }
            config.workingDirectory = cwd
        }
        if let env {
            for (k, v) in env {
                guard !k.isEmpty, !k.contains("="), !k.contains("\0"), !v.contains("\0") else {
                    throw OMGControlError.invalidParams("Invalid environment variable `\(k)`")
                }
                config.environmentVariables[k] = v
            }
        }
        if let command, !command.isEmpty {
            config.command = OMGControlCommandWrapper.wrappedCommand(command)
            if !persist {
                // Skip automatic omgd wrapping unless explicitly requested with persist: true.
                config.environmentVariables["OMG_DISABLE_LOCAL_RUNTIME"] = "1"
            }
        }
        return config
    }

    private func parseSplitDirection(_ raw: String) throws -> SplitTree<Ghostty.SurfaceView>.NewDirection {
        switch raw.lowercased() {
        case "right": .right
        case "down": .down
        case "left": .left
        case "up": .up
        default:
            throw OMGControlError.invalidParams("`direction` must be one of right, down, left, up")
        }
    }

    private func parseKeyEvent(_ raw: String) throws -> Ghostty.Input.KeyEvent {
        let parts = raw.lowercased().split(separator: "+").map(String.init)
        guard let keyPart = parts.last, !keyPart.isEmpty else {
            throw OMGControlError.invalidParams("Empty key specification")
        }
        var mods = Ghostty.Input.Mods()
        for mod in parts.dropLast() {
            switch mod {
            case "ctrl", "control": mods.insert(.ctrl)
            case "alt", "opt", "option", "meta": mods.insert(.alt)
            case "shift": mods.insert(.shift)
            case "cmd", "super", "command": mods.insert(.super)
            default:
                throw OMGControlError.invalidParams("Unknown key modifier `\(mod)`")
            }
        }
        let key: Ghostty.Input.Key
        switch keyPart {
        case "enter", "return": key = .enter
        case "tab": key = .tab
        case "esc", "escape": key = .escape
        case "backspace", "bs": key = .backspace
        case "delete", "del": key = .delete
        case "space": key = .space
        case "up": key = .arrowUp
        case "down": key = .arrowDown
        case "left": key = .arrowLeft
        case "right": key = .arrowRight
        case "home": key = .home
        case "end": key = .end
        case "pageup", "pgup": key = .pageUp
        case "pagedown", "pgdn": key = .pageDown
        default:
            if keyPart.count == 1, let single = Ghostty.Input.Key(rawValue: keyPart) {
                key = single
            } else if let named = Ghostty.Input.Key(rawValue: keyPart) {
                key = named
            } else {
                throw OMGControlError.invalidParams("Unsupported key `\(raw)`")
            }
        }
        return Ghostty.Input.KeyEvent(key: key, action: .press, mods: mods)
    }

    private func resolveWorkspace(_ identifier: String) throws -> TerminalWorkspace {
        let workspaces = coordinator.store.workspaces
        if let uuid = UUID(uuidString: identifier),
           let byID = workspaces.first(where: { $0.id == uuid }) {
            return byID
        }
        if let byExactName = workspaces.first(where: { $0.name == identifier }) {
            return byExactName
        }
        if let byCaseInsensitive = workspaces.first(where: { $0.name.caseInsensitiveCompare(identifier) == .orderedSame }) {
            return byCaseInsensitive
        }
        throw OMGControlError.notFound("Workspace `\(identifier)` not found")
    }

    private func activeController() -> TerminalController? {
        TerminalController.preferredParent
            ?? TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).first(where: { !$0.workspacePresentationIsParked })
            ?? TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).first
    }

    private func resolveWindowController(window: String?, callerPane: String?, callerTab: String?) throws -> TerminalController {
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        if let window {
            guard let uuid = UUID(uuidString: window) else {
                throw OMGControlError.invalidParams("Invalid window ID `\(window)`")
            }
            if let match = controllers.first(where: { $0.windowSessionID == uuid && !$0.workspacePresentationIsParked })
                ?? controllers.first(where: { $0.windowSessionID == uuid }) {
                return match
            }
            throw OMGControlError.notFound("Window `\(window)` not found")
        }
        if let callerPane, let uuid = UUID(uuidString: callerPane),
           let surface = TerminalFocusRouter.findSurface(forUUID: uuid),
           let owner = TerminalFocusRouter.controller(owning: surface) as? TerminalController {
            return owner
        }
        if let callerTab, let uuid = UUID(uuidString: callerTab),
           let match = controllers.first(where: { $0.tabSessionID == uuid }) {
            return match
        }
        if let active = activeController() {
            return active
        }
        throw OMGControlError.unavailable("No terminal window available")
    }

    private func resolveTabController(tab: String?, callerPane: String?, callerTab: String?) throws -> TerminalController {
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        if let tab {
            guard let uuid = UUID(uuidString: tab) else {
                throw OMGControlError.invalidParams("Invalid tab ID `\(tab)`")
            }
            if let match = controllers.first(where: { $0.tabSessionID == uuid }) {
                return match
            }
            throw OMGControlError.notFound("Tab `\(tab)` not found")
        }
        if let callerPane, let uuid = UUID(uuidString: callerPane),
           let surface = TerminalFocusRouter.findSurface(forUUID: uuid),
           let owner = TerminalFocusRouter.controller(owning: surface) as? TerminalController {
            return owner
        }
        if let callerTab, let uuid = UUID(uuidString: callerTab),
           let match = controllers.first(where: { $0.tabSessionID == uuid }) {
            return match
        }
        if let active = activeController() {
            return active
        }
        throw OMGControlError.unavailable("No terminal tab available")
    }

    private func resolveSurfaceAndController(
        pane: String?,
        callerPane: String?,
        callerTab: String?
    ) throws -> (Ghostty.SurfaceView, BaseTerminalController) {
        if let pane {
            guard let uuid = UUID(uuidString: pane) else {
                throw OMGControlError.invalidParams("Invalid pane ID `\(pane)`")
            }
            guard let surface = TerminalFocusRouter.findSurface(forUUID: uuid),
                  let owner = TerminalFocusRouter.controller(owning: surface) else {
                throw OMGControlError.notFound("Pane `\(pane)` not found")
            }
            return (surface, owner)
        }
        if let callerPane, let uuid = UUID(uuidString: callerPane),
           let surface = TerminalFocusRouter.findSurface(forUUID: uuid),
           let owner = TerminalFocusRouter.controller(owning: surface) {
            return (surface, owner)
        }
        if let callerTab, let uuid = UUID(uuidString: callerTab),
           let controller = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).first(where: { $0.tabSessionID == uuid }),
           let surface = controller.focusedSurface ?? controller.surfaceTree.first {
            return (surface, controller)
        }
        if let active = activeController(),
           let surface = active.focusedSurface ?? active.surfaceTree.first {
            return (surface, active)
        }
        throw OMGControlError.unavailable("No terminal pane available")
    }

    private func workspaceID(for controller: TerminalController, snapshot: TerminalWorkspaceState) -> UUID {
        snapshot.owner(of: controller.tabSessionID)?.workspace ?? controller.workspaceID
    }

    private func tabIndex(of controller: TerminalController, snapshot: TerminalWorkspaceState, fallback: Int = 0) -> Int {
        if let owner = snapshot.owner(of: controller.tabSessionID),
           let tabs = snapshot.windows?[owner.window]?.groups[owner.workspace]?.tabs,
           let idx = tabs.firstIndex(of: controller.tabSessionID) {
            return idx
        }
        return fallback
    }

    private func makeTabInfo(
        _ controller: TerminalController,
        index: Int,
        snapshot: TerminalWorkspaceState
    ) -> OMGControlTabInfo {
        let wsID = workspaceID(for: controller, snapshot: snapshot)
        let wsName = snapshot.workspaces.first(where: { $0.id == wsID })?.name
        let isParked = controller.workspacePresentationIsParked || snapshot.isParked(controller.tabSessionID)
        let isSelected = !isParked && (controller.window?.tabGroup?.selectedWindow === controller.window || controller.window?.tabGroup == nil)
        let panes = controller.allTabSurfaces
        return OMGControlTabInfo(
            id: controller.tabSessionID.uuidString,
            windowID: controller.windowSessionID.uuidString,
            workspaceID: wsID.uuidString,
            workspaceName: wsName,
            title: controller.window?.title ?? controller.focusedSurface?.title ?? "",
            index: index,
            isSelected: isSelected,
            isFocused: controller.window?.isKeyWindow == true,
            isParked: isParked,
            paneCount: panes.count,
            activePaneID: (controller.focusedSurface ?? panes.first)?.id.uuidString
        )
    }

    private func makePaneInfo(
        _ surface: Ghostty.SurfaceView,
        in controller: TerminalController?,
        snapshot: TerminalWorkspaceState
    ) -> OMGControlPaneInfo {
        let wsID = controller.map { workspaceID(for: $0, snapshot: snapshot) }
        let wsName = wsID.flatMap { id in snapshot.workspaces.first(where: { $0.id == id })?.name }
        let isParked = controller.map { $0.workspacePresentationIsParked || snapshot.isParked($0.tabSessionID) } ?? false
        let isZoomed: Bool = if let controller, let node = controller.surfaceTree.root?.node(view: surface) {
            controller.surfaceTree.zoomed == node
        } else {
            false
        }
        return OMGControlPaneInfo(
            id: surface.id.uuidString,
            tabID: controller?.tabSessionID.uuidString ?? "quick-terminal",
            windowID: controller?.windowSessionID.uuidString,
            workspaceID: wsID?.uuidString,
            workspaceName: wsName,
            title: surface.title,
            cwd: surface.pwd,
            isFocused: surface.focused,
            isZoomed: isZoomed,
            isReadonly: surface.readonly,
            isParked: isParked,
            processExited: surface.processExited,
            blocksProgrammaticInput: surface.blocksProgrammaticInput,
            cols: surface.surfaceSize.map { Int($0.columns) },
            rows: surface.surfaceSize.map { Int($0.rows) }
        )
    }

    // MARK: Floating Layers & omgd Sessions (Phase 4)

    func liveLayerStack(forTabID tabID: String?) throws -> TabLayerStack? {
        let controller = try resolveTabController(tab: tabID, callerPane: nil, callerTab: nil)
        return controller.tabLayerStack
    }

    func allLiveLayerStacks() -> [TabLayerStack] {
        TerminalFocusRouter.allTerminalControllers(coordinator: coordinator).map(\.tabLayerStack)
    }

    func allLiveControllers() -> [TerminalController] {
        TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
    }

    func moveTab(_ params: OMGControlTabMoveParams) throws -> OMGControlTabInfo {
        let controller = try resolveTabController(tab: params.tabID, callerPane: nil, callerTab: nil)
        if let workspaceID = params.workspaceID, !workspaceID.isEmpty {
            _ = try switchWorkspace(workspaceID)
        }
        if let index = params.index,
           let window = controller.window,
           let tabGroup = window.tabGroup {
            let clamped = max(0, min(index, max(0, tabGroup.windows.count - 1)))
            if let currentIdx = tabGroup.windows.firstIndex(of: window), currentIdx != clamped {
                tabGroup.removeWindow(window)
                tabGroup.addWindow(window)
            }
        }
        return try focusTab(id: controller.tabSessionID.uuidString)
    }

    func listOmgdSessions(_ params: OMGControlSessionListParams) throws -> [OMGControlSessionInfo] {
        let includeDetached = params.includeDetached ?? true
        let stateFilter = params.state?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)

        var sessions: [OMGControlSessionInfo] = []
        var seenIDs: Set<String> = []

        for controller in controllers {
            let tabID = controller.tabSessionID.uuidString
            for surface in controller.allTabSurfaces {
                guard let descriptor = surface.runtimeDescriptor else { continue }
                let sessionID = surface.id.uuidString
                guard seenIDs.insert(sessionID).inserted else { continue }
                let layerID = controller.tabLayerStack.layer(containingSurface: surface)?.id.uuidString
                let state = surface.processExited ? "exited" : "running"
                if let stateFilter, !stateFilter.isEmpty, state != stateFilter { continue }
                sessions.append(OMGControlSessionInfo(
                    id: sessionID,
                    title: surface.title,
                    cwd: surface.pwd,
                    command: descriptor.identity,
                    state: state,
                    attached: true,
                    paneID: sessionID,
                    tabID: tabID,
                    layerID: layerID,
                    pid: nil,
                    createdAtMs: nil
                ))
            }
        }

        if includeDetached {
            // Also expose any detached persisted omgd layer blocks not currently attached to a live surface.
            for controller in controllers {
                let tabID = controller.tabSessionID.uuidString
                for layer in controller.tabLayerStack.layers {
                    for leaf in layer.layout.leaves where leaf.isOmgdSession {
                        let sessionID = leaf.sessionID ?? leaf.id.uuidString
                        guard seenIDs.insert(sessionID).inserted else { continue }
                        let state = "detached"
                        if let stateFilter, !stateFilter.isEmpty, state != stateFilter { continue }
                        sessions.append(OMGControlSessionInfo(
                            id: sessionID,
                            title: leaf.label,
                            cwd: nil,
                            command: nil,
                            state: state,
                            attached: false,
                            paneID: nil,
                            tabID: tabID,
                            layerID: layer.id.uuidString,
                            pid: nil,
                            createdAtMs: nil
                        ))
                    }
                }
            }
        }

        return sessions
    }

    func attachOmgdSession(
        _ params: OMGControlSessionAttachParams,
        owner: String?,
        ownerConnectionID: ObjectIdentifier?
    ) throws -> OMGControlJSON {
        let trimmedID = params.sessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedID.isEmpty else {
            throw OMGControlError.invalidParams("`session_id` must not be empty")
        }
        let target = params.target?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "layer"
        switch target {
        case "layer":
            let controller = try resolveTabController(tab: params.tabID, callerPane: nil, callerTab: nil)
            let bounds = params.bounds ?? TabLayerBounds(x: 0.1, y: 0.1, width: 0.8, height: 0.8)
            let blockID = UUID(uuidString: trimmedID) ?? UUID()
            let leaf = OMGBlockLeaf(
                id: blockID,
                flavor: .terminal,
                label: params.key ?? "Session",
                options: [
                    "session": .string("attach"),
                    "session_id": .string(trimmedID),
                ]
            )
            let layer = try controller.tabLayerStack.open(
                bounds: bounds,
                layout: OMGBlockTree(root: .block(leaf)),
                options: TabLayerOptions(
                    onClose: .detach,
                    persist: true,
                    focus: params.focus ?? true,
                    key: params.key
                ),
                owner: owner,
                ownerConnectionID: ownerConnectionID
            )
            let zIndex = controller.tabLayerStack.zIndex(of: layer.id) ?? 0
            let info = OMGControlLayerInfo.from(
                layer: layer,
                zIndex: zIndex,
                isFocused: controller.tabLayerStack.focusedLayerID == layer.id
            )
            return .object([
                "attached": .bool(true),
                "session_id": .string(trimmedID),
                "target": .string("layer"),
                "layer": try OMGControlJSON.from(info),
            ])
        case "tab":
            let created = try newTab(OMGControlTabNewParams(focus: params.focus))
            return .object([
                "attached": .bool(true),
                "session_id": .string(trimmedID),
                "target": .string("tab"),
                "tab_id": .string(created.tab.id),
                "pane_id": .string(created.pane.id),
            ])
        case "split":
            let created = try splitPane(
                OMGControlPaneSplitParams(
                    pane: params.paneID,
                    direction: params.direction ?? "right",
                    focus: params.focus
                ),
                waitAfterCommand: false
            )
            return .object([
                "attached": .bool(true),
                "session_id": .string(trimmedID),
                "target": .string("split"),
                "tab_id": .string(created.tabID),
                "pane_id": .string(created.pane.id),
            ])
        default:
            throw OMGControlError.invalidParams("Unsupported session.attach target `\(target)`")
        }
    }

    func terminateOmgdSession(_ params: OMGControlSessionTerminateParams) throws -> OMGControlSessionTerminateResult {
        let trimmedID = params.sessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedID.isEmpty else {
            throw OMGControlError.invalidParams("`session_id` must not be empty")
        }
        guard let uuid = UUID(uuidString: trimmedID) else {
            throw OMGControlError.notFound("omgd session `\(trimmedID)` not found")
        }

        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: coordinator)
        for controller in controllers {
            if let surface = controller.tabSurface(id: uuid) {
                if controller.tabLayerStack.layer(containingSurface: surface) != nil {
                    _ = controller.tabLayerStack.handleTerminalBlockClosed(blockID: uuid)
                } else {
                    _ = try? closePane(OMGControlPaneTargetParams(pane: trimmedID, force: params.force ?? true))
                }
                return OMGControlSessionTerminateResult(terminated: true, sessionID: trimmedID)
            }
            for layer in controller.tabLayerStack.layers {
                if let leaf = layer.layout.leaves.first(where: { $0.id == uuid || $0.sessionID == trimmedID }) {
                    _ = controller.tabLayerStack.handleTerminalBlockClosed(blockID: leaf.id)
                    return OMGControlSessionTerminateResult(terminated: true, sessionID: trimmedID)
                }
            }
        }
        throw OMGControlError.notFound("omgd session `\(trimmedID)` not found")
    }
}
