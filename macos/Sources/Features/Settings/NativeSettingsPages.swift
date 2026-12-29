import AppKit
import Combine
import UserNotifications

extension NativeSettingsController {
    func build(_ tab: OhMyGhosttySettingsTab, into form: NativeSettingsForm) {
        switch tab {
        case .general: general(form)
        case .notifications: notifications(form)
        case .quickInput: quickInput(form)
        case .appearance: appearance(form)
        case .tabs: tabsPage(form)
        case .terminal: terminal(form)
        case .controls: controls(form)
        case .editor: editor(form)
        case .keyboard: keyboard(form)
        case .git:
            form.section(strings.gitSection)
            picker(
                form,
                strings.gitAutoFetchLabel,
                \.gitAutoFetchInterval,
                Array(Set([0, 1, 2, 5, 10, 15, 30, 60, settings.gitAutoFetchInterval])).sorted()
                    .map { ($0, strings.gitAutoFetchIntervalTitle($0)) }
            )
            aiCommitSection(form)
        case .ssh: remoteHosts(form)
        case .mobile: mobileAccess(form)
        case .agents: aiOverview(form)
        case .advanced:
            form.section(strings.settingsLocationsSection)
            let files = NSStackView(views: [
                SettingsActionButton(strings.revealButton) { [weak settings] in
                    settings?.ensureFileExists()
                    NSWorkspace.shared.activateFileViewerSelecting([OhMyGhosttySettings.fileURL])
                },
                SettingsActionButton(strings.openFileButton) { [weak settings] in
                    settings?.ensureFileExists(); NSWorkspace.shared.open(OhMyGhosttySettings.fileURL)
                }
            ])
            form.row(strings.settingsFileLabel,
                     subtitle: (OhMyGhosttySettings.fileURL.path as NSString).abbreviatingWithTildeInPath, control: files)
            form.row(text("Ghostty Config", "Ghostty 配置文件"),
                     subtitle: text("Terminal defaults that OMG settings build on.", "终端默认配置，OMG 设置在其之上生效。"),
                     control: SettingsActionButton(strings.openFileButton) {
                (NSApp.delegate as? AppDelegate)?.ghostty.openConfig()
            })
            form.row(text("Reload OMG Settings", "重新加载 OMG 设置"),
                     subtitle: text("Apply edits made to the settings file by hand.", "应用对设置文件的手动修改。"),
                     control: SettingsActionButton(strings.reloadButton) { [weak self] in
                self?.settings.reloadFromDisk(); self?.select(.advanced)
            })
            form.note(strings.precedenceLabel + " · " + strings.precedenceValue)
            if let error = settings.lastError { form.note(error) }
            plugins(form)
            buildOMGDoctorSection(form, doctor: doctor)
        }
    }

    private func general(_ form: NativeSettingsForm) {
        form.section(strings.languageSection)
        segments(form, strings.languageLabel, \.language, [
            (.system, strings.languageSystem), (.english, "English"), (.simplifiedChinese, "简体中文")
        ])
        startupOptions(form)
        form.link(strings.quitRetention, subtitle: text(
            "Choose which local and SSH sessions keep running.", "选择哪些本地和 SSH 会话在退出后继续运行。"
        )) { [weak self] in
            guard let self else { return }
            self.openSection(.terminal, anchor: self.strings.quitRetention)
        }
        form.section(CoreSetting.Group.lifecycle.title(strings))
        for field in CoreSetting.all where field.group == .lifecycle { core(field.key, in: form) }
        toggle(form, strings.quitWithoutConfirmationLabel, \.quitWithoutConfirmation, help: strings.quitWithoutConfirmationCaption)
    }

    private func notifications(_ form: NativeSettingsForm) {
        form.section(text("System Permissions", "系统权限"))
        addSystemNotificationPermissionRow(to: form)
        form.section(strings.notificationTasks)
        toggle(form, strings.notifyTaskCompleteLabel, \.notifyTaskComplete)
        toggle(form, strings.notifyAttentionLabel, \.notifyAttention)
        toggle(form, strings.notificationAgentStatusIconLabel, \.notificationAgentStatusIcon)

        form.section(strings.notificationDelivery)
        toggle(form, strings.notificationSoundLabel, \.notificationSound)
        let tones = AgentNotificationSoundTone.allCases
        let tonePopup = SettingsPopup(
            titles: tones.map { strings.notificationSoundToneTitle($0) },
            selected: tones.firstIndex(of: settings.notificationSoundTone) ?? 0
        ) { [weak settings] index in
            guard tones.indices.contains(index) else { return }
            let tone = tones[index]
            settings?.notificationSoundTone = tone
            AgentActivityNotification.previewSound(tone)
        }
        tonePopup.isEnabled = settings.notificationSound
        let muted = text("Turn on Play Sound to choose a tone.", "开启“播放提示音”后可选择音色。")
        let toneRow = form.row(strings.notificationSoundToneLabel, subtitle: settings.notificationSound ? "" : muted, control: tonePopup)
        let syncToneControl = { [weak settings, weak tonePopup] in
            guard let settings, let tonePopup else { return }
            tonePopup.isEnabled = settings.notificationSound
            toneRow?.setSubtitle(settings.notificationSound ? "" : muted)
            tonePopup.selectItem(at: tones.firstIndex(of: settings.notificationSoundTone) ?? 0)
        }
        form.refreshers.append(syncToneControl)
        form.retained.append(
            settings.$notificationSound.combineLatest(settings.$notificationSoundTone)
                .receive(on: RunLoop.main)
                .sink { _ in syncToneControl() }
        )
        toggle(form, strings.notificationDockBounceLabel, \.notificationDockBounce)
        core(.notifications, in: form)
    }

