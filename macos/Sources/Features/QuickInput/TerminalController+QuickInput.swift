import AppKit
import Foundation
import SwiftUI

extension TerminalController {
    func quickInputAccessoryBackground(isPinned: Bool) -> Color {
        Self.quickInputAccessoryBackground(
            isPinned: isPinned,
            chromeBackground: terminalChromeBackground,
            color: terminalBackgroundColor,
            opacity: terminalBackgroundOpacity,
            colorspaceIsDisplayP3: ghostty.config.windowColorspaceIsDisplayP3,
            linearBlending: ghostty.config.usesLinearAlphaBlending
        )
    }

    static func quickInputAccessoryBackground(
        isPinned: Bool,
        chromeBackground: Color,
        color: Color,
        opacity: Double,
        colorspaceIsDisplayP3: Bool = false,
        linearBlending: Bool = false
    ) -> Color {
        _ = isPinned
        _ = chromeBackground
        return Self.chromeBackground(
            color: color,
            opacity: opacity,
            windowIsOpaque: true,
            colorspaceIsDisplayP3: colorspaceIsDisplayP3,
            linearBlending: linearBlending,
            usesWindowGlass: false
        )
    }

    func quickInputDockedBackground(for surface: Ghostty.SurfaceView? = nil) -> Color {
        let surfaceColor = surface?.backgroundColor
            ?? surface?.derivedConfig.backgroundColor
            ?? terminalBackgroundColor
        let surfaceOpacity = surface?.derivedConfig.backgroundOpacity ?? terminalBackgroundOpacity
        let usesWindowGlass = surface?.derivedConfig.backgroundBlur.isGlassStyle
            ?? ghostty.config.backgroundBlur.isGlassStyle
        let windowIsOpaque = window?.styleMask.contains(.fullScreen) == true
            || isBackgroundOpaque
            || NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
            || MissionControlPresentationMonitor.shared.shouldSuppressBehindWindowBlur(for: window)
        return Self.quickInputDockedBackground(
            color: surfaceColor,
            opacity: surfaceOpacity,
            windowIsOpaque: windowIsOpaque,
            colorspaceIsDisplayP3: ghostty.config.windowColorspaceIsDisplayP3,
            linearBlending: ghostty.config.usesLinearAlphaBlending,
            usesWindowGlass: usesWindowGlass
        )
    }

    static func quickInputDockedBackground(
        color: Color,
        opacity: Double,
        windowIsOpaque: Bool,
        colorspaceIsDisplayP3: Bool = false,
        linearBlending: Bool = false,
        usesWindowGlass: Bool = false
    ) -> Color {
        Self.chromeBackground(
            color: color,
            opacity: opacity,
            windowIsOpaque: windowIsOpaque,
            colorspaceIsDisplayP3: colorspaceIsDisplayP3,
            linearBlending: linearBlending,
            usesWindowGlass: usesWindowGlass
        )
    }

    func quickInputAvailableHeight(
        defaultHeight: CGFloat = AgentQuickInputMetrics.maximumHeight * 2
    ) -> CGFloat {
        let baseHeight = window?.contentLayoutRect.height ?? defaultHeight
        let insets = AgentQuickInputMetrics.floatingBottomInset
            + AgentQuickInputMetrics.floatingTopMargin
        return max(0, baseHeight - insets)
    }

    func toggleQuickInput() {
        if quickInputModel.isPresented {
            dismissQuickInput()
            return
        }
        guard let surface = focusedSurface ?? surfaceTree.first else { return }
        presentQuickInput(for: surface, requestFocus: true)
    }

    static let quickInputLocalFreezeTimeout: TimeInterval = 0.45
    static let quickInputRemoteFreezeTimeout: TimeInterval = 0.7
    static let quickInputReplaceFreezeSettleDelay: Duration = .milliseconds(100)

    static func quickInputImportFreezeSettleDelay(
        dockedSlideRemaining: TimeInterval,
        pendingDockedOpen: Bool = false
    ) -> Duration {
        let minimumSettleMs = 70
        let postCommitSettleMs = Int(
            (AgentQuickInputDockContainer.Container.postResizeCommitFreezeDuration * 1000).rounded()
        )
        let slideRemainingMs: Int = if dockedSlideRemaining > 0 {
            Int((dockedSlideRemaining * 1000).rounded(.up))
        } else if pendingDockedOpen {
            Int((AgentQuickInputDockContainer.Container.transitionDuration * 1000).rounded())
        } else {
            0
        }
        let totalMs = slideRemainingMs > 0
            ? max(minimumSettleMs, slideRemainingMs + postCommitSettleMs)
            : minimumSettleMs
        return .milliseconds(totalMs)
    }

    static func quickInputImportSettleDelay(for surface: Ghostty.SurfaceView) -> Duration {
        let dockContainer = surface.enclosingDockContainer()
        let slideRemaining = dockContainer?.remainingDockedTransitionDuration ?? 0
        return quickInputImportFreezeSettleDelay(
            dockedSlideRemaining: slideRemaining,
            pendingDockedOpen: slideRemaining == 0 && (dockContainer?.isPendingDockedOpen ?? false)
        )
    }

