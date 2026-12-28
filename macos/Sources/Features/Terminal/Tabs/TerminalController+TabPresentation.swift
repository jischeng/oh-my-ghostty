import AppKit
import GhosttyKit
import IOSurface
import SwiftUI

extension TerminalController {
    var isSelectedForTabLayout: Bool {
        guard !workspacePresentationIsParked, !workspaceCoordinator.isTerminating,
              isWindowLoaded, isAvailableForWorkspace, let window else { return false }
        if let group = tabLayoutState.nativeTabGroup {
            let members = group.windows
            if members.contains(window) {
                return members.count == 1 || group.selectedWindow === window
            }
        }
        return window.isKeyWindow || selectedTabID == nil || selectedTabID == ObjectIdentifier(self)
    }

    func resumeHibernatedPanesForSelection(in group: NSWindowTabGroup?) {
        guard let window, let group, window.tabGroup === group,
              let outgoing = group.selectedWindow, outgoing !== window,
              let source = outgoing.windowController as? TerminalController,
              source.isControllerPresentingSurfaces,
              isAvailableForWorkspace, !workspacePresentationIsParked,
              !window.isMiniaturized, !NSApp.isHidden else { return }
        for pane in surfaceTree where pane.window === window && !pane.isHiddenOrHasHiddenAncestor {
            if let image = pane.layer?.contents as? IOSurface, image.width > 1, image.height > 1 { continue }
            guard Self.evaluateSurfaceVisibility(
                viewID: pane.id,
                isControllerPresenting: true,
                zoomedNode: surfaceTree.zoomed,
                editorWorkspaceStore: editorWorkspaceStore
            ) else { continue }
            pane.updateSurfaceOcclusion(visible: true, hibernationEligible: false)
        }
    }

    func reconcileTabSelectionOcclusion(inheritingVisibility: Bool) {
        guard inheritingVisibility, surfaceTree.contains(where: \.isWindowVisible),
              let window, window.isKeyWindow, window.isOnActiveSpace,
              window.tabGroup?.isOverviewVisible != true, !MissionControlPresentationMonitor.shared.isMissionControlActive,
              isControllerRetainingPresentedSurfaces, !window.occlusionState.contains(.visible) else {
            syncSurfaceTreeOcclusionState()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            guard let self, !isControllerPresentingSurfaces else { return }
            syncSurfaceTreeOcclusionState()
        }
    }

