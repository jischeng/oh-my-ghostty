import Foundation

extension TerminalController {
    private struct RemoteDraftTargetResolution {
        let target: QuickInputRemoteDraftBridge.Target
        let foregroundAgent: SupportedAgent?
    }

    private func resolveRemoteDraftTarget(
        connection: GitSSHConnection,
        ssh: PaneSessionContext.SSH,
        runtime: SessionRuntimeDescriptor?,
        pane: UUID,
        probeForegroundAgent: Bool
    ) async throws -> RemoteDraftTargetResolution {
        if let runtime {
            let target = try await QuickInputRemoteDraftBridge.runtimeTarget(
                connection: connection, revision: runtime.revision, pane: pane
            )
            let agent = probeForegroundAgent
                ? target.commands.flatMap { LocalAgentProcessDetector.detect(in: $0) }
                : nil
            return .init(target: target, foregroundAgent: agent)
        }
        guard ssh.connectionID.hasPrefix("omg-ssh-"),
              ssh.localProcessGroupID == nil,
              let tty = ssh.remoteTTY else {
            throw CocoaError(.featureUnsupported)
        }
        let target = QuickInputRemoteDraftBridge.Target(session: ssh.connectionID, tty: tty)
        let agent = probeForegroundAgent
            ? try await QuickInputRemoteDraftBridge.foregroundAgent(
                connection: connection, session: target.session, tty: target.tty
            )
            : nil
        return .init(target: target, foregroundAgent: agent)
    }

    /// The external editor replaces the CLI's whole input and acknowledges the
    /// exact bytes. Never infer that an old imported prefix is still present.
    @discardableResult
    func replaceQuickInputAgentDraft(
        _ text: String,
        for surface: Ghostty.SurfaceView,
        shortcut: String
    ) async throws -> UUID? {
        guard !surface.blocksProgrammaticInput else {
            throw CancellationError()
        }
        guard let keys = QuickInputDraftBridge.keys(shortcut), let terminal = surface.surfaceModel else {
            throw CocoaError(.featureUnsupported)
        }
        let context = paneSessionContext(for: surface)
        let runtimeIdentity = (surface.runtimeInlineSession?.descriptor ?? surface.runtimeDescriptor)?.identity
        let foregroundPID = terminal.foregroundPID
        func checkTarget() throws {
            guard !Task.isCancelled, !surface.blocksProgrammaticInput, !surface.readonly, !surface.processExited,
                  surfaceTree.contains(where: { $0 === surface }),
                  paneSessionContext(for: surface)?.state == context?.state,
                  (surface.runtimeInlineSession?.descriptor ?? surface.runtimeDescriptor)?.identity == runtimeIdentity,
                  terminal.foregroundPID == foregroundPID else {
                throw CancellationError()
            }
        }
        if let context, context.isSSHSession {
            guard case .sshReady(let ssh, _) = context.state,
                  let connection = try? GitSSHConnection(session: context) else {
                throw CocoaError(.fileReadUnknown)
            }
            let descriptor = surface.runtimeInlineSession?.descriptor ?? surface.runtimeDescriptor
            let runtime = descriptor.flatMap { $0.isLocal ? nil : $0 }
            let target = try await resolveRemoteDraftTarget(
                connection: connection,
                ssh: ssh,
                runtime: runtime,
                pane: surface.runtimeInlineSession?.pane ?? surface.id,
                probeForegroundAgent: false
            ).target
            let request = UUID().uuidString
            var freezeToken: UUID?
            do {
                try await QuickInputRemoteDraftBridge.begin(
                    connection: connection, session: target.session, request: request, tty: target.tty,
                    root: target.root, generation: target.generation, replacement: text
                )
                try checkTarget()
                freezeToken = surface.acquireRenderFreeze(
                    timeout: Self.quickInputRemoteFreezeTimeout,
                    releaseOnPostResizeSettle: false
                )
                QuickInputDraftBridge.sendKeys(keys, to: terminal)
                let received = try await QuickInputRemoteDraftBridge.receive(
                    connection: connection, session: target.session, request: request, root: target.root
                )
                guard received == text else { throw CocoaError(.fileReadCorruptFile) }
                try checkTarget()
            } catch {
                if let token = freezeToken {
                    freezeToken = nil
                    surface.releaseRenderFreeze(token)
                }
                await QuickInputRemoteDraftBridge.finish(
                    connection: connection, session: target.session, request: request, root: target.root
                )
                throw error
            }
            await QuickInputRemoteDraftBridge.finish(
                connection: connection, session: target.session, request: request, root: target.root
            )
            return freezeToken
        } else {
            let request = try QuickInputDraftBridge.shared.begin(surfaceID: surface.id, replacement: text)
            defer {
                QuickInputDraftBridge.shared.finish(request)
            }
            try checkTarget()
            let freezeToken = surface.acquireRenderFreeze(
                timeout: Self.quickInputLocalFreezeTimeout,
                releaseOnPostResizeSettle: false
            )
            var releaseFreezeOnExit = true
            defer {
                if releaseFreezeOnExit {
                    surface.releaseRenderFreeze(freezeToken)
                }
            }
            QuickInputDraftBridge.sendKeys(keys, to: terminal)
            guard let received = try await QuickInputDraftBridge.shared.awaitResponse(
                request, validateTarget: checkTarget
            ) else {
                throw CocoaError(.fileReadUnknown)
            }
            guard received == text else { throw CocoaError(.fileReadCorruptFile) }
            releaseFreezeOnExit = false
            return freezeToken
        }
    }