    private func addSystemNotificationPermissionRow(to form: NativeSettingsForm) {
        let copy = strings
        let statusLabel = NSTextField(wrappingLabelWithString: copy.systemNotificationStatusNotRequested)
        statusLabel.font = .systemFont(ofSize: 12)
        statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        statusLabel.setContentCompressionResistancePriority(.required, for: .vertical)
        statusLabel.textColor = .secondaryLabelColor

        let requestButton = SettingsActionButton(copy.systemNotificationRequestButton) {}
        let testButton = SettingsActionButton(copy.systemNotificationTestButton) {}
        let openSettingsButton = SettingsActionButton(copy.systemNotificationOpenSettingsButton) {
            OMGSystemNotifications.openSystemNotificationSettings()
        }

        testButton.isHidden = true
        openSettingsButton.isHidden = true
        let applyStatus: @MainActor (UNAuthorizationStatus, String?) -> Void = { [weak statusLabel, weak requestButton, weak testButton, weak openSettingsButton] status, feedback in
            let allowed = status == .authorized || status == .provisional
            requestButton?.isHidden = allowed || status == .denied
            testButton?.isHidden = !allowed
            openSettingsButton?.isHidden = !allowed && status != .denied
            let statusText: String
            let color: NSColor
            switch status {
            case .authorized, .provisional:
                statusText = copy.systemNotificationStatusAllowed
                color = .systemGreen
            case .denied:
                statusText = copy.systemNotificationStatusDenied
                color = .systemOrange
            case .notDetermined:
                statusText = copy.systemNotificationStatusNotRequested
                color = .secondaryLabelColor
            @unknown default:
                statusText = copy.systemNotificationStatusNotRequested
                color = .secondaryLabelColor
            }
            if let feedback, !feedback.isEmpty {
                statusLabel?.stringValue = "\(statusText) · \(feedback)"
            } else {
                statusLabel?.stringValue = statusText
            }
            statusLabel?.textColor = color
        }

        let refreshStatus: (String?) -> Void = { feedback in
            Task { @MainActor in
                let status = await OMGSystemNotifications.authorizationStatus()
                applyStatus(status, feedback)
            }
        }

        requestButton.invoke = {
            Task { @MainActor in
                let granted = await OMGSystemNotifications.ensureAuthorized()
                let status = await OMGSystemNotifications.authorizationStatus()
                applyStatus(status, granted ? nil : copy.systemNotificationTestDeniedCaption)
            }
        }

        testButton.invoke = { [weak settings] in
            Task { @MainActor in
                let playSound = settings?.notificationSound ?? true
                let result = await OMGSystemNotifications.sendTestNotification(
                    title: copy.systemNotificationTestTitle,
                    body: copy.systemNotificationTestBody,
                    playSound: playSound
                )
                let status = await OMGSystemNotifications.authorizationStatus()
                switch result {
                case .sent:
                    applyStatus(status, copy.systemNotificationTestSentCaption)
                case .denied:
                    applyStatus(status, copy.systemNotificationTestDeniedCaption)
                case .failed(let message):
                    applyStatus(status, message)
                }
            }
        }

        let controls = NSStackView(views: [requestButton, testButton, openSettingsButton])
        controls.orientation = .horizontal
        controls.spacing = 8
        if let row = form.row(copy.systemNotificationPermissionLabel, control: controls) {
            row.labels.addArrangedSubview(statusLabel)
            statusLabel.widthAnchor.constraint(equalTo: row.labels.widthAnchor).isActive = true
        }
        form.retained.append(
            NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
                .receive(on: RunLoop.main)
                .sink { _ in refreshStatus(nil) }
        )
        refreshStatus(nil)
    }

    private func tabsPage(_ form: NativeSettingsForm) {
        form.section(strings.layoutSection)
        segments(
            form,
            strings.tabLayoutLabel,
            \.tabLayout,
            [(.vertical, strings.verticalOption), (.horizontal, strings.horizontalOption)]
        )
        segments(
            form,
            strings.sidebarViewModeLabel,
            \.tabSidebarViewMode,
            GhosttyTabSidebarViewMode.allCases.map { ($0, strings.sidebarViewModeTitle($0)) }
        )
        toggle(form, strings.showSidebarLabel, \.sidebarVisible)
        number(form, strings.sidebarWidthLabel, \.defaultSidebarWidth, range: 176...480,
               help: text("All workspaces in a window share one width. A manual resize takes priority.",
                          "同一窗口内的工作区共用宽度。手动调整后，该窗口优先使用调整后的宽度。"))
        toggle(form, strings.rememberSidebarWidthLabel, \.rememberSidebarWidth,
               help: text("Restore the last width when reopening the window.", "下次打开窗口时沿用上次调整的宽度。"))

        form.section(strings.organizationSection)
        picker(form, strings.groupingLabel, \.groupingMode, GhosttyTabGroupingMode.allCases.map { ($0, strings.groupingTitle($0)) })
        picker(form, strings.orderingLabel, \.orderingMode, GhosttyTabOrderingMode.allCases.map { ($0, strings.orderingTitle($0)) })
        picker(form, strings.pathDisplayLabel, \.tabPathDisplay, OhMyGhosttyTabPathDisplay.allCases.map { ($0, strings.pathDisplayTitle($0)) })

        form.section(strings.inboxViewSection)
        picker(form, strings.inboxGroupingLabel, \.tabInboxGroupingMode,
               GhosttyTabGroupingMode.allCases.map { ($0, strings.groupingTitle($0)) })
        picker(form, strings.inboxOrderingLabel, \.tabInboxOrderingMode,
               GhosttyTabOrderingMode.allCases.map { ($0, strings.orderingTitle($0)) })
        picker(form, strings.inboxContinueMinutesLabel, \.tabInboxContinueMinutes,
               OhMyGhosttySettings.inboxContinueMinuteOptions.map { ($0, strings.inboxContinueMinutesTitle($0)) })

        form.section(strings.tabsDisplaySection)
        segments(form, strings.rowDensityLabel, \.tabRowDensity, OhMyGhosttyTabRowDensity.allCases.map { ($0, strings.densityTitle($0)) })
        number(form, strings.tabIconSizeLabel, \.tabIconSize, range: 12...20)
        toggle(form, strings.showShortcutLabelsLabel, \.showShortcutLabels)
        aiTitleSection(form)
        form.section(text("Reset", "重置"))
        form.row(strings.resetTabsButton, control: SettingsActionButton(text("Reset", "重置")) { [weak self] in
            self?.settings.resetTabs(); self?.select(.tabs)
        })
    }

