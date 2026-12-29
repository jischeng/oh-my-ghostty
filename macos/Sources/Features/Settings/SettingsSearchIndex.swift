import Foundation

@MainActor
struct SettingsSearchIndex {
    private struct Row {
        let label: KeyPath<SettingsStrings, String>
        let aliases: String

        init(_ label: KeyPath<SettingsStrings, String>, _ aliases: String = "") {
            self.label = label
            self.aliases = aliases
        }
    }

    private struct Candidate {
        let entry: SettingsSearchEntry
        let labels: [String]
        let names: String
        let terms: String
        let context: String
    }

    private static let rows: [String: Row] = [
        "tabs.layout": .init(\.tabLayoutLabel),
        "tabs.sidebarWidth": .init(\.sidebarWidthLabel, "sidebar width left sidebar 侧边栏宽度 左侧栏宽度"),
        "tabs.sidebarView": .init(\.sidebarViewModeLabel),
        "tabs.rememberSidebarWidth": .init(\.rememberSidebarWidthLabel, "remember width 记住宽度"),
        "tabs.sidebarVisible": .init(\.showSidebarLabel),
        "tabs.grouping": .init(\.groupingLabel),
        "tabs.ordering": .init(\.orderingLabel),
        "tabs.pathDisplay": .init(\.pathDisplayLabel),
        "tabs.inboxGrouping": .init(\.inboxGroupingLabel),
        "tabs.inboxOrdering": .init(\.inboxOrderingLabel),
        "tabs.inboxContinueMinutes": .init(\.inboxContinueMinutesLabel),
        "tabs.showShortcutLabels": .init(\.showShortcutLabelsLabel),
        "appearance.tabIconSize": .init(\.tabIconSizeLabel),
        "appearance.tabRowDensity": .init(\.rowDensityLabel),
        "appearance.windowTheme": .init(\.appearancePickerLabel),
        "appearance.lightTheme": .init(\.lightThemeLabel),
        "appearance.darkTheme": .init(\.darkThemeLabel),
        "appearance.fontFamily": .init(\.fontFamilyLabel),
        "appearance.fontSize": .init(\.fontSizeLabel),
        "appearance.cursorStyle": .init(\.cursorStyleLabel),
        "appearance.backgroundBlur": .init(\.backgroundBlurLabel),
        "terminal.focusedSplitBorder": .init(\.focusedSplitBorderLabel),
        "terminal.focusedSplitBorderWidth": .init(\.markerWidthLabel),
        "terminal.focusedSplitBorderPosition": .init(\.markerPositionLabel),
        "appearance.backgroundOpacity": .init(\.focusedOpacityLabel, "background-opacity"),
        "appearance.unfocusedSplitOpacity": .init(\.unfocusedOpacityLabel, "unfocused-split-opacity"),
        "terminal.resizeRendering": .init(\.terminalResizeRenderingLabel),
        "notifications.taskComplete": .init(\.notifyTaskCompleteLabel),
        "notifications.attention": .init(\.notifyAttentionLabel),
        "notifications.sound": .init(\.notificationSoundLabel),
        "notifications.soundTone": .init(\.notificationSoundToneLabel),
        "notifications.dockBounce": .init(\.notificationDockBounceLabel),
        "notifications.agentStatusIcon": .init(\.notificationAgentStatusIconLabel, "agent status logo"),
        "agents.openQuickInputOnStart": .init(\.openQuickInputOnAgentStartLabel),
        "agents.openQuickInputOnComplete": .init(\.openQuickInputOnAgentCompleteLabel),
        "keyboard.tabNumberModifiers": .init(\.tabNumbers),
        "keyboard.inspectorPanel1": .init(\.panelNumbers),
        "keyboard.inspectorPanel2": .init(\.panelNumbers),
        "keyboard.inspectorPanel3": .init(\.panelNumbers),
        "keyboard.inspectorPanel4": .init(\.panelNumbers),
        "keyboard.quickInputHeight": .init(\.quickInputHeightLabel),
        "keyboard.quickInputOpacity": .init(\.quickInputOpacityLabel, "快速输入透明度"),
        "keyboard.quickInputControlJNewline": .init(\.quickInputControlJNewlineLabel),
        "keyboard.quickInputImportShortcut": .init(\.quickInputImportLabel),
        "keyboard.quickInputHistoryScope": .init(\.quickInputHistoryScopeLabel),
        "keyboard.quickInputHistoryShareByDirectory": .init(\.quickInputHistoryShareByDirectoryLabel),
        "keyboard.quickInputHistoryInsertionMode": .init(\.quickInputHistoryInsertionLabel),
        "keyboard.quickInputHistoryRetentionDays": .init(\.quickInputHistoryRetentionLabel),
        "keyboard.quickInputHistoryKeepAfterQuit": .init(\.quickInputHistoryKeepLabel),
        "editor.fileOpenDestination": .init(\.editorFileOpenDestinationLabel),
        "editor.directoryOpenDestination": .init(\.editorDirectoryOpenDestinationLabel),
        "editor.keymapPreset": .init(\.editorKeymapPresetLabel),
        "editor.backgroundMode": .init(\.editorBackgroundModeLabel),
        "editor.syntaxTheme": .init(\.editorSyntaxThemeLabel),
        "editor.themeName": .init(\.editorSyntaxThemeLabel),
        "editor.autoClosePairs": .init(\.editorAutoClosePairsLabel),
        "editor.opacity": .init(\.backgroundOpacityLabel),
        "editor.blur": .init(\.backgroundBlurLabel),
        "editor.fontFamily": .init(\.editorFontFamilyLabel),
        "editor.fontSize": .init(\.editorFontSizeLabel),
        "editor.tabWidth": .init(\.editorTabWidthLabel),
        "editor.wordWrap": .init(\.editorWordWrapLabel),
        "agents.antigravityManualQuota": .init(\.quotaRefreshLabel),
        "agents.statusHooks": .init(\.agentStatusHooksLabel),
        "agents.historyLimit": .init(\.agentHistoryLimitLabel),
        "agents.historyBackgroundIndexing": .init(\.agentHistoryBackgroundIndexingLabel),
        "agents.sessionTitle.mode": .init(\.agentSessionTitleLabel),
        "agents.sessionTitle.alwaysUseAI": .init(\.agentSessionTitleAlwaysUseAILabel),
        "git.autoFetchInterval": .init(\.gitAutoFetchLabel),
        "sessions.newTabInheritance": .init(\.newTabInheritanceLabel),
        "sessions.newSplitInheritance": .init(\.newSplitInheritanceLabel),
        "sessions.localRuntimeEnabled": .init(\.localRuntimeLabel),
        "sessions.quickTerminalRuntimeEnabled": .init(\.quickTerminalRuntimeLabel),
        "sessions.runtimeDetachedHours": .init(\.detachedHoursLabel, "断线 保留时间"),
        "sessions.runtimeCloseOnAgentDone": .init(\.runtimeCloseOnDone),
        "sessions.runtimeDoneGraceSeconds": .init(\.runtimeDoneGrace),
        "sessions.runtimeExpiration": .init(\.expirationLabel),
        "sessions.closeUndoRetentionMinutes": .init(\.closeUndoLabel),
        "sessions.keepLocalOnQuit": .init(\.runtimeKeepLocalOnQuit, "本地保活 退出 保留 关掉 quit exit"),
        "sessions.keepSSHOnQuit": .init(\.runtimeKeepSSHOnQuit, "ssh 保活 远程 退出 保留 关掉 quit exit"),
        "general.language": .init(\.languageLabel),
        "general.quitWithoutConfirmation": .init(\.quitWithoutConfirmationLabel),
    ]