    @MainActor
    static func sleepQuickInputImportSettle(
        for surface: Ghostty.SurfaceView,
        freezeToken: inout UUID?
    ) async {
        let settleDelay = quickInputImportSettleDelay(for: surface)
        guard settleDelay > .zero else { return }
        let settleSeconds = Double(settleDelay.components.seconds)
            + Double(settleDelay.components.attoseconds) / 1e18
        let dockContainer = surface.enclosingDockContainer()
        let slideRemaining = dockContainer?.remainingDockedTransitionDuration ?? 0
        let pendingDockedOpen = slideRemaining == 0 && (dockContainer?.isPendingDockedOpen ?? false)
        let slideRemainingMs: Int = if slideRemaining > 0 {
            Int((slideRemaining * 1000).rounded(.up))
        } else if pendingDockedOpen {
            Int((AgentQuickInputDockContainer.Container.transitionDuration * 1000).rounded())
        } else {
            0
        }
        if slideRemainingMs > 0 {
            freezeToken = surface.renewOrAcquireRenderFreeze(
                freezeToken,
                timeout: settleSeconds + 0.05,
                releaseOnPostResizeSettle: false
            )
            try? await Task.sleep(for: .milliseconds(slideRemainingMs))
            guard !Task.isCancelled else { return }
            let postCommitSettle = settleDelay - .milliseconds(slideRemainingMs)
            if postCommitSettle > .zero {
                let postCommitSeconds = Double(postCommitSettle.components.seconds)
                    + Double(postCommitSettle.components.attoseconds) / 1e18
                let settleGeneration = surface.postResizeSettleGeneration
                freezeToken = surface.renewOrAcquireRenderFreeze(
                    freezeToken,
                    timeout: postCommitSeconds + 0.05,
                    releaseOnPostResizeSettle: true
                )
                await surface.waitForPostResizeSettle(since: settleGeneration, timeout: postCommitSettle)
            }
        } else {
            let settleGeneration = surface.postResizeSettleGeneration
            freezeToken = surface.renewOrAcquireRenderFreeze(
                freezeToken,
                timeout: settleSeconds + 0.05,
                releaseOnPostResizeSettle: true
            )
            await surface.waitForPostResizeSettle(since: settleGeneration, timeout: settleDelay)
        }
    }

    func cancelQuickInputDraftImport() {
        quickInputModel.draftImportGeneration &+= 1
        quickInputModel.isAutomaticDraftImport = false
        quickInputDraftImportTask?.cancel()
        quickInputDraftImportTask = nil
        for surface in surfaceTree {
            surface.releaseAllRenderFreezes()
        }
    }

    func isQuickInputPasswordLocked(for surfaceID: UUID?) -> Bool {
        if ProgrammaticInputGuard.isGlobalSecureInputActive { return true }
        guard let surfaceID,
              let surface = surfaceTree.first(where: { $0.id == surfaceID }) else {
            return false
        }
        return surface.blocksProgrammaticInput
    }