    private func terminal(_ form: NativeSettingsForm) {
        form.section(strings.newSessionInheritanceSection)
        let choices = NewSessionInheritance.allCases.map { ($0, strings.newSessionInheritanceTitle($0)) }
        let tabRow = picker(form, strings.newTabInheritanceLabel, \.newTabInheritance, choices)
        let splitRow = picker(form, strings.newSplitInheritanceLabel, \.newSplitInheritance, choices)
        let warning = strings.newSessionInheritanceResumeWarning
        let refreshInheritance = { [weak settings] in
            guard let settings else { return }
            tabRow?.setSubtitle(settings.newTabInheritance == .agentResume ? warning : "")
            splitRow?.setSubtitle(settings.newSplitInheritance == .agentResume ? warning : "")
        }
        form.refreshers.append(refreshInheritance)
        refreshInheritance()
        form.note(strings.newSessionInheritanceCaption)

        form.section(strings.runtimeTitle)
        toggle(form, strings.localRuntimeLabel, \.localRuntimeEnabled,
               help: text("Keeps up to 4 MiB of history. Turn off for native PTYs. Only affects new terminals.",
                          "最多保留 4 MiB 滚屏记录。关闭后使用原生 PTY，仅影响新终端。"))
        toggle(form, strings.quickTerminalRuntimeLabel, \.quickTerminalRuntimeEnabled,
               help: strings.runtimeQuickTerminalCaption)

        form.section(strings.quitRetention)
        toggle(form, strings.runtimeKeepLocalOnQuit, \.keepLocalSessionsOnQuit)
        toggle(form, strings.runtimeKeepSSHOnQuit, \.keepSSHSessionsOnQuit)
        form.note(strings.runtimeKeepOnQuitCaption)
        form.link(strings.startupModeLabel, subtitle: strings.startupModeTitle(settings.startupMode)) { [weak self] in
            guard let self else { return }
            self.openSection(.general, anchor: self.strings.startupModeLabel)
        }

        form.section(strings.sessionLifetime)
        number(form, strings.detachedHoursLabel, \.runtimeDetachedHours, range: 0...8760,
               help: text("Applies to new sessions. Set to 0 to remove this time limit.", "仅对新会话生效。设为 0 可取消这项时限。"))
        number(form, strings.closeUndoLabel, \.closeUndoRetentionMinutes, range: 0...1440,
               help: text("Within this time, Undo reconnects the same session. Later it opens a new terminal in that folder. 0 closes immediately.",
                          "期限内撤销可接回原会话，超时后只在原目录打开新终端。设为 0 时立即关闭。"))
        let formatter = ISO8601DateFormatter()
        let date = SettingsDatePicker(value: formatter.date(from: settings.runtimeExpiration) ?? Date().addingTimeInterval(86_400)) { [weak settings] in
            settings?.runtimeExpiration = formatter.string(from: $0)
        }
        date.isEnabled = !settings.runtimeExpiration.isEmpty
        let enabled = SettingsSwitch(value: date.isEnabled) { [weak settings, weak date] value in
            date?.isEnabled = value
            settings?.runtimeExpiration = value ? formatter.string(from: date?.dateValue ?? Date()) : ""
        }
        form.row(strings.expirationLabel, control: NSStackView(views: [enabled, date]))
        toggle(form, strings.runtimeCloseOnDone, \.runtimeCloseOnAgentDone,
               help: strings.runtimeCloseOnDoneCaption)
        number(form, strings.runtimeDoneGrace, \.runtimeDoneGraceSeconds, range: 1...86400,
               enabledBy: \.runtimeCloseOnAgentDone)

        form.section(strings.runtimeActions)
        form.row(text("Local and SSH sessions", "本地与 SSH 会话"),
                 control: SettingsActionButton(text("View all sessions…", "查看所有会话…")) { SessionRuntimeOverview.show() },
                 help: text("View, reconnect or close a running session.", "查看、重新连接或关闭运行中的会话。"))
        form.row(strings.runtimeLocalOpen, control: SettingsActionButton(text("Open…", "打开…")) { [weak self] in
            guard let self, let window = self.view.window else { return }
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.beginSheetModal(for: window) { [weak self] response in
                guard response == .OK, let self, let url = panel.url else { return }
                do { try SessionRuntimeConnections.shared.openLocal(workingDirectory: url.path, policy: self.validatedRuntimePolicy()) } catch { self.showError(error) }
            }
        })
        let closes = SessionRuntimeCloseQueue.shared
        let count = NSTextField(labelWithString: String(closes.requests.count))
        let pending = form.row(text("Pending closes", "待确认的关闭请求"),
            control: NSStackView(views: [count, SettingsActionButton(text("Retry", "重试")) { closes.retry() }]))
        pending?.setVisible(!closes.requests.isEmpty)
        let pendingToken = closes.$requests.receive(on: RunLoop.main).sink { [weak count] requests in
            count?.stringValue = String(requests.count)
            pending?.setVisible(!requests.isEmpty)
        }
        form.retained.append(pendingToken)

        core(.shell, in: form)
    }

