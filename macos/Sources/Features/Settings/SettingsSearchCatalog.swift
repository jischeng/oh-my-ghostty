import Foundation

struct SettingsSearchEntry: Identifiable {
    let id: String
    let tab: OhMyGhosttySettingsTab
    let title: String
    let anchor: String
    var keywords: String
    var settingIDs: [String] = []
    var prefixes: [String] = []
    var section: String?

    func matches(_ query: String) -> Bool {
        let text = (title + " " + keywords + " " + settingIDs.joined(separator: " "))
            .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
        let tokens = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
            .split(whereSeparator: \.isWhitespace)
        return !tokens.isEmpty && tokens.allSatisfy { text.contains($0) }
    }
}

@MainActor
enum SettingsSearchCatalog {
    static func entries(strings: SettingsStrings) -> [SettingsSearchEntry] {
        let en = SettingsStrings(language: .english)
        let zh = SettingsStrings(language: .simplifiedChinese)
        func item(
            _ tab: OhMyGhosttySettingsTab,
            _ title: KeyPath<SettingsStrings, String>,
            _ prefixes: [String],
            _ keywords: String = "",
            anchor: String? = nil
        ) -> SettingsSearchEntry {
            let label = strings[keyPath: title]
            return .init(
                id: tab.rawValue + ":" + en[keyPath: title],
                tab: tab,
                title: label,
                anchor: anchor ?? label,
                keywords: en[keyPath: title] + " " + zh[keyPath: title] + " "
                    + en.tabTitle(tab) + " " + zh.tabTitle(tab) + " " + keywords,
                prefixes: prefixes
            )
        }
        var result: [SettingsSearchEntry] = [
            item(.general, \.languageSection, ["general.language"], "English 中文 language",
                 anchor: strings.languageLabel),
            item(.general, \.quitSection, ["general.quitWithoutConfirmation"], "exit quit confirmation 退出 确认",
                 anchor: strings.quitWithoutConfirmationLabel),
            item(.notifications, \.systemNotificationPermissionLabel, [], "system permission macOS 系统权限"),
            item(.notifications, \.notificationTasks, ["notifications.task", "notifications.attention", "notifications.agent"],
                 "notification complete attention agent status logo app icon 通知 任务 完成 等待 状态 图标"),
            item(.notifications, \.notificationDelivery, ["notifications.sound", "notifications.dock"],
                 "bell sound tone dock bounce 响铃 声音 提示音 音色 弹跳 程序坞"),
            item(.general, \.startupModeLabel, ["sessions.startup"],
                 "startup launch restore session recovery tabs scrollback 启动 会话恢复 恢复会话 恢复标签页 重启 滚屏 布局"),
            item(.terminal, \.newSessionInheritanceSection, ["sessions.newTab", "sessions.newSplit"],
                 "inherit directory ssh agent resume 继承 目录 会话 新建标签 新建分屏"),
            .init(
                id: "terminal:runtime",
                tab: .terminal,
                title: strings.runtimeTitle,
                anchor: strings.runtimeTitle,
                keywords: "SSH background lifetime deadline TTL Agent completion resume quit exit keep quick terminal undo close retention 后台 会话 存活 截止 完成 恢复 退出 继续 快捷终端 撤销 关闭 延迟销毁",
                prefixes: ["sessions.runtime", "sessions.localRuntime", "sessions.quickTerminalRuntime", "sessions.closeUndo"]
            ),
            item(.terminal, \.quitRetention, ["sessions.keep"],
                 "quit keep background alive SSH local exit 退出 保留 后台 保活 本地"),
            item(.terminal, \.sessionLifetime, [], "session cleanup timeout retention 会话清理 保留时间 超时"),
            item(.terminal, \.runtimeActions, [], "reconnect retry manage running sessions 重连 重试 会话管理 后台"),
            item(.quickInput, \.composerSection, ["keyboard.quickInputHeight", "keyboard.quickInputOpacity"],
                 "opacity transparency glass composer 快捷输入 透明度 不透明度 毛玻璃 输入框"),
            item(.quickInput, \.quickInputBehavior, ["keyboard.quickInputControlJ", "keyboard.quickInputImport", "agents.openQuickInput"],
                 "newline control-j draft import start complete 换行 草稿 导入 开始 完成"),
            item(.quickInput, \.quickInputHistoryTitle,
                 ["keyboard.quickInputHistory"],
                 "history retention scope directory append replace keep quit clear 发送历史 历史 保留 范围 目录 回填 退出 清空"),
            item(.editor, \.editorOpeningSection, ["editor.fileOpen", "editor.directoryOpen"], "files folders 打开 文件 目录"),
            item(.editor, \.editorBehaviorSection, ["editor.keymap", "editor.autoClose", "editor.wordWrap"], "vim wrap pairs 自动换行 括号"),
            item(.editor, \.editorThemeSection, ["editor.background", "editor.syntax", "editor.theme", "editor.opacity", "editor.blur"], "主题 透明 背景"),
            item(.editor, \.editorTypographySection, ["editor.font", "editor.tabWidth"], "字体 缩进 字号"),
            item(.agents, \.aiProvidersSection, ["ai.providers"],
                 "AI provider model service api connection key openai anthropic base url endpoint model list context window max output tokens codex claude opencode pi local cli 模型服务 提供商 连接 密钥 端点 模型 上下文 输出 本机 CLI"),
            item(.agents, \.terminalCodingAgentsSection, ["agents.statusHooks", "agents.antigravityManualQuota"],
                 "hook install cli update agent integration ssh live status quota usage antigravity agy manual refresh 集成 接入 安装 更新 状态扩展 实时状态 额度 手动刷新"),
            item(.agents, \.agentHistorySection, ["agents.history"],
                 "history sessions limit index Agent 历史 会话 上限 索引"),
            item(.tabs, \.layoutSection,
                 ["tabs.layout", "tabs.sidebarView", "tabs.sidebarWidth", "tabs.sidebarVisible", "tabs.remember"],
                 "vertical horizontal sidebar width default view 垂直 水平 侧栏 侧边栏 宽度 默认视图"),
            item(.tabs, \.organizationSection, ["tabs.group", "tabs.order", "tabs.path"],
                 "group directory order path tabs list 分组 路径 排序 普通标签"),
            item(.tabs, \.inboxViewSection, ["tabs.inbox"],
                 "inbox continue window minutes today yesterday recent created grouping ordering 收件箱 继续 保留 时长 最近 创建 收件箱分组 收件箱排序"),
            item(.tabs, \.aiTitleModelGroup, ["agents.sessionTitle", "ai.routes.title"],
                 "title rename conversation tab model always shorten ai 自动命名 会话标题 标签标题 标题 重命名 对话 模型 精简"),
            item(.tabs, \.tabsDisplaySection, ["appearance.tab", "tabs.show"],
                 "density icon shortcut 行高 图标 密度 快捷键"),
            item(.appearance, \.terminalThemeSection, ["appearance.window", "appearance.light", "appearance.dark"],
                 "theme light dark system 主题 深色 浅色 系统"),
            item(.appearance, \.focusedSplitBorderSection,
                 ["terminal.focusedSplitBorder"],
                 "outline border focus pane width position 分屏 聚焦 焦点 描边 宽度 厚度 位置"),
            item(.appearance, \.fontSection, ["appearance.font", "core.window-inherit-font-size"], "字体 字号 font size"),
            item(.appearance, \.transparencySection, ["appearance.background", "appearance.unfocusedSplitOpacity"],
                 "opacity blur dimming background-opacity unfocused-split-opacity 透明 模糊 毛玻璃 淡化"),
            item(.appearance, \.cursorSection, ["appearance.cursor"], "cursor 光标"),
            item(.appearance, \.resizeRenderingSection, ["terminal.resize"],
                 "resize rendering reflow drag release 尺寸调整 调整窗口 渲染 重排 重绘"),
            item(.keyboard, \.quickInputShortcutLabel, ["keyboard.quickInput"], "shortcut 快捷键 快捷输入"),
            item(.keyboard, \.workspaceShortcutLabel, [], "workspace switcher 工作区 切换"),
            item(.keyboard, \.toggleSidebarLabel, ["keyboard.toggleSidebar"], "sidebar shortcut 侧栏 快捷键"),
            item(.keyboard, \.toggleInboxShortcutLabel, ["keyboard.toggleInbox"], "inbox shortcut 收件箱"),
            item(.keyboard, \.toggleInspectorLabel, ["keyboard.toggleInspector"], "inspector panel 检查器 面板"),
            item(.keyboard, \.workspaceNumbers, [], "workspace numbers 工作区 数字"),
            item(.keyboard, \.numberShortcutsSection, ["keyboard.inspector", "keyboard.tabNumber"],
                 "inspector tab workspace panel number modifier 快捷键 检查器 面板 标签 工作区 数字 修饰键"),
            item(.keyboard, \.disableGhosttyCmdEnterLabel, ["keyboard.disableGhosttyCmdEnter"],
                 "cmd enter command return fullscreen unbind ban disable ghostty 禁用 屏蔽 回车 全屏 快捷键"),
            item(.keyboard, \.keybindingsSection, [], "keybind terminal shortcut 键位 终端 快捷键"),
            item(.git, \.gitSection, ["git.autoFetch"], "fetch Git 自动拉取"),
            item(.git, \.aiTaskModelsSection, ["ai.routes.commit", "git.commitAI"],
                 "AI model commit tag pull request PR message fallback route priority custom prompt style 提交 标签 信息 备用 模型 顺序 提示词 风格"),
            item(.mobile, \.mobileAccessTitle, [],
                 "mobile iPhone iPad device pair invitation gateway LAN wifi usb sidestore altstore refresh provisioning certificate wireless 手机 移动 设备 配对 邀请 网关 局域网 连接 状态 访问 权限 签名 证书 续签 安装 刷新",
                 anchor: strings.t("LAN Gateway", "局域网网关")),
            item(.ssh, \.sshSettingsTitle, [], "ssh machine host remote register 机器 主机 远程 注册",
                 anchor: strings.t("Your machines", "已添加的机器")),
            item(.advanced, \.officialPluginsSection, [], "plugin install ssh 插件 安装 官方"),
            item(.advanced, \.doctorSection, [],
                 "doctor health diagnostics accessibility tcc signing certificate trust keychain gatekeeper memory webview lsp reclaim runtime omgd ssh backup 健康 自检 诊断 辅助功能 签名 证书 信任 钥匙串 权限 内存 回收"),
            item(.advanced, \.settingsLocationsSection, [""], "config settings.json reload 配置文件 重载 来源"),
        ]
        for group in CoreSetting.Group.allCases {
            let fields = CoreSetting.all.filter { $0.group == group && $0.key != "window-inherit-font-size" }
            result.append(.init(
                id: "core:" + group.rawValue,
                tab: group.tab,
                title: group.title(strings),
                anchor: group.title(strings),
                keywords: fields.map {
                    $0.english + " " + $0.chinese + " " + $0.helpEnglish + " " + $0.helpChinese + " " + $0.key
                }.joined(separator: " "),
                prefixes: fields.map(\.id)
            ))
        }
        // Every persisted descriptor routes to one group, by its most specific prefix.
        let destinations = result.indices.flatMap { index in
            result[index].prefixes.map { (prefix: $0, index: index) }
        }.sorted { $0.prefix.count > $1.prefix.count }
        for descriptor in OhMyGhosttySettings.descriptors {
            guard let index = destinations.first(where: { descriptor.id.hasPrefix($0.prefix) })?.index else { continue }
            result[index].settingIDs.append(descriptor.id)
            result[index].keywords += " " + descriptor.description
        }
        return result
    }
}
