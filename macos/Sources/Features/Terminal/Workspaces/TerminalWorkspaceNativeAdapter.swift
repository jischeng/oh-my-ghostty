import AppKit

/// All native workspace topology changes pass this boundary. The model is
/// committed only after apply succeeds. Injected operations exercise real
/// rollback without depending on AppKit throwing an Objective-C exception.
@MainActor
final class TerminalWorkspaceNativeAdapter {
    struct Group {
        var members: [TerminalController]
        var selected: TerminalController
        var tabLayout: Ghostty.Config.MacOSTabLayout
        var visible: Bool
        var layout: VerticalTabWindowLayoutState
        var scrollOffset: Double?
    }

    var attach: (NSWindow, NSWindow, NSWindow.OrderingMode) -> Bool = {
        $0.addTabbedWindowSafely($1, ordered: $2)
    }
    var show: (TerminalController) -> Bool = { $0.showWindowSafely(nil) }
    /// Native fullscreen can make AppKit raise while reordering or selecting a
    /// stack member. A caught failure takes the normal rollback path.
    var insert: (NSWindowTabGroup, NSWindow, Int) -> Bool = { $0.insertWindowSafely($1, at: $2) }
    var select: (NSWindowTabGroup, NSWindow) -> Bool = { $0.selectWindowSafely($1) }
    var selectRetained: (TerminalController) -> Bool = {
        $0.window?.makeKeyAndOrderFrontSafely(nil) ?? false
    }
    private struct Transition {
        weak var window: NSWindow?
        let host: UUID
    }
    private var transitions: [ObjectIdentifier: Transition] = [:]
    var transitioningWindows: Set<UUID> {
        Set(transitions.values.compactMap { $0.window == nil ? nil : $0.host })
    }
    private(set) var nonNativeProjectionWindows = Set<UUID>()
    private(set) var retainedVerticalHosts = Set<UUID>()
    private let notificationCenter: NotificationCenter
    private var observers: [NSObjectProtocol] = []
    var transitionCompleted: ((UUID) -> Void)?