    private func appearance(_ form: NativeSettingsForm) {
        form.section(strings.terminalThemeSection)
        picker(form, strings.appearancePickerLabel, \.windowThemeOverride, [
            (nil, text("Follow terminal", "跟随终端")), (.system, text("System", "系统")), (.light, text("Light", "浅色")), (.dark, text("Dark", "深色"))
        ])
        let inherited = text("Terminal default", "沿用终端主题")
        form.link(strings.lightThemeLabel, subtitle: settings.lightThemeOverride ?? inherited) { [weak self] in
            self?.openThemes(light: true)
        }?.setAccessibilityIdentifier("settings.theme.light")
        form.link(strings.darkThemeLabel, subtitle: settings.darkThemeOverride ?? inherited) { [weak self] in
            self?.openThemes(light: false)
        }?.setAccessibilityIdentifier("settings.theme.dark")

        form.section(strings.fontSection)
        picker(form, strings.fontFamilyLabel, \.fontFamilyOverride,
               [(nil, text("Default", "默认"))] + Array(Set(NSFontManager.shared.availableFontFamilies +
                [settings.fontFamilyOverride].compactMap { $0 })).sorted().map { (Optional($0), $0) })
        optionalNumber(form, strings.fontSizeLabel, \.fontSizeOverride, fallback: { [weak self] in
            guard let self else { return 13 }
            let value = self.settings.effectiveAppearance(using: self.inheritedConfig).fontSize
            return value.inheritedValue ?? value.defaultValue
        }, range: 6...72, step: 0.5)
        core("window-inherit-font-size", in: form)
        form.section(strings.cursorSection)
        picker(form, strings.cursorStyleLabel, \.cursorStyleOverride,
               [(nil, text("Default", "默认"))] + OhMyGhosttyCursorStyle.allCases.map { (Optional($0), strings.cursorTitle($0)) })
        core("cursor-style-blink", in: form)
        form.section(strings.transparencySection)
        picker(form, strings.backgroundBlurLabel, \.backgroundBlurOverride,
               [(nil, text("Default", "默认"))] + OhMyGhosttyBackgroundBlur.allCases.map { (Optional($0), strings.blurTitle($0)) })
        optionalNumber(form, strings.focusedOpacityLabel, \.backgroundOpacityOverride, fallback: { [weak self] in
            guard let self else { return 1 }
            return self.settings.effectiveAppearance(using: self.inheritedConfig).backgroundOpacity.inheritedValue ?? 1
        }, range: 0.05...1, step: 0.05)
        let unfocusedOpacity = SettingsSlider(value: settings.unfocusedSplitOpacity, minimum: 0.15) { [weak settings] in
            settings?.unfocusedSplitOpacity = $0
        }
        let resetOpacity = SettingsActionButton(text("Default", "默认")) { [weak settings] in
            settings?.unfocusedSplitOpacity = 0.9
        }
        form.row(strings.unfocusedOpacityLabel, control: NSStackView(views: [unfocusedOpacity, resetOpacity]))
        form.refreshers.append { [weak settings, weak unfocusedOpacity] in
            if let settings { unfocusedOpacity?.setValue(settings.unfocusedSplitOpacity) }
        }
        form.note(text(
            "Background opacity also affects sidebars. Unfocused opacity controls native split dimming; 100% disables dimming.",
            "背景不透明度也影响侧栏等界面。非聚焦不透明度控制原生分屏淡化，100% 表示不淡化。"
        ))
        form.section(strings.focusedSplitBorderSection)
        toggle(form, strings.focusedSplitBorderLabel, \.focusedSplitBorder)
        picker(form, strings.markerPositionLabel, \.focusedSplitBorderPosition, [
            (.top, text("Top", "顶部")), (.bottom, text("Bottom", "底部")),
            (.left, text("Left", "左侧")), (.right, text("Right", "右侧"))
        ], enabledBy: \.focusedSplitBorder)
        number(form, strings.markerWidthLabel, \.focusedSplitBorderWidth, range: 1...6, step: 0.5, enabledBy: \.focusedSplitBorder)
        form.section(strings.resizeRenderingSection)
        let resizeModes = TerminalResizeRenderingMode.allCases
        let resizePopup = SettingsPopup(
            titles: resizeModes.map { strings.terminalResizeRenderingTitle($0) },
            selected: resizeModes.firstIndex(of: settings.terminalResizeRendering) ?? 0
        ) { [weak settings] index in
            guard resizeModes.indices.contains(index) else { return }
            settings?.terminalResizeRendering = resizeModes[index]
        }
        form.row(
            strings.terminalResizeRenderingLabel,
            control: resizePopup,
            help: strings.terminalResizeRenderingCaption
        )
        form.refreshers.append { [weak settings, weak resizePopup] in
            guard let settings else { return }
            resizePopup?.selectItem(at: resizeModes.firstIndex(of: settings.terminalResizeRendering) ?? 0)
        }
        form.section(text("Reset", "重置"))
        form.row(strings.resetAppearanceButton,
                 subtitle: text("Uses terminal defaults until you choose a value.", "未自定义的选项沿用终端配置。"),
                 control: SettingsActionButton(text("Reset", "重置")) { [weak self] in
            self?.settings.resetAppearance(); self?.select(.appearance)
        })
    }