    func importRemoteQuickInputDraft(
        for surface: Ghostty.SurfaceView,
        context: PaneSessionContext,
        setting: String,
        automatic: Bool = false
    ) {
        let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
        func reportStatus(_ message: String) {
            if !automatic {
                quickInputModel.setStatusMessage(message)
            }
        }
        guard !setting.isEmpty else {
            reportStatus(strings.t(
                "Agent draft import is disabled in Settings.",
                "已在设置中禁用 Agent 草稿导入。"
            ))
            return
        }
        guard !surface.blocksProgrammaticInput else {
            reportStatus(strings.quickInputPasswordLockedMessage)
            return
        }
        guard case .sshReady(let ssh, _) = context.state,
              let connection = try? GitSSHConnection(session: context) else {
            reportStatus(strings.t(
                "SSH session is not ready for draft import.",
                "SSH 会话尚未就绪，暂无法导入草稿。"
            ))
            return
        }
        let descriptor = surface.runtimeInlineSession?.descriptor ?? surface.runtimeDescriptor
        let runtime = descriptor.flatMap { $0.isLocal ? nil : $0 }
        let inlinePane = surface.runtimeInlineSession?.pane
        let runtimePane = inlinePane ?? surface.id
        let runtimeIdentity = descriptor?.identity
        let agent = agentActivity(for: surface).flatMap { SupportedAgent(rawValue: $0.source) }
            ?? agentResumeDescriptor(for: surface)?.agent
        let hasAgentActivity = agentActivity(for: surface) != nil
        let request = UUID().uuidString
        quickInputModel.draftImportGeneration &+= 1
        let generation = quickInputModel.draftImportGeneration
        quickInputModel.isAutomaticDraftImport = automatic
        quickInputDraftImportTask = Task { @MainActor [weak self, weak surface] in
            var target: QuickInputRemoteDraftBridge.Target?
            defer {
                if self?.quickInputModel.draftImportGeneration == generation {
                    self?.quickInputModel.isAutomaticDraftImport = false
                    self?.quickInputDraftImportTask = nil
                }
            }
            @MainActor func isStillTargetingSurface() -> Bool {
                guard !Task.isCancelled, let self, let surface,
                      self.quickInputModel.isPresented,
                      self.quickInputModel.targetSurfaceID == surface.id,
                      self.paneSessionContext(for: surface)?.state == context.state,
                      surface.runtimeInlineSession?.pane == inlinePane,
                      (surface.runtimeInlineSession?.descriptor ?? surface.runtimeDescriptor)?.identity == runtimeIdentity,
                      !surface.blocksProgrammaticInput else { return false }
                return true
            }
            do {
                guard let self else { return }
                let resolution: RemoteDraftTargetResolution
                do {
                    resolution = try await self.resolveRemoteDraftTarget(
                        connection: connection,
                        ssh: ssh,
                        runtime: runtime,
                        pane: runtimePane,
                        probeForegroundAgent: true
                    )
                } catch CocoaError.featureUnsupported {
                    if !automatic, isStillTargetingSurface() {
                        let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                        self.quickInputModel.setStatusMessage(currentStrings.t(
                            "This SSH session has no draft bridge. Connect through OMG SSH to import remote drafts.",
                            "此 SSH 会话没有草稿桥接。请通过 OMG SSH 连接后再导入远程草稿。"
                        ))
                    }
                    return
                }
                let resolved = resolution.target
                let foregroundAgent = resolution.foregroundAgent
                guard !Task.isCancelled else { return }
                guard let keys = QuickInputDraftBridge.importKeys(
                    setting: setting, agent: foregroundAgent ?? agent, hasAgentActivity: hasAgentActivity
                ) else {
                    if !automatic, isStillTargetingSurface() {
                        let currentStrings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                        self.quickInputModel.setStatusMessage(setting == "auto"
                            ? currentStrings.t(
                                "No active Agent detected in this terminal.",
                                "当前终端未检测到运行中的 Agent。"
                            )
                            : currentStrings.t(
                                "Invalid draft-import shortcut. Check Quick Input settings.",
                                "草稿导入快捷键无效，请检查 Quick Input 设置。"
                            ))
                    }
                    return
                }
                target = resolved
                try await QuickInputRemoteDraftBridge.begin(
                    connection: connection, session: resolved.session, request: request, tty: resolved.tty,
                    root: resolved.root, generation: resolved.generation
                )
                guard isStillTargetingSurface(), let surface, let terminal = surface.surfaceModel else {
                    await QuickInputRemoteDraftBridge.finish(
                        connection: connection, session: resolved.session, request: request, root: resolved.root
                    )
                    return
                }
                let importForegroundPID = terminal.foregroundPID
                var freezeToken: UUID? = surface.acquireRenderFreeze(
                    timeout: Self.quickInputRemoteFreezeTimeout,
                    releaseOnPostResizeSettle: false
                )
                @MainActor func releaseFreezeIfNeeded() {
                    if let token = freezeToken {
                        freezeToken = nil
                        surface.releaseRenderFreeze(token)
                    }
                }
                defer { releaseFreezeIfNeeded() }
                QuickInputDraftBridge.sendKeys(keys, to: terminal)
                let text = try await QuickInputRemoteDraftBridge.receive(
                    connection: connection, session: resolved.session, request: request, root: resolved.root
                )
                guard isStillTargetingSurface(), terminal.foregroundPID == importForegroundPID else {
                    releaseFreezeIfNeeded()
                    await QuickInputRemoteDraftBridge.finish(
                        connection: connection, session: resolved.session, request: request, root: resolved.root
                    )
                    return
                }
                if automatic {
                    guard !self.quickInputModel.isEditingQueuedItem,
                          self.quickInputModel.draft.isEmpty else {
                        releaseFreezeIfNeeded()
                        await QuickInputRemoteDraftBridge.finish(
                            connection: connection, session: resolved.session, request: request, root: resolved.root
                        )
                        return
                    }
                }
                self.quickInputModel.importAgentDraft(
                    text,
                    shortcut: QuickInputDraftBridge.shortcut(setting: setting, agent: foregroundAgent ?? agent),
                    processID: importForegroundPID
                )
                if !automatic || !text.isEmpty {
                    let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                    self.quickInputModel.setStatusMessage(strings.quickInputDraftImported)
                }
                await Self.sleepQuickInputImportSettle(for: surface, freezeToken: &freezeToken)
                releaseFreezeIfNeeded()
            } catch {
                if !automatic, !Task.isCancelled, let self, let surface, self.quickInputModel.isPresented,
                   self.quickInputModel.targetSurfaceID == surface.id {
                    let strings = SettingsStrings(language: OhMyGhosttySettings.shared.language)
                    let legacy = (error as NSError).domain == "OMGRemoteDraft" && (error as NSError).code == 1
                    self.quickInputModel.setStatusMessage(legacy
                        ? strings.t("This SSH session has no draft bridge. Ensure remote Python 3 is available, then resume the agent in a new SSH session.",
                                    "此 SSH 会话没有草稿桥接。请确认远端有 Python 3，再在新建 SSH 会话中恢复 Agent。")
                        : strings.t("Remote draft unavailable. Check the connection and the agent's external editor.",
                                    "远程草稿暂不可用，请检查连接和 Agent 的外部编辑器配置。"))
                }
            }
            if let target {
                await QuickInputRemoteDraftBridge.finish(
                    connection: connection, session: target.session, request: request, root: target.root
                )
            }
        }
    }
}