    init(notificationCenter center: NotificationCenter = .default) {
        notificationCenter = center
        for name in [NSWindow.willEnterFullScreenNotification, NSWindow.willExitFullScreenNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, let window = note.object as? NSWindow,
                          let controller = window.windowController as? TerminalController,
                          controller.workspaceCoordinator.native === self else { return }
                    self.transitions[ObjectIdentifier(window)] = Transition(window: window, host: controller.windowSessionID)
                }
            })
        }
        for name in [NSWindow.didEnterFullScreenNotification, NSWindow.didExitFullScreenNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, let window = note.object as? NSWindow,
                          let controller = window.windowController as? TerminalController,
                          controller.workspaceCoordinator.native === self else { return }
                    let host = self.transitions.removeValue(forKey: ObjectIdentifier(window))?.host ?? controller.windowSessionID
                    // AppKit still owns its fullscreen stack while delivering
                    // this notification. Drain queued workspace commands only
                    // after the native transition has completely unwound.
                    self.scheduleTransitionCompletion(in: host)
                }
            })
        }
        observers.append(center.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let window = note.object as? NSWindow else { return }
                if let host = self?.transitions.removeValue(forKey: ObjectIdentifier(window))?.host {
                    self?.scheduleTransitionCompletion(in: host)
                }
            }
        })
    }

    deinit { for observer in observers { notificationCenter.removeObserver(observer) } }

    func beginNonNativeProjection(in host: UUID) { nonNativeProjectionWindows.insert(host) }
    func finishNonNativeProjection(in host: UUID) { nonNativeProjectionWindows.remove(host) }
    func forgetRetainedHost(_ host: UUID) { retainedVerticalHosts.remove(host) }

    func fullscreenTransitionFailed(in host: UUID) {
        transitions = transitions.filter { $0.value.host != host && $0.value.window != nil }
        scheduleTransitionCompletion(in: host)
    }

    private func scheduleTransitionCompletion(in host: UUID) {
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.transitioningWindows.contains(host) else { return }
            self.transitionCompleted?(host)
        }
    }

    func preflightError(_ controllers: [TerminalController]) -> String? {
        for controller in controllers {
            if !controller.isAvailableForWorkspace {
                return WorkspaceL10n.text("The terminal window is no longer available.", "终端窗口已不可用。")
            }
            if controller.window?.attachedSheet != nil {
                return WorkspaceL10n.text("Finish the open dialog before changing workspaces.", "请先完成当前对话框，再操作工作区。")
            }
            if transitioningWindows.contains(controller.windowSessionID) {
                return WorkspaceL10n.text("The window is changing fullscreen mode. Try again when it finishes.", "窗口正在切换全屏状态，请完成后重试。")
            }
            if controller.window?.tabbingMode == .disallowed {
                return WorkspaceL10n.text("This window style does not support workspace tab groups.", "当前窗口样式不支持工作区标签组。")
            }
        }
        return nil
    }

    func canApply(_ controllers: [TerminalController]) -> Bool { preflightError(controllers) == nil }

    /// Incoming windows join the existing fullscreen stack before outgoing
    /// members leave. At no point may that native fullscreen container be empty.
    func apply(_ groups: [Group], previous: [Group], focus: TerminalController?,
               retainingVerticalHosts requestedHosts: Set<UUID>? = nil,
               restoringTopology: Bool = false) -> Bool {
        // Bind the destination's own presentation before AppKit selects it.
        // The native stack temporarily contains both workspaces during handoff;
        // its associated layout must never supply the outgoing header/rows.
        for group in groups {
            for member in group.members {
                if member.tabLayout != group.tabLayout { member.adoptTabLayout(group.tabLayout) }
                member.tabLayoutState = group.layout
            }
        }
        let previousVisible = previous.filter(\.visible)
        let all = previous.flatMap(\.members) + groups.flatMap(\.members)
        var modes: [UUID: FullscreenMode] = [:]
        var seen = Set<ObjectIdentifier>()
        for controller in all where seen.insert(ObjectIdentifier(controller)).inserted {
            guard let style = controller.fullscreenStyle, style.isFullscreen, !style.supportsTabs else { continue }
            modes[controller.windowSessionID] = style.fullscreenMode
            nonNativeProjectionWindows.insert(controller.windowSessionID)
            // Borderless fullscreen cannot join native tabs. Normalize inside
            // the presentation transaction, then enter the same mode on the
            // committed destination after native membership is complete.
            style.exit()
        }
        var completed = false
        let retainedBefore = retainedVerticalHosts
        let affectedHosts = Set(all.map(\.windowSessionID))
        let retainedHosts = Set(groups.filter {
            $0.visible && $0.tabLayout == .vertical &&
                modes[$0.selected.windowSessionID] == nil &&
                (requestedHosts?.contains($0.selected.windowSessionID) ?? true)
        }.map { $0.selected.windowSessionID })
        retainedVerticalHosts.subtract(affectedHosts)
        retainedVerticalHosts.formUnion(retainedHosts)
        syncTabbingIdentifiers(for: groups, retaining: retainedHosts)
        defer {
            if !completed {
                retainedVerticalHosts = retainedBefore
                syncTabbingIdentifiers(for: previous.isEmpty ? groups : previous, retaining: retainedBefore)
            }
            let destinations = completed ? groups : previous
            for (host, mode) in modes {
                guard let target = destinations.first(where: { $0.visible && $0.selected.windowSessionID == host })?.selected else { continue }
                target.toggleFullscreen(mode: mode)
            }
        }
        for group in groups where group.visible {
            guard let selectedWindow = group.selected.window else { return false }
            let outgoing = previousVisible.first {
                $0.selected.windowSessionID == group.selected.windowSessionID
            }?.selected.window
            // A cold native tab stack needs an ordered anchor. Joining only
            // never-shown windows can leave its selection logically visible
            // but absent from WindowServer; ordering it later cannot repair it.
            if outgoing == nil, !show(group.selected) { return false }
            var anchor = outgoing ?? selectedWindow
            let physicalMembers = physicalMembers(for: group, in: groups, retaining: retainedHosts)
            let activeIDs = Set(group.members.map(ObjectIdentifier.init))
            let keepsExistingGroup = retainedBefore.contains(group.selected.windowSessionID) &&
                retainedHosts.contains(group.selected.windowSessionID)
            let attachedWindows = anchor.tabGroup?.windows ?? [anchor]
            let attachedAtEntry = Set(attachedWindows.map(ObjectIdentifier.init))
            // Capture entry membership before the reconciliation loop mutates `attached`.
            let physicalMembersWereAttachedAtEntry = attachedWindows.count == physicalMembers.count &&
                physicalMembers.allSatisfy {
                    guard let window = $0.window else { return false }
                    return attachedAtEntry.contains(ObjectIdentifier(window))
                }
            var attached = attachedAtEntry
            if retainedHosts.contains(group.selected.windowSessionID) {
                anchor = attachedWindows.last ?? anchor
            }
            let context = AttachmentContext(
                activeIDs: activeIDs,
                keepsExistingGroup: keepsExistingGroup,
                selected: group.selected,
                outgoing: outgoing
            )
            if outgoing == nil,
               let selectedIndex = physicalMembers.firstIndex(where: { $0 === group.selected }) {
                group.selected.cancelWorkspacePendingPresentation()
                group.selected.finishWorkspaceTabAttachment()
                var beforeAnchor = selectedWindow
                for member in physicalMembers[..<selectedIndex].reversed() {
                    guard let attachedWindow = attachMember(
                        member,
                        to: beforeAnchor,
                        ordered: .below,
                        context: context,
                        attached: &attached
                    ) else { return false }
                    beforeAnchor = attachedWindow
                }
                var afterAnchor = selectedWindow
                for member in physicalMembers[(selectedIndex + 1)...] {
                    guard let attachedWindow = attachMember(
                        member,
                        to: afterAnchor,
                        ordered: .above,
                        context: context,
                        attached: &attached
                    ) else { return false }
                    afterAnchor = attachedWindow
                }
            } else {
                for member in physicalMembers {
                    guard let attachedWindow = attachMember(
                        member,
                        to: anchor,
                        ordered: .above,
                        context: context,
                        attached: &attached
                    ) else { return false }
                    anchor = attachedWindow
                }
            }
            if let outgoing, outgoing !== selectedWindow {
                let canSelectRetained = keepsExistingGroup && !restoringTopology &&
                    !selectedWindow.styleMask.contains(.fullScreen) &&
                    !outgoing.styleMask.contains(.fullScreen) &&
                    !physicalMembers.contains(where: \.workspaceTabAttachmentIsPending) &&
                    physicalMembersWereAttachedAtEntry &&
                    physicalMembers.allSatisfy {
                        guard let window = $0.window else { return false }
                        return attached.contains(ObjectIdentifier(window))
                    }
                let retainedSelection: (() -> Bool)? = canSelectRetained ? {
                    self.selectRetained(group.selected)
                } : nil
                guard group.selected.withNewTabPresentation(
                    from: outgoing,
                    selectRetained: retainedSelection,
                    show: { self.show(group.selected) }
                ) else { return false }
            }
        }
        // Only the completed destination can now occupy the fullscreen stack.
        for group in groups where !group.visible {
            for member in group.members {
                guard let window = member.window else { continue }
                if retainedHosts.contains(group.selected.windowSessionID) {
                    if !member.workspacePresentationIsParked { member.cancelWorkspacePendingPresentation() }
                    continue
                }
                // Already parked groups are not part of this handoff. Even
                // reading tabGroup can recreate AppKit's discarded tab stack.
                if !restoringTopology,
                   !retainedBefore.contains(group.selected.windowSessionID),
                   member.workspacePresentationIsParked && !window.isVisible { continue }
                member.cancelWorkspacePendingPresentation()
                // Removing the sole member creates an empty native window
                // stack which AppKit can later reuse when entering fullscreen.
                // A singleton only needs parking, not detachment.
                if let native = window.tabGroup, native.windows.count > 1 {
                    native.removeWindow(window)
                }
                window.orderOut(nil)
            }
        }
        for group in groups where group.visible {
            guard let window = group.selected.window else { return false }
            let windows = physicalMembers(for: group, in: groups, retaining: retainedHosts).compactMap(\.window)
            if let native = window.tabGroup {
                let currentOrder = native.windows.map { $0 }
                let currentIDs = Set(currentOrder.map(ObjectIdentifier.init))
                guard currentOrder.count == windows.count, currentIDs.count == windows.count,
                      currentIDs == Set(windows.map(ObjectIdentifier.init)) else { return false }
                let desiredOrder = retainedHosts.contains(group.selected.windowSessionID)
                    ? retainedOrder(currentOrder, groups: groups, host: group.selected.windowSessionID) : windows
                // insertWindow moves an existing member without explicitly
                // emptying the native stack or removing its selected anchor.
                var order = currentOrder
                for (index, member) in desiredOrder.enumerated() where order[index] !== member {
                    guard insert(native, member, index) else { return false }
                    order.removeAll { $0 === member }
                    order.insert(member, at: index)
                }
                guard native.windows == desiredOrder else { return false }
                if native.selectedWindow !== window, !select(native, window) { return false }
            } else if windows.count != 1 { return false }
            if window.isMiniaturized { window.deminiaturize(nil) }
            if group.selected !== focus, !window.isVisible {
                window.orderFront(nil)
            }
        }
        // Later groups can take key status while they are first shown. Apply
        // foreground once, after every group's membership and selection settle.
        if let focus, groups.contains(where: { $0.visible && $0.selected === focus }),
           let window = focus.window, !window.isKeyWindow,
           !window.makeKeyAndOrderFrontSafely(nil) { return false }
        completed = true
        return true
    }

    private func syncTabbingIdentifiers(for groups: [Group], retaining hosts: Set<UUID>) {
        for group in groups {
            let host = group.selected.windowSessionID
            let workspace = group.layout.workspaceBindingID ?? group.selected.workspaceID
            let identifier = hosts.contains(host)
                ? "omg.window.\(host)"
                : "omg.window.\(host).workspace.\(workspace)"
            for member in group.members where member.window?.tabbingIdentifier != identifier {
                member.window?.tabbingIdentifier = identifier
            }
        }
    }

    private func detachFromForeignGroupIfNeeded(_ window: NSWindow, targetGroup: NSWindowTabGroup?) {
        guard let existing = window.tabGroup,
              existing !== targetGroup,
              existing.windows.count > 1 else { return }
        existing.removeWindow(window)
    }

    private struct AttachmentContext {
        let activeIDs: Set<ObjectIdentifier>
        let keepsExistingGroup: Bool
        let selected: TerminalController
        let outgoing: NSWindow?
    }

    private func attachMember(
        _ member: TerminalController,
        to anchor: NSWindow,
        ordered: NSWindow.OrderingMode,
        context: AttachmentContext,
        attached: inout Set<ObjectIdentifier>
    ) -> NSWindow? {
        guard let window = member.window else { return nil }
        let alreadyAttached = attached.contains(ObjectIdentifier(window))
        if !context.activeIDs.contains(ObjectIdentifier(member)), alreadyAttached { return anchor }
        if context.activeIDs.contains(ObjectIdentifier(member)) {
            member.cancelWorkspacePendingPresentation()
            // A warm retained group only prepares its selected tab.
            // Other tabs keep their geometry until selected.
            if !context.keepsExistingGroup || member === context.selected, let outgoing = context.outgoing,
               !window.styleMask.contains(.fullScreen), window.frame != outgoing.frame {
                window.setFrame(outgoing.frame, display: false)
            }
        }
        if window !== anchor && !alreadyAttached {
            detachFromForeignGroupIfNeeded(window, targetGroup: anchor.tabGroup)
            guard attach(anchor, window, ordered),
                  let targetGroup = anchor.tabGroup,
                  window.tabGroup === targetGroup else { return nil }
            attached.insert(ObjectIdentifier(window))
        }
        member.finishWorkspaceTabAttachment()
        return window
    }

    private func physicalMembers(for group: Group, in groups: [Group], retaining hosts: Set<UUID>) -> [TerminalController] {
        let host = group.selected.windowSessionID
        guard hosts.contains(host) else { return group.members }
        return groups.filter { $0.selected.windowSessionID == host }.flatMap(\.members)
    }

    private func retainedOrder(_ windows: [NSWindow], groups: [Group], host: UUID) -> [NSWindow] {
        var result = windows
        for group in groups where group.selected.windowSessionID == host {
            let members = group.members.compactMap(\.window)
            let ids = Set(members.map(ObjectIdentifier.init))
            let positions = result.indices.filter { ids.contains(ObjectIdentifier(result[$0])) }
            for (index, member) in zip(positions, members) { result[index] = member }
        }
        return result
    }

    /// Compensation deliberately uses the real native operation, rather than an
    /// injected failing operation. A failed compensation is reported to callers.
    func rollback(_ previous: [Group], attempted: [Group], focus: TerminalController?,
                  retainingVerticalHosts: Set<UUID>? = nil) -> Bool {
        let savedAttach = attach
        let savedShow = show
        let savedInsert = insert
        let savedSelect = select
        attach = { $0.addTabbedWindowSafely($1, ordered: $2) }
        show = { $0.showWindowSafely(nil) }
        insert = { $0.insertWindowSafely($1, at: $2) }
        select = { $0.selectWindowSafely($1) }
        defer { attach = savedAttach; show = savedShow; insert = savedInsert; select = savedSelect }
        let originalIDs = Set(previous.flatMap(\.members).map(\.tabSessionID))
        let additions = attempted.compactMap { group -> Group? in
            let members = group.members.filter { !originalIDs.contains($0.tabSessionID) }
            guard let selected = members.first else { return nil }
            return Group(members: members, selected: selected, tabLayout: group.tabLayout,
                visible: false, layout: group.layout)
        }
        return apply(previous + additions, previous: attempted, focus: focus,
                     retainingVerticalHosts: retainingVerticalHosts, restoringTopology: true)
    }

    static func animateSwitch(on layer: CALayer, from source: Int, to destination: Int, reduceMotion: Bool) {
        let key = "omg.workspace.switch"
        let distance: CGFloat = 6
        let current = layer.animation(forKey: key) == nil ? nil : layer.presentation()
        let offset = current.map { min(distance, max(-distance, $0.transform.m41 - layer.transform.m41)) }
            ?? (destination > source ? distance : -distance)
        layer.removeAnimation(forKey: key)
        guard source != destination, !reduceMotion, abs(offset) > 0.5 else { return }
        let slide = CABasicAnimation(keyPath: "transform.translation.x")
        slide.isAdditive = true
        slide.fromValue = offset
        slide.toValue = 0
        slide.duration = TerminalChromeMotion.duration(
            TerminalChromeMotion.selectionDuration, travelFraction: abs(offset) / distance
        )
        slide.timingFunction = TerminalChromeMotion.timingFunction
        layer.add(slide, forKey: key)
    }

    func publish(_ groups: [Group], switchingFrom previous: TerminalWorkspaceState? = nil) {
        for group in groups {
            for member in group.members {
                member.workspacePresentationIsParked = !group.visible
                member.tabLayoutState = group.layout
            }
            guard group.visible else { continue }
            let selected = group.selected
            group.layout.sidebarHost.restoreScrollOffset(group.scrollOffset)
            selected.window?.tabGroup?.setGhosttyTerminalShellLayoutState(group.layout)
            selected.refreshWorkspaceTabs()
            selected.prepareLeadingSidebarForPresentation()
            group.layout.sidebarHost.presentSelectedWindow(updateContent: true)
            selected.window?.contentView?.superview?.layoutSubtreeIfNeeded()
            group.layout.sidebarHost.restoreScrollOffset(group.scrollOffset)
            selected.prepareWorkspaceFrame()
            selected.window?.contentView?.displayIfNeeded()
            if let surface = selected.focusedSurface ?? selected.surfaceTree.first,
               let window = selected.window, window.isKeyWindow, surface.window === window {
                window.makeFirstResponder(surface)
            }
            selected.finishWorkspacePresentation()
            if let previous, let host = previous.windows?[selected.windowSessionID],
               host.currentWorkspace != selected.workspaceID,
               let source = previous.workspaces.firstIndex(where: { $0.id == host.currentWorkspace }),
               let destination = selected.workspaceCoordinator.store.workspaces.firstIndex(where: { $0.id == selected.workspaceID }),
               let window = selected.window, window.isVisible,
               let sidebar = group.layout.sidebarHost.liveView as? NativeTabSidebarHostingView,
               sidebar.window === window, !sidebar.isHiddenOrHasHiddenAncestor,
               let layer = sidebar.sidebar.visibleListLayer {
                Self.animateSwitch(on: layer, from: source, to: destination,
                    reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
            }
        }
    }
}