    private var inheritedConfig: Ghostty.Config {
        (NSApp.delegate as? AppDelegate)?.ghostty.inheritedConfig ?? Ghostty.Config(at: nil)
    }

    private func optionalNumber(_ form: NativeSettingsForm, _ title: String,
                                _ key: ReferenceWritableKeyPath<OhMyGhosttySettings, Double?>,
                                fallback: @escaping () -> Double, range: ClosedRange<Double>, step: Double) {
        if range.upperBound == 1 {
            let control = SettingsSlider(value: settings[keyPath: key] ?? fallback()) { [weak settings] in settings?[keyPath: key] = $0 }
            let reset = SettingsActionButton(text("Default", "默认")) { [weak settings, weak control] in
                settings?[keyPath: key] = nil; control?.setValue(fallback())
            }
            form.row(title, control: NSStackView(views: [control, reset]))
            form.refreshers.append { [weak settings, weak control] in
                control?.setValue(settings?[keyPath: key] ?? fallback())
            }
            return
        }
        let control = SettingsNumberField(value: settings[keyPath: key] ?? fallback(), range: range, step: step) { [weak settings] in settings?[keyPath: key] = $0
        }
        let reset = SettingsActionButton(text("Default", "默认")) { [weak settings, weak control] in
            settings?[keyPath: key] = nil
            control?.field.doubleValue = fallback()
            control?.stepper.doubleValue = fallback()
        }
        let stack = NSStackView(views: [control, reset])
        stack.spacing = 8
        form.row(title, control: stack)
        form.refreshers.append { [weak settings, weak control] in
            guard let control, control.field.currentEditor() == nil else { return }
            control.field.doubleValue = settings?[keyPath: key] ?? fallback()
            control.stepper.doubleValue = control.field.doubleValue
        }
    }

    private func editor(_ form: NativeSettingsForm) {
        form.section(strings.editorOpeningSection)
        picker(form, strings.editorFileOpenDestinationLabel, \.editorFileOpenDestination, EditorOpenDestination.allCases.map { ($0, strings.editorOpenDestinationTitle($0)) })
        picker(form, strings.editorDirectoryOpenDestinationLabel, \.editorDirectoryOpenDestination, EditorOpenDestination.allCases.map { ($0, strings.editorOpenDestinationTitle($0)) })
        form.section(strings.editorBehaviorSection)
        segments(form, strings.editorKeymapPresetLabel, \.editorKeymapPreset, EditorKeymapPreset.allCases.map { ($0, strings.editorKeymapPresetTitle($0)) })
        toggle(form, strings.editorWordWrapLabel, \.editorWordWrap)
        toggle(form, strings.editorAutoClosePairsLabel, \.editorAutoClosePairs)
        form.section(strings.editorTypographySection)
        picker(form, strings.editorFontFamilyLabel, \.editorFontFamily, EditorFontFamily.allCases.map { ($0, strings.editorFontFamilyTitle($0)) })
        number(form, strings.editorFontSizeLabel, \.editorFontSize, range: 8...36, step: 0.5)
        number(form, strings.editorTabWidthLabel, \.editorTabWidth, range: 1...12)

        form.section(strings.editorThemeSection)
        picker(
            form,
            strings.editorBackgroundModeLabel,
            \.editorBackgroundMode,
            EditorBackgroundMode.allCases.map { ($0, strings.editorBackgroundModeTitle($0)) }
        )?.setSubtitle(text("Saved for older versions. Syntax Theme controls the background.",
                            "供旧版使用。当前背景由代码风格主题决定。"))
        let catalogs = Array(Set(GhosttyThemeCatalog.availableThemes() + [settings.editorThemeName].compactMap { $0 })).sorted()
        let options = [("follow", strings.editorSyntaxThemeTitle(.followTerminal))] +
            catalogs.map { ("catalog:" + $0, $0) } +
            EditorSyntaxTheme.allCases.filter { $0 != .followTerminal }.map { ("builtin:" + $0.rawValue, strings.editorSyntaxThemeTitle($0)) }
        let selected = settings.editorThemeName.map { "catalog:" + $0 } ??
            (settings.editorSettings.followsOMG ? "follow" : "builtin:" + settings.editorSyntaxTheme.rawValue)
        let syntaxPopup = SettingsPopup(
            titles: options.map(\.1),
            selected: options.firstIndex { $0.0 == selected } ?? 0
        ) { [weak settings] index in
            guard options.indices.contains(index) else { return }
            let value = options[index].0
            if value.hasPrefix("catalog:") {
                settings?.editorThemeName = String(value.dropFirst(8))
            } else {
                settings?.editorThemeName = nil
                settings?.editorSyntaxTheme = value == "follow" ? .followTerminal :
                    EditorSyntaxTheme(rawValue: String(value.dropFirst(8))) ?? .followTerminal
            }
        }
        let syntaxRow = form.row(strings.editorSyntaxThemeLabel, control: syntaxPopup)

        let opacity = SettingsNumberField(value: settings.editorOpacity, range: 0.05...1, step: 0.05) { [weak settings] in
            settings?.editorOpacity = $0
        }
        opacity.field.formatter = SettingsOpacityFormatter()
        form.row(strings.backgroundOpacityLabel, control: opacity)

        let blur = SettingsPopup(
            titles: OhMyGhosttyBackgroundBlur.allCases.map { strings.blurTitle($0) },
            selected: OhMyGhosttyBackgroundBlur.allCases.firstIndex(of: settings.editorBlur) ?? 0
        ) { [weak settings] in
            settings?.editorBlur = OhMyGhosttyBackgroundBlur.allCases[$0]
        }
        form.row(strings.backgroundBlurLabel, control: blur)

        let refreshThemeControls = { [weak self, weak syntaxPopup, weak opacity, weak blur] in
            guard let self else { return }
            let currentSelected = self.settings.editorThemeName.map { "catalog:" + $0 } ??
                (self.settings.editorSettings.followsOMG ? "follow" : "builtin:" + self.settings.editorSyntaxTheme.rawValue)
            syntaxPopup?.selectItem(at: options.firstIndex { $0.0 == currentSelected } ?? 0)
            let editable = !self.settings.editorSettings.followsOMG
            let explanation = editable ? "" : self.strings.editorThemeInheritedCaption
            if (syntaxRow?.subtitleText ?? "") != explanation { syntaxRow?.setSubtitle(explanation) }
            opacity?.field.isEnabled = editable
            opacity?.stepper.isEnabled = editable
            blur?.isEnabled = editable
            if opacity?.field.currentEditor() == nil {
                let value = editable ? self.settings.editorOpacity :
                    self.settings.effectiveAppearance(using: self.inheritedConfig).backgroundOpacity.effectiveValue
                opacity?.field.doubleValue = value
                opacity?.stepper.doubleValue = value
            }
            let blurValue = editable ? self.settings.editorBlur : self.settings.backgroundBlurOverride ?? self.inheritedConfig.editorBackgroundBlur
            blur?.selectItem(at: OhMyGhosttyBackgroundBlur.allCases.firstIndex(of: blurValue) ?? 0)
        }
        refreshThemeControls()
        form.refreshers.append(refreshThemeControls)

        form.section(text("Reset", "重置"))
        form.row(strings.resetEditorButton, control: SettingsActionButton(text("Reset", "重置")) { [weak self] in
            guard let self else { return }
            self.settings.editorFileOpenDestination = .currentPane
            self.settings.editorDirectoryOpenDestination = .currentPane
            self.settings.editorKeymapPreset = .idea
            self.settings.editorBackgroundMode = .followTerminal
            self.settings.editorSyntaxTheme = .followTerminal
            self.settings.editorThemeName = nil
            self.settings.editorAutoClosePairs = true
            self.settings.editorOpacity = 1
            self.settings.editorBlur = .disabled
            self.settings.editorFontFamily = .jetbrainsMono
            self.settings.editorFontSize = 13
            self.settings.editorTabWidth = 4
            self.settings.editorWordWrap = false
            self.select(.editor)
        })
    }