    func importQuickInputDraftFromTerminal(
        for surfaceID: UUID? = nil,
        automatic: Bool = false
    ) {
        let resolvedID = surfaceID ?? quickInputModel.targetSurfaceID ?? (focusedSurface ?? surfaceTree.first)?.id
        guard let resolvedID,
              let surface = surfaceTree.first(where: { $0.id == resolvedID }) else { return }
        if !quickInputModel.isPresented || quickInputModel.targetSurfaceID != surface.id {
            presentQuickInput(for: surface, requestFocus: true, autoImportDraft: false)
        }
        if automatic {
            guard !quickInputModel.isEditingQueuedItem,
                  quickInputModel.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return
            }
        }
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        func reportStatus(_ message: String) {
            if !automatic {
                quickInputModel.setStatusMessage(message)
            }
        }
        guard !ProgrammaticInputGuard.isGlobalSecureInputActive,
              !surface.blocksProgrammaticInput else {
            reportStatus(strings.quickInputPasswordLockedMessage)
            return
        }
        if !automatic, quickInputDraftImportTask != nil, quickInputModel.isAutomaticDraftImport {
            cancelQuickInputDraftImport()
        }
        guard quickInputDraftImportTask == nil, quickInputSubmissionTasks[surface.id] == nil else { return }
        let currentContext = paneSessionContext(for: surface)
        let sshConnecting: Bool
        if case .sshConnecting? = currentContext?.state {
            sshConnecting = true
        } else {
            sshConnecting = false
        }
        guard QuickInputDraftBridge.canImportDraft(
            isReadOnly: surface.readonly,
            isRuntime: surface.runtimeDescriptor != nil,
            runtimeState: surface.runtimeConnectionState,
            isSSHConnecting: sshConnecting,
            hasPendingSSHRecovery: pendingSSHRecovery(for: surface) != nil
        ) else {
            reportStatus(strings.t(
                "The target terminal is not ready for draft import.",
                "目标终端尚未就绪，暂无法导入草稿。"
            ))
            return
        }
        let setting = OhMyGhosttySettings.shared.quickInputImportShortcut
        guard !setting.isEmpty else {
            reportStatus(strings.t(
                "Agent draft import is disabled in Settings.",
                "已在设置中禁用 Agent 草稿导入。"
            ))
            return
        }
        if let context = currentContext, context.isSSHSession {
            importRemoteQuickInputDraft(
                for: surface,
                context: context,
                setting: setting,
                automatic: automatic
            )
            return
        }
        if setting != "auto", QuickInputDraftBridge.keys(setting) == nil {
            reportStatus(strings.t(
                "Invalid draft-import shortcut. Check Quick Input settings.",
                "草稿导入快捷键无效，请检查 Quick Input 设置。"
            ))
            return
        }
        guard let initialTerminal = surface.surfaceModel else {
            reportStatus(strings.t(
                "The target terminal is no longer available.",
                "目标终端已不可用。"
            ))
            return
        }
        let initialForegroundPID = initialTerminal.foregroundPID
        quickInputModel.draftImportGeneration &+= 1
        let generation = quickInputModel.draftImportGeneration
        quickInputModel.isAutomaticDraftImport = automatic
        let pollCount = automatic ? 40 : 200
        quickInputDraftImportTask = Task { @MainActor [weak self, weak surface] in
            var request: QuickInputDraftBridge.Request?
            var freezeToken: UUID?
            defer {
                if let token = freezeToken {
                    freezeToken = nil
                    surface?.releaseRenderFreeze(token)
                }
                if let request {
                    QuickInputDraftBridge.finishInBackground(request)
                }
                if self?.quickInputModel.draftImportGeneration == generation {
                    self?.quickInputModel.isAutomaticDraftImport = false
                    self?.quickInputDraftImportTask = nil
                }
            }

            let foregroundCommands: String?
            if let initialForegroundPID {
                foregroundCommands = await Self.probeProcessGroupCommandLines(initialForegroundPID)
            } else {
                foregroundCommands = nil
            }

            guard !Task.isCancelled,
                  let self, let surface,
                  self.quickInputModel.draftImportGeneration == generation,
                  self.quickInputModel.isPresented,
                  self.quickInputModel.targetSurfaceID == surface.id,
                  self.surfaceTree.contains(where: { $0 === surface }) else {
                return
            }
            if automatic {
                guard !self.quickInputModel.isEditingQueuedItem,
                      self.quickInputModel.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return
                }
            }
            let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
            @MainActor func reportTaskStatus(_ message: String) {
                if !automatic {
                    self.quickInputModel.setStatusMessage(message)
                }
            }
            guard !ProgrammaticInputGuard.isGlobalSecureInputActive,
                  !surface.blocksProgrammaticInput else {
                reportTaskStatus(currentStrings.quickInputPasswordLockedMessage)
                return
            }
            guard self.paneSessionContext(for: surface)?.isSSHSession != true,
                  !surface.readonly,
                  surface.runtimeDescriptor == nil || surface.runtimeConnectionState == .ready,
                  let probedTerminal = surface.surfaceModel,
                  initialForegroundPID == nil || probedTerminal.foregroundPID == initialForegroundPID else {
                return
            }
            // Also cover plain SSH before the asynchronous session poll catches up.
            if let foregroundCommands,
               ForegroundSSHProcessDetector.observe(in: foregroundCommands) != .none {
                reportTaskStatus(currentStrings.t(
                    "This SSH session has no draft bridge. Connect through OMG SSH to import remote drafts.",
                    "此 SSH 会话没有草稿桥接。请通过 OMG SSH 连接后再导入远程草稿。"
                ))
                return
            }
            // Draft import must work independently of Agent Status hooks and
            // conversation discovery, including a freshly started agent.
            let foregroundAgent = foregroundCommands.flatMap {
                LocalAgentProcessDetector.detect(in: $0)
            }
            let agent = foregroundAgent ?? self.detectedAgentInstances[surface.id]?.agent
                ?? self.agentActivities[surface.id].flatMap { SupportedAgent(rawValue: $0.source) }
                ?? self.agentResumeDescriptor(for: surface)?.agent
            guard let keys = QuickInputDraftBridge.importKeys(
                setting: setting, agent: agent, hasAgentActivity: self.agentActivities[surface.id] != nil
            ) else {
                reportTaskStatus(setting == "auto"
                    ? currentStrings.t(
                        "No active Agent detected in this terminal.",
                        "当前终端未检测到运行中的 Agent。"
                    )
                    : currentStrings.t(
                        "Invalid draft-import shortcut. Check Quick Input settings.",
                        "草稿导入快捷键无效，请检查 Quick Input 设置。"
                    ))
                return
            }

            let begunRequest: QuickInputDraftBridge.Request
            do {
                begunRequest = try await QuickInputDraftBridge.shared.beginAsync(surfaceID: surface.id)
            } catch is CancellationError {
                return
            } catch {
                reportTaskStatus(currentStrings.t(
                    "Draft bridge is not configured for this terminal. Open a new terminal and ensure Python 3 is available.",
                    "当前终端未配置草稿桥接。请新建终端并确认 Python 3 可用。"
                ))
                return
            }
            request = begunRequest