/// Suppresses only native presentation while a command is applying. The
/// coordinator's graph remains frozen until its commit; screen suppression is
/// never used as a substitute for model atomicity.
@MainActor
final class TerminalWorkspacePresentationTransaction {
    private var animations: [(NSWindow, NSWindow.AnimationBehavior)] = []
    private var ended = false
    private let initialPresentation: Bool

    init(_ controllers: [TerminalController], initialPresentation: Bool = false) {
        self.initialPresentation = initialPresentation
        TerminalWorkspacePresentation.begin()
        NSDisableScreenUpdates()
        // Cold anchors must reach WindowServer before native tab attachment.
        // Animation transactions defer that order even with duration zero.
        if !initialPresentation {
            NSAnimationContext.beginGrouping()
            NSAnimationContext.current.duration = 0
            NSAnimationContext.current.allowsImplicitAnimation = false
            CATransaction.begin()
            CATransaction.setDisableActions(true)
        }
        var seen = Set<ObjectIdentifier>()
        for controller in controllers {
            guard let window = controller.window, seen.insert(ObjectIdentifier(window)).inserted else { continue }
            animations.append((window, window.animationBehavior))
            window.animationBehavior = .none
        }
    }

    func publish(_ update: () -> Void) {
        guard !ended else { return }
        ended = true
        TerminalWorkspacePresentation.end()
        update()
        if !initialPresentation {
            CATransaction.commit()
            NSAnimationContext.endGrouping()
        }
        for (window, behavior) in animations { window.animationBehavior = behavior }
        NSEnableScreenUpdates()
    }
}