    private func quickInput(_ form: NativeSettingsForm) {
        form.section(strings.composerSection)
        number(form, strings.quickInputHeightLabel, \.quickInputHeight,
               range: Double(AgentQuickInputMetrics.minimumHeight)...Double(AgentQuickInputMetrics.maximumHeight))
        let quickInputOpacity = SettingsSlider(
            value: settings.quickInputOpacity,
            minimum: AgentQuickInputMetrics.minimumOpacity
        ) { [weak settings] in
            settings?.quickInputOpacity = $0
        }
        let resetQuickInputOpacity = SettingsActionButton(text("Default", "默认")) { [weak settings, weak quickInputOpacity] in
            settings?.quickInputOpacity = AgentQuickInputMetrics.defaultOpacity
            quickInputOpacity?.setValue(AgentQuickInputMetrics.defaultOpacity)
        }
        form.row(
            strings.quickInputOpacityLabel,
            control: NSStackView(views: [quickInputOpacity, resetQuickInputOpacity]),
            help: strings.quickInputOpacityCaption
        )
        form.refreshers.append { [weak settings, weak quickInputOpacity] in
            if let settings { quickInputOpacity?.setValue(settings.quickInputOpacity) }
        }
        let shortcut = OMGKeyboardShortcut(storageValue: settings.quickInputShortcut)?.displayValue ?? settings.quickInputShortcut
        form.link(text("Quick Input Shortcut", "快速输入快捷键"),
                  subtitle: shortcut + text(" · Edit in Shortcuts", " · 前往快捷键设置修改")) { [weak self] in
            guard let self else { return }
            self.openSection(.keyboard, anchor: self.strings.quickInputShortcutLabel)
        }

        form.section(strings.quickInputBehavior)
        toggle(form, strings.openQuickInputOnAgentStartLabel, \.openQuickInputOnAgentStart,
               help: strings.openQuickInputOnAgentStartCaption)
        toggle(form, strings.openQuickInputOnAgentCompleteLabel, \.openQuickInputOnAgentComplete,
               help: strings.openQuickInputOnAgentCompleteCaption)
        toggle(form, strings.quickInputControlJNewlineLabel, \.quickInputControlJNewline)
        form.toggle(strings.quickInputImportLabel, value: !settings.quickInputImportShortcut.isEmpty, help: strings.quickInputImportCaption) { [weak settings] in
            settings?.quickInputImportShortcut = $0 ? "auto" : ""
        }
        if !settings.quickInputImportShortcut.isEmpty, settings.quickInputImportShortcut != "auto",
           QuickInputDraftBridge.keys(settings.quickInputImportShortcut) == nil {
            form.note(strings.quickInputImportInvalid)
        }

        form.section(strings.quickInputHistoryTitle)
        picker(form, strings.quickInputHistoryScopeLabel, \.quickInputHistoryScope, QuickInputHistoryScope.allCases.map { ($0, strings.quickInputHistoryScopeName($0)) })
        let shareByDirectory = SettingsSwitch(value: settings.quickInputHistoryShareByDirectory) { [weak settings] in
            settings?.quickInputHistoryShareByDirectory = $0
        }
        shareByDirectory.isEnabled = settings.quickInputHistoryScope != .global
        form.row(
            strings.quickInputHistoryShareByDirectoryLabel,
            control: shareByDirectory,
            help: strings.quickInputHistoryShareByDirectoryCaption
        )
        form.refreshers.append { [weak settings, weak shareByDirectory] in
            guard let settings else { return }
            shareByDirectory?.state = settings.quickInputHistoryShareByDirectory ? .on : .off
            shareByDirectory?.isEnabled = settings.quickInputHistoryScope != .global
        }
        segments(form, strings.quickInputHistoryInsertionLabel, \.quickInputHistoryInsertionMode, QuickInputHistoryInsertionMode.allCases.map { ($0, strings.quickInputHistoryInsertionName($0)) })
        number(form, strings.quickInputHistoryRetentionLabel, \.quickInputHistoryRetentionDays, range: 1...365)
        toggle(form, strings.quickInputHistoryKeepLabel, \.quickInputHistoryKeepAfterQuit, help: strings.quickInputHistoryPrivacyCaption)
        form.row(strings.quickInputHistoryClearButton, control: SettingsActionButton(text("Clear…", "清除…")) { [weak self] in
            guard let self else { return }
            self.confirm(self.strings.quickInputHistoryClearTitle, message: self.strings.quickInputHistoryClearMessage,
                         actionTitle: self.strings.quickInputHistoryClearConfirm) { QuickInputHistoryStore.shared.clear() }
        })
        if QuickInputHistoryStore.shared.storageError != nil { form.note(strings.quickInputHistoryStorageError) }
    }