            guard !Task.isCancelled,
                  self.quickInputModel.draftImportGeneration == generation,
                  self.quickInputModel.isPresented,
                  self.quickInputModel.targetSurfaceID == surface.id,
                  self.surfaceTree.contains(where: { $0 === surface }) else {
                return
            }
            if automatic {
                guard !self.quickInputModel.isEditingQueuedItem,
                      self.quickInputModel.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return
                }
            }
            guard !ProgrammaticInputGuard.isGlobalSecureInputActive,
                  !surface.blocksProgrammaticInput else {
                reportTaskStatus(currentStrings.quickInputPasswordLockedMessage)
                return
            }
            guard self.paneSessionContext(for: surface)?.isSSHSession != true,
                  !surface.readonly,
                  surface.runtimeDescriptor == nil || surface.runtimeConnectionState == .ready,
                  let terminal = surface.surfaceModel,
                  initialForegroundPID == nil || terminal.foregroundPID == initialForegroundPID else {
                return
            }

            let importForegroundPID = terminal.foregroundPID
            freezeToken = surface.acquireRenderFreeze(
                timeout: Self.quickInputLocalFreezeTimeout,
                releaseOnPostResizeSettle: false
            )
            QuickInputDraftBridge.sendKeys(keys, to: terminal)

            do {
                let received = try await QuickInputDraftBridge.shared.awaitResponse(
                    begunRequest,
                    pollCount: pollCount
                ) {
                    guard !Task.isCancelled,
                          !ProgrammaticInputGuard.isGlobalSecureInputActive,
                          !surface.blocksProgrammaticInput,
                          self.quickInputModel.isPresented,
                          self.quickInputModel.targetSurfaceID == surface.id,
                          self.surfaceTree.first(where: { $0.id == surface.id }) != nil else {
                        throw CancellationError()
                    }
                }
                if let text = received {
                    guard !Task.isCancelled,
                          !ProgrammaticInputGuard.isGlobalSecureInputActive,
                          !surface.blocksProgrammaticInput,
                          terminal.foregroundPID == importForegroundPID else { return }
                    if automatic {
                        guard self.quickInputModel.isPresented,
                              self.quickInputModel.targetSurfaceID == surface.id,
                              !self.quickInputModel.isEditingQueuedItem,
                              self.quickInputModel.draft.isEmpty else {
                            return
                        }
                    }
                    self.quickInputModel.importAgentDraft(
                        text,
                        shortcut: QuickInputDraftBridge.shortcut(setting: setting, agent: agent),
                        processID: importForegroundPID
                    )
                    if !automatic || !text.isEmpty {
                        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                        self.quickInputModel.setStatusMessage(strings.quickInputDraftImported)
                    }
                    await Self.sleepQuickInputImportSettle(for: surface, freezeToken: &freezeToken)
                    return
                }
            } catch is CancellationError {
                return
            } catch {}

            guard !automatic, self.quickInputModel.isPresented,
                  self.quickInputModel.targetSurfaceID == surface.id else { return }
            let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
            self.quickInputModel.setStatusMessage(strings.t(
                "No draft received. Check the external-editor shortcut and open a new terminal after configuring it.",
                "未收到草稿，请检查外部编辑器快捷键，并在配置后重新打开终端。"
            ))
        }
    }

    func presentQuickInput(
        for surface: Ghostty.SurfaceView,
        requestFocus: Bool,
        autoImportDraft: Bool = true
    ) {
        let shouldAutoImport = autoImportDraft
            && requestFocus
            && (!quickInputModel.isPresented || quickInputModel.targetSurfaceID != surface.id)
        quickInputLastTerminalSurfaceID = surface.id
        quickInputModel.updateHistoryLocation(
            QuickInputHistoryLocation.from(paneSessionContext(for: surface)),
            for: surface.id
        )
        quickInputModel.present(for: surface.id, requestFocus: requestFocus)
        // The composer transfers first responder once its native view is ready.
        // Manually resigning here creates an intermediate unfocused pane frame.
        if shouldAutoImport,
           !quickInputModel.isEditingQueuedItem,
           quickInputModel.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            importQuickInputDraftFromTerminal(for: surface.id, automatic: true)
        }
    }

    func presentQuickInput(forSurfaceID surfaceID: UUID) {
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }) else { return }
        presentQuickInput(for: surface, requestFocus: true)
    }

    func hideCoveringEditorWorkspace(surfaceID: UUID) {
        editorWorkspaceStore.hideIfCovering(surfaceID: surfaceID)
        if editorWorkspaceStore !== EditorWorkspaceStore.shared {
            EditorWorkspaceStore.shared.hideIfCovering(surfaceID: surfaceID)
        }
    }

    private func focusCoveringEditorWorkspace(surfaceID: UUID) -> Bool {
        if editorWorkspaceStore.focusIfCovering(surfaceID: surfaceID) {
            return true
        }
        if editorWorkspaceStore !== EditorWorkspaceStore.shared {
            return EditorWorkspaceStore.shared.focusIfCovering(surfaceID: surfaceID)
        }
        return false
    }

    private static func findComposerTextView(in root: NSView?, for surfaceID: UUID) -> ComposerTextView? {
        guard let root, !root.isHidden else { return nil }
        if let composer = root as? ComposerTextView,
           composer.companionSurfaceID == surfaceID {
            return composer
        }
        for subview in root.subviews {
            if let found = findComposerTextView(in: subview, for: surfaceID) {
                return found
            }
        }
        return nil
    }

    private func commitActiveQuickInputComposition(for surfaceID: UUID) -> ComposerTextView? {
        let composer: ComposerTextView?
        if let active = window?.firstResponder as? ComposerTextView,
           active.companionSurfaceID == surfaceID {
            composer = active
        } else {
            composer = Self.findComposerTextView(in: window?.contentView, for: surfaceID)
        }
        composer?.commitMarkedTextForSubmission()
        return composer
    }

    func sendQuickInputDraft() {
        guard let surfaceID = quickInputModel.targetSurfaceID else { return }
        let composer = commitActiveQuickInputComposition(for: surfaceID)
        if quickInputModel.isEditingQueuedItem {
            guard quickInputModel.confirmQueuedItemEdit(moveToEnd: false) else {
                return
            }
            composer?.syncWithBoundDraftIfNeeded()
            hideCoveringEditorWorkspace(surfaceID: surfaceID)
            if !quickInputModel.isPinned { restoreTerminalFocus(surfaceID: surfaceID) }
            dispatchNextQuickInput(for: surfaceID)
            return
        }
        let text = quickInputModel.draft
        let submitted = submitQuickInputText(text, to: surfaceID, restoreFocus: !quickInputModel.isPinned) { [weak self, weak composer] in
            self?.quickInputModel.completeSubmittedDraft(text, for: surfaceID)
            composer?.syncWithBoundDraftIfNeeded()
        }
        if submitted {
            hideCoveringEditorWorkspace(surfaceID: surfaceID)
        }
    }

    func queueQuickInputDraft() {
        guard let surfaceID = quickInputModel.targetSurfaceID else { return }
        let composer = commitActiveQuickInputComposition(for: surfaceID)
        if quickInputModel.isEditingQueuedItem {
            guard quickInputModel.confirmQueuedItemEdit(moveToEnd: true) else {
                return
            }
            composer?.syncWithBoundDraftIfNeeded()
            hideCoveringEditorWorkspace(surfaceID: surfaceID)
            if !quickInputModel.isPinned { restoreTerminalFocus(surfaceID: surfaceID) }
            dispatchNextQuickInput(for: surfaceID)
            return
        }
        guard quickInputModel.enqueueDraft() != nil else { return }
        quickInputModel.completeSubmission(clearDraft: false)
        composer?.syncWithBoundDraftIfNeeded()
        hideCoveringEditorWorkspace(surfaceID: surfaceID)
        if agentActivities[surfaceID]?.state == .done {
            dispatchNextQuickInput(for: surfaceID)
        }
        if !quickInputModel.isPinned { restoreTerminalFocus(surfaceID: surfaceID) }
    }

    func toggleQuickInputHistory() {
        guard !quickInputModel.isEditingQueuedItem else { return }
        if !quickInputModel.isPresented {
            guard let surface = focusedSurface ?? surfaceTree.first else { return }
            presentQuickInput(for: surface, requestFocus: false)
        }
        let settings = OhMyGhosttySettings.shared
        quickInputModel.toggleHistory(
            scope: settings.quickInputHistoryScope,
            shareByDirectory: settings.quickInputHistoryShareByDirectory
        )
    }

    func dismissQuickInput() {
        cancelQuickInputDraftImport()
        let surfaceID = quickInputModel.targetSurfaceID
        if let surfaceID,
           let surface = surfaceTree.first(where: { $0.id == surfaceID }) {
            surface.releaseAllRenderFreezes()
        }
        quickInputModel.dismiss()
        restoreTerminalFocus(surfaceID: surfaceID)
    }

    func sendQueuedQuickInput(_ itemID: UUID, from surfaceID: UUID) {
        guard quickInputModel.targetSurfaceID != surfaceID || quickInputModel.editingQueueItemID != itemID else { return }
        guard let item = quickInputModel.state(for: surfaceID)?.queue.first(where: { $0.id == itemID }) else { return }
        submitQuickInputText(item.text, to: surfaceID, restoreFocus: false, historyID: item.id) { [weak self] in
            guard self?.quickInputModel.state(for: surfaceID)?.queue.contains(item) == true else { return }
            self?.quickInputModel.removeQueuedItem(itemID, for: surfaceID)
        }
    }

    func editQueuedQuickInput(_ itemID: UUID, from surfaceID: UUID) {
        guard quickInputSubmissionTasks[surfaceID] == nil else { return }
        quickInputLastTerminalSurfaceID = surfaceID
        quickInputModel.editQueuedItem(itemID, for: surfaceID)
    }

    func removeQueuedQuickInput(_ itemID: UUID, from surfaceID: UUID) {
        guard quickInputSubmissionTasks[surfaceID] == nil else { return }
        quickInputModel.removeQueuedItem(itemID, for: surfaceID)
    }

    func pruneQuickInputState(retaining activeIDs: Set<UUID>) {
        for surfaceID in Array(quickInputModel.paneStates.keys) where !activeIDs.contains(surfaceID) {
            quickInputModel.removeState(for: surfaceID)
        }
        for (surfaceID, task) in quickInputAutomaticTasks where !activeIDs.contains(surfaceID) {
            task.cancel()
        }
        quickInputAutomaticTasks = quickInputAutomaticTasks.filter { activeIDs.contains($0.key) }
    }

    /// A monitor's nil return consumes the key. Do not coalesce that nil with
    /// the original NSEvent: it would also deliver the shortcut to the PTY.
    static func routeMonitoredKeyEvent(
        _ event: NSEvent, handler: ((NSEvent) -> NSEvent?)?
    ) -> NSEvent? {
        guard let handler else { return event }
        return handler(event)
    }

    func handleQuickInputKeyEvent(_ event: NSEvent) -> NSEvent? {
        let eventController = event.window?.windowController as? TerminalController
        guard eventController === self ||
                (event.window == nil && NSApp.keyWindow?.windowController === self) else {
            return event
        }

        if workspaceCoordinator.handle(event, in: self) { return nil }
        let settings = OhMyGhosttySettings.shared
        if OMGKeyboardShortcut.quickInputHistory.matches(event) {
            toggleQuickInputHistory()
            return nil
        }
        for slot in 1...4 {
            let storage = settings.inspectorPanelShortcut(slot: slot)
            if let shortcut = OMGKeyboardShortcut(storageValue: storage), shortcut.matches(event) {
                toggleInspectorPane(atSlot: slot)
                return nil
            }
        }

        let shortcut = OMGKeyboardShortcut(
            storageValue: settings.quickInputShortcut
        ) ?? .defaultQuickInput
        if shortcut.matches(event) {
            toggleQuickInput()
            return nil
        }

        if !event.isARepeat,
           event.keyCode == 36 || event.keyCode == 76,
           let surface = window?.firstResponder as? Ghostty.SurfaceView,
           surfaceTree.contains(where: { $0 === surface }) {
            noteRemoteAgentDiscoveryAfterUserSubmit(on: surface)
        }

        return handleQuickInputFocusNavigation(event) ? nil : event
    }

    /// Handles `⌥⌘` arrow navigation between the docked QuickInput composer and terminal splits.
    /// Invoked by `OMGKeyDispatcher` Stage 6 (migrated from `TerminalController`'s local monitor).
    func handleQuickInputFocusNavigation(_ event: NSEvent) -> Bool {
        guard quickInputModel.isPresented,
              let direction = AgentQuickInputFocusDirection.resolve(
                keyCode: event.keyCode,
                modifiers: event.modifierFlags
              ) else {
            return false
        }

        if window?.firstResponder is ComposerTextView {
            switch direction {
            case .up:
                restoreTerminalFocus(
                    surfaceID: quickInputLastTerminalSurfaceID ??
                        quickInputModel.targetSurfaceID
                )
            case .left, .right:
                focusSplitFromQuickInput(direction: direction)
            case .down:
                break
            }
            return true
        }

        guard direction == .down,
              let surface = focusedSurface ?? surfaceTree.first,
              !hasSplitFocusTarget(from: surface, direction: .down) else {
            return false
        }
        presentQuickInput(for: surface, requestFocus: true)
        return true
    }

    private func hasSplitFocusTarget(
        from surface: Ghostty.SurfaceView,
        direction: Ghostty.SplitFocusDirection
    ) -> Bool {
        guard let node = surfaceTree.root?.node(view: surface) else { return false }
        return surfaceTree.focusTarget(
            for: direction.toSplitTreeFocusDirection(),
            from: node
        ) != nil
    }

    private func focusSplitFromQuickInput(
        direction: AgentQuickInputFocusDirection
    ) {
        guard let anchorID = quickInputLastTerminalSurfaceID ??
                quickInputModel.targetSurfaceID,
              let anchor = surfaceTree.first(where: { $0.id == anchorID }),
              hasSplitFocusTarget(
                from: anchor,
                direction: direction.splitDirection
              ) else {
            return
        }
        NotificationCenter.default.post(
            name: Ghostty.Notification.ghosttyFocusSplit,
            object: anchor,
            userInfo: [
                Ghostty.Notification.SplitDirectionKey: direction.splitDirection as Any,
            ]
        )
        quickInputLastTerminalSurfaceID = focusedSurface?.id ?? anchorID
    }

    static func quickInputRequiresSettleDelay(
        text: String,
        usesEditorReplacement: Bool
    ) -> Bool {
        quickInputPreEnterSettleDelay(
            text: text,
            usesEditorReplacement: usesEditorReplacement
        ) > .zero
    }

    static func quickInputPreEnterSettleDelay(
        text: String,
        usesEditorReplacement: Bool
    ) -> Duration {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .zero
        }
        // `sendText` wraps single-line text in `\e[200~...\e[201~` whenever DEC
        // `?2004h` is enabled, and `$EDITOR` helpers write `.response` before
        // exiting and before the parent Agent CLI finishes `tcsetattr` to
        // re-enter raw TUI mode.
        if usesEditorReplacement || text.contains(where: \.isNewline) {
            return .milliseconds(250)
        }
        return .milliseconds(200)
    }

    static func quickInputPostEnterDismissDelay(
        restoreFocus: Bool,
        isPresented: Bool,
        isPinned: Bool,
        isTargetSurface: Bool,
        requiresCommittedResize: Bool
    ) -> Duration {
        guard restoreFocus, isPresented, !isPinned, isTargetSurface, requiresCommittedResize else {
            return .zero
        }
        return .milliseconds(60)
    }

    static let quickInputMaximumFrameLength = 1_048_576

    @discardableResult
    func submitQuickInputText(
        _ text: String,
        to surfaceID: UUID,
        restoreFocus: Bool,
        historyID: UUID? = nil,
        completion: @escaping () -> Void = {}
    ) -> Bool {
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            quickInputModel.setStatusMessage(strings.t("Enter a message first.", "请先输入消息内容。"))
            return false
        }
        guard text.utf8.count <= Self.quickInputMaximumFrameLength, !text.contains("\0") else {
            quickInputModel.setStatusMessage(strings.t("Message exceeds the 1 MiB limit.", "消息大小超过 1 MiB 限制。"))
            return false
        }
        guard !ProgrammaticInputGuard.isGlobalSecureInputActive else {
            quickInputModel.setStatusMessage(strings.quickInputPasswordLockedMessage)
            return false
        }
        guard let surface = surfaceTree.first(where: { $0.id == surfaceID }) else {
            quickInputModel.setStatusMessage(strings.t(
                "The target terminal is no longer available.",
                "目标终端已不可用。"
            ))
            quickInputModel.removeState(for: surfaceID)
            return false
        }
        guard !surface.blocksProgrammaticInput else {
            quickInputModel.setStatusMessage(strings.quickInputPasswordLockedMessage)
            return false
        }
        guard let terminal = surface.surfaceModel else {
            quickInputModel.setStatusMessage(strings.t(
                "The target terminal is no longer available.",
                "目标终端已不可用。"
            ))
            quickInputModel.removeState(for: surfaceID)
            return false
        }
        guard !surface.readonly, !surface.processExited,
              quickInputModel.state(for: surfaceID)?.agentDraftProcessID == nil || terminal.foregroundPID != nil,
              surface.runtimeDescriptor == nil || surface.runtimeConnectionState == .ready,
              surface.runtimeInlineSession == nil || surface.runtimeInlineSession?.isRunningInThisBoot == true else {
            quickInputModel.setStatusMessage(strings.t(
                "The target terminal is not ready. The message is retained.",
                "目标终端尚未就绪，消息已保留。"
            ))
            return false
        }

        if quickInputDraftImportTask != nil, quickInputModel.isAutomaticDraftImport {
            cancelQuickInputDraftImport()
        }
        guard quickInputDraftImportTask == nil else {
            quickInputModel.setStatusMessage(strings.t(
                "Wait for the agent draft to finish importing.",
                "请等待 Agent 草稿导入完成。"
            ))
            return false
        }
        guard quickInputSubmissionTasks[surfaceID] == nil else {
            quickInputModel.setStatusMessage(strings.t(
                "Wait for the previous message to finish sending.",
                "请等待上一条消息发送完成。"
            ))
            return false
        }
        // TUIs often defer bracketed-paste handling. An Enter in the same
        // input batch can be consumed as part of paste instead of submission.
        quickInputSubmissionTasks[surfaceID] = Task { @MainActor [weak self, weak surface] in
            defer { self?.quickInputSubmissionTasks.removeValue(forKey: surfaceID) }
            guard let self, let surface,
                  self.surfaceTree.contains(where: { $0 === surface }) else { return }
            guard !surface.blocksProgrammaticInput else {
                let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                self.quickInputModel.setStatusMessage(currentStrings.quickInputPasswordLockedMessage)
                return
            }
            do {
                var replaceFreezeToken: UUID?
                defer {
                    if let replaceFreezeToken {
                        surface.releaseRenderFreeze(replaceFreezeToken)
                    }
                }
                let postImportDelay = self.quickInputModel.remainingPostImportSettleDelay(for: surfaceID)
                if postImportDelay > .zero {
                    try await Task.sleep(for: postImportDelay)
                    guard !Task.isCancelled, !surface.blocksProgrammaticInput,
                          self.surfaceTree.contains(where: { $0 === surface }), !surface.processExited,
                          !surface.readonly,
                          surface.runtimeDescriptor == nil || surface.runtimeConnectionState == .ready else {
                        if surface.blocksProgrammaticInput {
                            let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                            self.quickInputModel.setStatusMessage(currentStrings.quickInputPasswordLockedMessage)
                        }
                        return
                    }
                }
                let usesEditorReplacement: Bool
                if let shortcut = self.quickInputModel.agentDraftShortcut(
                    for: surfaceID, foregroundPID: terminal.foregroundPID) {
                    usesEditorReplacement = true
                    replaceFreezeToken = try await self.replaceQuickInputAgentDraft(
                        text, for: surface, shortcut: shortcut
                    )
                } else {
                    usesEditorReplacement = false
                    terminal.sendText(text)
                }
                let preEnterDelay = Self.quickInputPreEnterSettleDelay(
                    text: text,
                    usesEditorReplacement: usesEditorReplacement
                )
                if let token = replaceFreezeToken, preEnterDelay > .zero {
                    let freezeSettle = min(preEnterDelay, Self.quickInputReplaceFreezeSettleDelay)
                    try await Task.sleep(for: freezeSettle)
                    replaceFreezeToken = nil
                    surface.releaseRenderFreeze(token)
                    let remainingPreEnter = preEnterDelay - freezeSettle
                    if remainingPreEnter > .zero {
                        try await Task.sleep(for: remainingPreEnter)
                    }
                } else {
                    if let token = replaceFreezeToken {
                        replaceFreezeToken = nil
                        surface.releaseRenderFreeze(token)
                    }
                    if preEnterDelay > .zero {
                        try await Task.sleep(for: preEnterDelay)
                    }
                }
            } catch {
                let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                if surface.blocksProgrammaticInput {
                    self.quickInputModel.setStatusMessage(currentStrings.quickInputPasswordLockedMessage)
                } else {
                    self.quickInputModel.setStatusMessage(currentStrings.t(
                        "Could not send the complete message. Your draft or queued message is retained; retry sending.",
                        "未能发送完整消息，草稿或排队消息已保留，请重试发送。"
                    ))
                }
                return
            }
            guard !Task.isCancelled, !surface.blocksProgrammaticInput,
                  self.surfaceTree.contains(where: { $0 === surface }), !surface.processExited,
                  !surface.readonly,
                  surface.runtimeDescriptor == nil || surface.runtimeConnectionState == .ready else {
                if surface.blocksProgrammaticInput {
                    let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                    self.quickInputModel.setStatusMessage(currentStrings.quickInputPasswordLockedMessage)
                }
                return
            }
            if let historyID,
               self.quickInputModel.state(for: surfaceID)?.queue.first(where: { $0.id == historyID })?.text != text {
                return
            }
            terminal.sendKeyEvent(.init(key: .enter))
            terminal.sendKeyEvent(.init(key: .enter, action: .release))
            self.acknowledgeTerminalAgentState(for: surface)
            // A Quick Input submission is typing into this tab.
            self.noteTabTyping()
            self.quickInputModel.didSubmitAgentDraft(for: surfaceID)
            self.quickInputModel.updateHistoryLocation(
                QuickInputHistoryLocation.from(self.paneSessionContext(for: surface)),
                for: surfaceID
            )
            self.quickInputModel.recordSentText(text, for: surfaceID, historyID: historyID)
            self.quickInputModel.setStatusMessage(nil)
            let postEnterDelay = Self.quickInputPostEnterDismissDelay(
                restoreFocus: restoreFocus,
                isPresented: self.quickInputModel.isPresented,
                isPinned: self.quickInputModel.isPinned,
                isTargetSurface: self.quickInputModel.targetSurfaceID == surfaceID,
                requiresCommittedResize: surface.requiresCommittedDockResize
            )
            if postEnterDelay > .zero {
                try? await Task.sleep(for: postEnterDelay)
            }
            completion()
            if restoreFocus, self.quickInputModel.targetSurfaceID == surfaceID, !self.quickInputModel.isPresented {
                self.hideCoveringEditorWorkspace(surfaceID: surfaceID)
                self.restoreTerminalFocus(surfaceID: surfaceID)
            }
        }
        return true
    }

    func focusQuickInputEditor(_ editor: ComposerTextView, for surfaceID: UUID?) {
        focusQuickInputCompanion(editor, for: surfaceID)
    }

    func focusQuickInputCompanion(_ responder: NSResponder, for surfaceID: UUID?) {
        guard let window else { return }
        if let surfaceID,
           let surface = surfaceTree.first(where: { $0.id == surfaceID }),
           window.firstResponder === surface {
            _ = surface.transferFocusToCompanion {
                window.makeFirstResponder(responder)
            }
        } else {
            window.makeFirstResponder(responder)
        }
    }

    func restoreTerminalFocus(surfaceID: UUID?) {
        guard let surfaceID,
              let surface = surfaceTree.first(where: { $0.id == surfaceID }) else {
            return
        }
        surface.releaseAllRenderFreezes()
        if focusCoveringEditorWorkspace(surfaceID: surface.id) {
            return
        }
        if let window, surface.window === window {
            if window.makeFirstResponder(surface) {
                return
            }
        }
        DispatchQueue.main.async { [weak self, weak surface] in
            guard let self, let surface, let window = self.window else { return }
            if self.focusCoveringEditorWorkspace(surfaceID: surface.id) {
                return
            }
            window.makeFirstResponder(surface)
        }
    }

    func dispatchNextQuickInput(for surfaceID: UUID) {
        guard quickInputAutomaticTasks[surfaceID] == nil,
              agentActivities[surfaceID]?.state == .done,
              quickInputModel.state(for: surfaceID)?.queue.isEmpty == false else { return }
        if ProgrammaticInputGuard.isGlobalSecureInputActive ||
            surfaceTree.first(where: { $0.id == surfaceID })?.blocksProgrammaticInput == true {
            let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
            quickInputModel.setStatusMessage(strings.quickInputPasswordLockedMessage)
            return
        }
        quickInputAutomaticTasks[surfaceID] = Task { @MainActor [weak self] in
            defer { self?.quickInputAutomaticTasks.removeValue(forKey: surfaceID) }
            // Stop hooks report completion before the CLI has returned to its
            // input loop. Do not paste into that in-progress hook invocation.
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            guard let self, self.agentActivities[surfaceID]?.state == .done,
                  let surface = self.surfaceTree.first(where: { $0.id == surfaceID }),
                  !surface.processExited,
                  let item = self.quickInputModel.state(for: surfaceID)?.queue.first else { return }
            guard !surface.blocksProgrammaticInput else {
                let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                self.quickInputModel.setStatusMessage(strings.quickInputPasswordLockedMessage)
                return
            }
            if self.paneSessionContext(for: surface)?.isSSHSession != true {
                let foreground = surface.surfaceModel?.foregroundPID
                let hookMatches = foreground.map {
                    self.agentReducers[surfaceID]?.validationIdentity?.matchesProcessGroup($0) == true
                } ?? false
                let foregroundCommands: String?
                if !hookMatches, let foreground {
                    foregroundCommands = await Self.probeProcessGroupCommandLines(foreground)
                    guard !Task.isCancelled,
                          self.agentActivities[surfaceID]?.state == .done,
                          self.surfaceTree.contains(where: { $0 === surface }),
                          !surface.processExited,
                          !surface.blocksProgrammaticInput,
                          surface.surfaceModel?.foregroundPID == foreground else { return }
                } else {
                    foregroundCommands = nil
                }
                let detected = foregroundCommands.flatMap { LocalAgentProcessDetector.detect(in: $0) }
                guard hookMatches || detected?.rawValue == self.agentActivities[surfaceID]?.source else {
                    let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                    self.quickInputModel.setStatusMessage(strings.t(
                        "The Agent is no longer in the foreground. The queued message is retained.",
                        "Agent 已不在前台，排队消息已保留。"
                    ))
                    return
                }
            }
            self.sendQueuedQuickInput(item.id, from: surfaceID)
        }
    }

    func dispatchCompletedQuickInputQueues() {
        for (surfaceID, activity) in agentActivities where activity.state == .done {
            dispatchNextQuickInput(for: surfaceID)
        }
    }

    func resolveImagePastePath(
        for localFile: URL,
        surfaceID: UUID,
        reportFailure: Bool = false,
        completion: @escaping (String) -> Void
    ) {
        let localPath = Ghostty.Shell.escape(localFile.path)
        guard let context = paneSessionContexts[surfaceID],
              case .sshReady(let ssh, _) = context.state else {
            completion(localPath)
            return
        }

        Task { @MainActor [weak self] in
            do {
                let remotePath = try await SSHImagePasteTransfer.upload(
                    localFile: localFile,
                    to: ssh
                )
                completion(remotePath)
            } catch {
                if reportFailure {
                    let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                    self?.quickInputModel.setStatusMessage(strings.t(
                        "Could not upload image to \(ssh.alias); pasted the local path.",
                        "无法上传图片到 \(ssh.alias)，已粘贴本地路径。"
                    ))
                }
                completion(localPath)
            }
        }
    }

    var hasQuickInputContent: Bool {
        let validIDs = Set(surfaceTree.map(\.id))
        return quickInputModel.paneStates.contains { id, state in
            validIDs.contains(id) && state.hasContent
        }
    }

    func persistedQuickInputState() -> AgentQuickInputRestorableState? {
        quickInputModel.persistedState(validPaneIDs: Set(surfaceTree.map(\.id)))
    }

    func restoreQuickInputState(_ state: AgentQuickInputRestorableState?) {
        quickInputModel.restorePersistedState(
            state,
            validPaneIDs: Set(surfaceTree.map(\.id)),
            fallbackSurfaceID: focusedSurface?.id ?? surfaceTree.first?.id
        )
    }

    func observeQuickInputPersistence() {
        quickInputModel.onPersistedStateChanged = { [weak self] in
            guard let self else { return }
            self.invalidateRestorableState()
            self.workspaceCoordinator.sessions.markDirty()
        }
    }
}