    /// Native fullscreen attachment and SwiftUI container registration finish
    /// on subsequent run-loop turns. Repair only the still-selected live pane;
    /// a rapid second switch or a user tab selection supersedes this work.
    func finishWorkspacePresentation(attempt: Int = 0, generation: UInt64? = nil) {
        let generation = generation ?? workspacePresentationGeneration
        guard generation == workspacePresentationGeneration,
              !workspaceCoordinator.isTerminating,
              !workspaceCoordinator.native.transitioningWindows.contains(windowSessionID),
              isAvailableForWorkspace, !workspacePresentationIsParked,
              let window, window.isSelectedInTabGroup else { return }
        if attempt == 0 { (window as? TerminalWindow)?.omgTabChrome?.schedule() }
        window.contentView?.superview?.layoutSubtreeIfNeeded()
        refreshWorkspaceTabs()
        tabLayoutState.sidebarHost.presentSelectedWindow(updateContent: true)
        if window.isKeyWindow, let surface = focusedSurface ?? surfaceTree.first,
           surface.window === window, window.firstResponder === window || window.firstResponder == nil {
            window.makeFirstResponder(surface)
        }
        prepareWorkspaceFrame()
        window.contentView?.displayIfNeeded()
        let sidebarReady = !sidebarIsShowing || tabLayoutState.sidebarHost.liveView?.window === window
        let surfaceReady = (focusedSurface ?? surfaceTree.first)?.window === window
        guard attempt < 10, attempt == 0 || !sidebarReady || !surfaceReady else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + (attempt == 0 ? 0 : 0.02)) { [weak self] in
            self?.finishWorkspacePresentation(attempt: attempt + 1, generation: generation)
        }
    }

    /// The final sidebar/layout can differ from the intermediate mixed native
    /// tab group. Fill the terminal at that final geometry before exposing it.
    func prepareWorkspaceFrame() {
        guard let targetWindow = window else { return }
        targetWindow.contentView?.superview?.layoutSubtreeIfNeeded()
        drawMissingFrames(in: targetWindow)
    }

    private func drawMissingFrames(in targetWindow: NSWindow) {
        for view in surfaceTree {
            guard view.window === targetWindow, !view.isHiddenOrHasHiddenAncestor,
                  let layer = view.layer, let surface = view.surface else { continue }
            let width = Int((layer.bounds.width * layer.contentsScale).rounded(.down))
            let height = Int((layer.bounds.height * layer.contentsScale).rounded(.down))
            guard width > 0, height > 0 else { continue }
            if let image = layer.contents as? IOSurface, image.width == width, image.height == height { continue }
            ghostty_surface_draw(surface)
        }
    }

    /// AppKit gives a newly attached tab its fullscreen content rect only when
    /// selecting it. Keep that selection, the sidebar handoff, and the first
    /// correctly sized terminal frame in one nonanimated presentation update.
    func withNewTabPresentation(
        from outgoingWindow: NSWindow?,
        selectRetained: (() -> Bool)? = nil,
        show: () -> Bool
    ) -> Bool {
        guard let targetWindow = window, let outgoingWindow,
              targetWindow !== outgoingWindow,
              targetWindow.tabGroup === outgoingWindow.tabGroup else {
            let shown = show()
            if shown, tabLayout == .vertical { Self.refreshTabs(in: window?.tabGroup) }
            return shown
        }

        if !outgoingWindow.styleMask.contains(.fullScreen), let selectRetained {
            guard selectRetained() else { return false }
            syncTabPresentationAppearance()
            if tabLayout == .vertical { Self.refreshTabs(in: targetWindow.tabGroup) }
            prepareTabPresentation(from: outgoingWindow)
            targetWindow.contentView?.displayIfNeeded()
            return true
        }

        guard outgoingWindow.styleMask.contains(.fullScreen) else {
            let shown = show()
            if shown, tabLayout == .vertical { Self.refreshTabs(in: targetWindow.tabGroup) }
            return shown
        }

        // This is a tab replacement inside an existing fullscreen space, not
        // an independently opening window. Restore the normal behavior afterward.
        let animationBehavior = targetWindow.animationBehavior
        targetWindow.animationBehavior = .none
        defer { targetWindow.animationBehavior = animationBehavior }

        var shown = false
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }

            // A hidden window has not run TerminalWindow.syncAppearance yet.
            // Give AppKit the group's background before it exposes the window.
            targetWindow.backgroundColor = outgoingWindow.backgroundColor
            targetWindow.isOpaque = outgoingWindow.isOpaque
            shown = show()
            guard shown else { return }
            syncTabPresentationAppearance()
            if tabLayout == .vertical { Self.refreshTabs(in: targetWindow.tabGroup) }
            prepareTabPresentation(from: outgoingWindow)
            targetWindow.contentView?.displayIfNeeded()
        }
        return shown
    }

    /// Synchronously ensures the target tab's `TerminalShellNativeView` has its
    /// `leadingSidebarContainer` created, sized, and registered with the shared
    /// `VerticalTabSidebarHost` before a native tab switch exposes this window.
    func prepareLeadingSidebarForPresentation(in tabGroup: NSWindowTabGroup? = nil) {
        guard !TerminalWorkspacePresentation.isChanging,
              !workspacePresentationIsParked,
              supportsSidebar,
              let targetWindow = window,
              let shell = targetWindow.contentView?.firstDescendantTerminalShell(),
              let statusStore = (NSApp.delegate as? AppDelegate)?.tabActivities else { return }
        let resolvedGroup = tabGroup ?? targetWindow.tabGroup
        let sharedState = resolvedGroup?.ghosttyTerminalShellLayoutState ?? tabLayoutState
        if tabLayoutState !== sharedState {
            tabLayoutState = sharedState
        }
        let spec = NativeLeadingSidebarSpec(
            configuration: NativeTabSidebarConfiguration(
                controller: self,
                layoutState: sharedState,
                statusStore: statusStore,
                backgroundColor: NSColor(terminalBackgroundColor),
                backgroundOpacity: 0
            ),
            divider: AnyView(VerticalTabSidebarDivider(
                controller: self,
                layoutState: sharedState,
                color: sidebarDividerColor,
                background: .clear
            ))
        )
        let appDelegate = NSApp.delegate as? AppDelegate
        let trailingVisible = sharedState.isInspectorVisible
            && (appDelegate?.inspectorRegistry.isEmpty == false)
        let trailingWidth = sharedState.effectiveInspectorWidth
        shell.prepareLeadingSidebarForPresentation(
            leadingWidth: sharedState.sidebarWidth + TerminalShellStyle.dividerWidth,
            leadingVisible: sharedState.isSidebarVisible,
            trailingWidth: trailingWidth,
            trailingVisible: trailingVisible,
            layoutStateID: ObjectIdentifier(sharedState),
            leadingToggleGeneration: sharedState.sidebarToggleGeneration,
            trailingToggleGeneration: sharedState.inspectorToggleGeneration,
            background: NSColor(terminalChromeBackground),
            spec: spec
        )
    }

    private func canReuseTabGeometry(in target: NSWindow, replacing outgoing: NSWindow) -> Bool {
        guard presentingVerticalTab, !target.styleMask.contains(.fullScreen),
              !target.inLiveResize, !outgoing.inLiveResize,
              target.frame == outgoing.frame, target.backingScaleFactor == outgoing.backingScaleFactor,
              let content = target.contentView, !content.bounds.isEmpty,
              content.bounds.size == outgoing.contentView?.bounds.size,
              target.contentLayoutRect.size == outgoing.contentLayoutRect.size,
              surfaceTree.first != nil else { return false }
        return surfaceTree.allSatisfy { pane in
            guard pane.window === target, let layer = pane.layer,
                  let image = layer.contents as? IOSurface, image.width > 1, image.height > 1 else { return false }
            return image.width == Int((layer.bounds.width * layer.contentsScale).rounded(.down)) &&
                image.height == Int((layer.bounds.height * layer.contentsScale).rounded(.down))
        }
    }

    /// Prepare only the tab about to replace the closing/selected window. Hidden
    /// tabs retain their last IOSurface, which may predate a window enlargement.
    /// Its top-left gravity leaves the newly exposed area transparent until a
    /// new frame arrives, so layout and fill that frame before AppKit reveals it.
    func prepareTabPresentation(from outgoingWindow: NSWindow) {
        guard let targetWindow = window, targetWindow !== outgoingWindow,
              outgoingWindow.tabGroup?.windows.contains(targetWindow) == true else { return }

        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            let reuseGeometry = canReuseTabGeometry(in: targetWindow, replacing: outgoingWindow)
            if !targetWindow.styleMask.contains(.fullScreen), targetWindow.frame != outgoingWindow.frame {
                targetWindow.setFrame(outgoingWindow.frame, display: false)
            }
            if !reuseGeometry {
                targetWindow.contentView?.superview?.layoutSubtreeIfNeeded()
            }
            prepareLeadingSidebarForPresentation(in: outgoingWindow.tabGroup ?? targetWindow.tabGroup)

            drawMissingFrames(in: targetWindow)
        }
    }
}