    private func controls(_ form: NativeSettingsForm) {
        core(.mouse, in: form)
        core(.selection, in: form)
        core(.clipboard, in: form)
    }

    private func keyboard(_ form: NativeSettingsForm) {
        form.section(strings.windowShortcutsSection,
                     caption: text("Click a shortcut, then press the new key combination. Press Esc to cancel.",
                                   "点击快捷键后按下新的组合键即可修改，按 Esc 取消。"))
        shortcut(form, strings.quickInputShortcutLabel, value: settings.quickInputShortcut,
                 fallback: OMGKeyboardShortcut.defaultQuickInput.storageValue) { [weak settings] in settings?.quickInputShortcut = $0 }
        shortcut(form, strings.toggleSidebarLabel, value: settings.toggleSidebarShortcut,
                 fallback: OMGKeyboardShortcut.defaultToggleSidebar.storageValue,
                 menuAction: #selector(AppDelegate.toggleSidebar(_:))) { [weak settings] in settings?.toggleSidebarShortcut = $0 }
        shortcut(form, strings.toggleInboxShortcutLabel, value: settings.toggleInboxShortcut,
                 fallback: OMGKeyboardShortcut.defaultToggleInbox.storageValue,
                 menuAction: #selector(AppDelegate.toggleInbox(_:))) { [weak settings] in settings?.toggleInboxShortcut = $0 }
        shortcut(form, strings.toggleInspectorLabel, value: settings.toggleInspectorShortcut,
                 fallback: OMGKeyboardShortcut.defaultToggleInspector.storageValue,
                 menuAction: #selector(AppDelegate.toggleInspector(_:))) { [weak settings] in settings?.toggleInspectorShortcut = $0 }
        shortcut(form, strings.workspaceShortcutLabel, value: TerminalWorkspaceStore.shared.shortcut(slot: 0),
                 fallback: TerminalWorkspaceStore.defaultShortcut(slot: 0), workspaceSlot: 0) {
            TerminalWorkspaceStore.shared.setShortcut(slot: 0, value: $0)
        }
        numberShortcuts(form)
        core(.keyboard, in: form)
        toggle(
            form,
            strings.disableGhosttyCmdEnterLabel,
            \.disableGhosttyCmdEnter,
            help: strings.disableGhosttyCmdEnterCaption
        )
        form.row(strings.keybindingsSection,
                 subtitle: text("Terminal keybindings are defined in the Ghostty config file.", "终端快捷键在 Ghostty 配置文件中定义。"),
                 control: SettingsActionButton(strings.openFileButton) { (NSApp.delegate as? AppDelegate)?.ghostty.openConfig() })
    }

    /// One modifier choice per "modifier + digit" family instead of a row per digit.
    private func numberShortcuts(_ form: NativeSettingsForm) {
        typealias Modifiers = OMGNumberShortcutModifiers
        form.section(strings.numberShortcutsSection,
                     caption: text("Hold the modifier and press a number to jump straight to that position. Combinations used by another row are unavailable.",
                                   "按住修饰键再按数字，直接切换到对应位置。已被其他行占用的组合不可选。"))
        let settings = settings
        let store = TerminalWorkspaceStore.shared
        let digits = text("number", "数字")
        func title(_ value: Modifiers) -> String { value.symbols + " + " + digits }
        struct Family {
            let options: [Modifiers?]
            let mixed: Bool
            let bindings: () -> [String]
            weak var popup: SettingsPopup?
        }
        var families: [Family] = []
        let refresh = { (families: [Family]) in
            let bindings = families.map { $0.bindings() }
            for (index, family) in families.enumerated() {
                let taken = Set(bindings.indices.filter { $0 != index }.flatMap { bindings[$0] })
                family.popup?.disabledIndices = Set(family.options.indices.filter { option in
                    if family.mixed && option == 0 { return true }
                    let modifiers = family.options[option] ?? .command
                    return (1...bindings[index].count).contains { taken.contains(modifiers.shortcut(digit: $0)) }
                })
            }
        }
        func family(_ label: String, range: String, options: [Modifiers], defaultTitle: String? = nil,
                    bindings: @escaping () -> [String], apply: @escaping (Modifiers?) -> Void) {
            let current = Modifiers.shared(by: bindings())
            let mixed = current == nil
            let leading = mixed ? text("Custom", "自定义") : defaultTitle
            let all: [Modifiers?] = (leading == nil ? [] : [nil]) + options.map(Optional.init)
            let titles = all.map { $0.map(title) ?? leading ?? "" }
            let selected = all.firstIndex(of: current) ?? 0
            let popup = SettingsPopup(titles: titles, selected: selected) { index in
                guard all.indices.contains(index), all[index] != nil || defaultTitle != nil else { return }
                apply(all[index])
                refresh(families)
            }
            form.row(label, subtitle: range, control: popup)
            families.append(.init(options: all, mixed: mixed, bindings: bindings, popup: popup))
        }
        family(strings.tabNumbers, range: text("Tabs 1–9", "标签页 1–9"),
               options: Modifiers.allCases.filter { $0 != .command },
               defaultTitle: title(.command) + text(" (Default)", "（默认）"),
               bindings: { (1...9).map { (settings.tabNumberModifiers ?? .command).shortcut(digit: $0) } },
               apply: { settings.tabNumberModifiers = $0 })
        family(strings.panelNumbers, range: text("Panels 1–4", "面板 1–4"), options: Modifiers.allCases,
               bindings: { (1...4).map { settings.inspectorPanelShortcut(slot: $0) } },
               apply: { value in
                   guard let value else { return }
                   for slot in 1...4 { settings.setInspectorPanelShortcut(slot: slot, value: value.shortcut(digit: slot)) }
               })
        // Workspace shortcuts are matched only for Command chords.
        family(strings.workspaceNumbers, range: text("Workspaces 1–9", "工作区 1–9"),
               options: Modifiers.allCases.filter { $0.flags.contains(.command) },
               bindings: { (1...9).map { store.shortcut(slot: $0) } },
               apply: { value in
                   guard let value else { return }
                   for slot in 1...9 { store.setShortcut(slot: slot, value: value.shortcut(digit: slot)) }
               })
        refresh(families)
    }

    private func shortcut(_ form: NativeSettingsForm, _ title: String, value: String, fallback: String? = nil, workspaceSlot: Int? = nil,
                          menuAction: Selector? = nil, change: @escaping (String) -> Void) {
        let button = ShortcutRecorderButton()
        button.updateShortcut(value)
        let conflict = NSTextField(wrappingLabelWithString: "")
        conflict.font = .systemFont(ofSize: 11)
        conflict.textColor = .systemOrange
        let copy = strings
        func update(_ value: String) {
            let duplicate = workspaceSlot.flatMap { TerminalWorkspaceStore.shared.shortcutConflict(slot: $0) } ??
                OMGKeyboardShortcut(storageValue: value)?.conflictingMenuItemTitle(excluding: menuAction)
            conflict.stringValue = duplicate.map {
                copy.shortcutConflictCaption($0)
            } ?? ""
            conflict.isHidden = conflict.stringValue.isEmpty
        }
        update(value)
        var current = value
        button.widthAnchor.constraint(equalToConstant: 120).isActive = true
        button.toolTip = text("Click, then press a new shortcut", "点击后按下新的快捷键")
        let reset = SettingsActionButton("") {}
        reset.image = NSImage(systemSymbolName: "arrow.counterclockwise", accessibilityDescription: text("Reset", "重置"))
        reset.imagePosition = .imageOnly
        reset.isBordered = false
        reset.toolTip = text("Restore default shortcut", "恢复默认快捷键")
        reset.isEnabled = fallback != nil && value != fallback
        button.onCapture = { [weak button, weak reset] shortcut in
            guard workspaceSlot == nil || shortcut.modifiers.contains(.command) else {
                button?.updateShortcut(current); NSSound.beep(); return
            }
            current = shortcut.storageValue
            change(current); button?.updateShortcut(current); update(current)
            reset?.isEnabled = fallback != nil && current != fallback
        }
        let controls = NSStackView(views: [button])
        if let fallback {
            reset.invoke = { [weak reset] in
                current = fallback
                change(fallback); button.updateShortcut(fallback); update(fallback)
                reset?.isEnabled = false
            }
            controls.addArrangedSubview(reset)
        }
        if let row = form.row(title, control: controls) {
            row.labels.addArrangedSubview(conflict)
            conflict.widthAnchor.constraint(equalTo: row.labels.widthAnchor).isActive = true
        }
    }

    func confirm(
        _ title: String,
        message: String = "",
        actionTitle: String? = nil,
        from presenter: NSWindow? = nil,
        action: @escaping () -> Void
    ) {
        guard let window = presentingWindow(from: presenter) else { return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: actionTitle ?? text("Continue", "继续"))
        alert.addButton(withTitle: text("Cancel", "取消"))
        alert.beginSheetModal(for: window) { if $0 == .alertFirstButtonReturn { action() } }
    }
}