    private let groups: [[Candidate]]
    private let byKey: [String: SettingsSearchEntry]

    init(strings: SettingsStrings) {
        let english = SettingsStrings(language: .english)
        let chinese = SettingsStrings(language: .simplifiedChinese)
        let core = Dictionary(uniqueKeysWithValues: CoreSetting.all.map { ($0.id, $0) })
        let descriptions = Dictionary(uniqueKeysWithValues: OhMyGhosttySettings.descriptors.map { ($0.id, $0.description) })
        var keys: [String: SettingsSearchEntry] = [:]
        groups = SettingsSearchCatalog.entries(strings: strings).map { group in
            let category = english.tabTitle(group.tab) + " " + chinese.tabTitle(group.tab)
            let context = Self.fold(category + " " + group.title)
            var candidates = [Candidate(entry: group, labels: [Self.fold(group.title)], names: Self.fold(group.title),
                                        terms: Self.fold(group.title + " " + group.keywords + " " + group.settingIDs.joined(separator: " ")),
                                        context: context)]
            for id in group.settingIDs {
                keys[Self.fold(id)] = group
                let title: String
                let labels: [String]
                let aliases: String
                if let row = Self.rows[id] {
                    title = strings[keyPath: row.label]
                    labels = [english[keyPath: row.label], chinese[keyPath: row.label]]
                    aliases = row.aliases
                } else if let field = core[id] {
                    title = field.title(strings)
                    labels = [field.english, field.chinese]
                    aliases = field.helpEnglish + " " + field.helpChinese
                } else {
                    continue
                }
                let terms = (labels + [id, aliases, descriptions[id] ?? ""]).joined(separator: " ")
                let cleanup = id.hasPrefix("sessions.runtime") || id.hasPrefix("sessions.closeUndo")
                let entry = SettingsSearchEntry(id: id, tab: group.tab, title: title, anchor: title, keywords: terms,
                                                settingIDs: [id], section: cleanup ? strings.sessionLifetime : group.title)
                keys[Self.fold(id)] = entry
                let names = Self.fold((labels + [aliases]).joined(separator: " "))
                candidates.append(Candidate(entry: entry, labels: labels.map(Self.fold), names: names,
                                            terms: Self.fold(terms), context: context))
            }
            return candidates
        }
        byKey = keys
    }

    func results(for query: String) -> [SettingsSearchEntry] {
        let normalized = Self.fold(query).trimmingCharacters(in: .whitespacesAndNewlines)
        if let exact = byKey[normalized] { return [exact] }
        let words = normalized.split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return [] }
        var hits: [(score: Int, entry: SettingsSearchEntry)] = []
        for candidates in groups {
            var matches: [(score: Int, entry: SettingsSearchEntry)] = []
            for candidate in candidates {
                guard words.allSatisfy({ candidate.terms.contains($0) || candidate.context.contains($0) }),
                      words.contains(where: { candidate.terms.contains($0) }) else { continue }
                let score: Int
                if candidate.labels.contains(normalized) {
                    score = 5
                } else if candidate.labels.contains(where: { $0.contains(normalized) }) {
                    score = 4
                } else if words.allSatisfy({ candidate.names.contains($0) }) {
                    score = 3
                } else if words.allSatisfy({ candidate.terms.contains($0) }) {
                    score = 2
                } else {
                    score = 1
                }
                matches.append((score, candidate.entry))
            }
            if matches.count > 1, matches.first?.entry.id == candidates.first?.entry.id, matches[0].score < 3 {
                matches.removeFirst()
            }
            hits.append(contentsOf: matches)
        }
        var seen = Set<String>()
        return hits.sorted { $0.score > $1.score }.compactMap { hit in
            seen.insert(hit.entry.tab.rawValue + ":" + hit.entry.anchor).inserted ? hit.entry : nil
        }
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
    }
}
