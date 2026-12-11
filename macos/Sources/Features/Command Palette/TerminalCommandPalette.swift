import SwiftUI
import GhosttyKit

func sortedTerminalPaletteOptions(_ options: [CommandOption]) -> [CommandOption] {
    options.sorted { lhs, rhs in
        let lhsTitle = lhs.title.replacingOccurrences(of: ":", with: "\t")
        let rhsTitle = rhs.title.replacingOccurrences(of: ":", with: "\t")
        let comparison = lhsTitle.localizedCaseInsensitiveCompare(rhsTitle)
        if comparison != .orderedSame {
            return comparison == .orderedAscending
        }
        if let lhsKey = lhs.sortKey, let rhsKey = rhs.sortKey {
            return lhsKey < rhsKey
        }
        return false
    }
}

struct TerminalCommandPaletteView: View {
    /// The surface that this command palette represents.
    let surfaceView: Ghostty.SurfaceView

    /// Set this to true to show the view, this will be set to false if any actions
    /// result in the view disappearing.
    @Binding var isPresented: Bool

    /// The configuration so we can lookup keyboard shortcuts.
    @ObservedObject var ghosttyConfig: Ghostty.Config

    /// Registered Lua extension commands and "Reload Lua Config" with stable IDs.
    @ObservedObject private var extensionCommandStore = ExtensionCommandStore.shared

    /// Active `ui.pick` / `ui.input` prompt coordinator for this window.
    @ObservedObject private var uiPromptCoordinator = OMGControlUIPromptCoordinator.shared

    /// The update view model for showing update commands.
    var updateViewModel: UpdateViewModel?

    /// Whether the containing terminal supports the native sidebar.
    var sidebarIsSupported: Bool

    /// Toggles the native sidebar.
    var onToggleSidebar: () -> Void

    /// Whether a trailing Inspector pane is available.
    var inspectorIsSupported: Bool

    /// Toggles the trailing Inspector.
    var onToggleInspector: () -> Void

    /// The callback when an action is submitted.
    var onAction: ((String) -> Void)

    var body: some View {
        ZStack {
            if let prompt = activeWindowPrompt {
                GeometryReader { geometry in
                    VStack {
                        Spacer().frame(height: geometry.size.height * 0.05)

                        NativePromptPalette(prompt: prompt) { outcome in
                            uiPromptCoordinator.completePrompt(id: prompt.id, outcome: outcome)
                        }
                        .frame(maxWidth: 500)
                        .frame(height: prompt.kind == .input ? 56 : 248)
                        .background(ghosttyConfig.backgroundColor)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10)
                            .stroke(Color(nsColor: .tertiaryLabelColor).opacity(0.75)))
                        .shadow(radius: 32, x: 0, y: 12)
                        .padding()
                        .environment(
                            \.colorScheme,
                            NSColor(ghosttyConfig.backgroundColor).isLightColor ? .light : .dark
                        )
                        .zIndex(2)

                        Spacer()
                    }
                    .frame(width: geometry.size.width, height: geometry.size.height, alignment: .top)
                }
            } else if isPresented {
                GeometryReader { geometry in
                    VStack {
                        Spacer().frame(height: geometry.size.height * 0.05)

                        CommandPaletteView(
                            isPresented: $isPresented,
                            backgroundColor: ghosttyConfig.backgroundColor,
                            options: commandOptions
                        )
                        .zIndex(1) // Ensure it's on top

                        Spacer()
                    }
                    .frame(width: geometry.size.width, height: geometry.size.height, alignment: .top)
                }
            }
        }
    }

    private var activeWindowPrompt: OMGControlActiveUIPrompt? {
        guard let controller = surfaceView.window?.windowController as? TerminalController else {
            return nil
        }
        return uiPromptCoordinator.activePrompt(forWindow: controller.windowSessionID.uuidString)
    }

    /// All commands available in the command palette, combining update, host, extension, and terminal options.
    private var commandOptions: [CommandOption] {
        var options: [CommandOption] = []
        // Updates always appear first
        options.append(contentsOf: updateOptions)
        options.append(contentsOf: hostOptions)

        // Sort the rest. We replace ":" with a character that sorts before space
        // so that "Foo:" sorts before "Foo Bar:". Use sortKey as a tie-breaker
        // for stable ordering when titles are equal.
        options.append(contentsOf: sortedTerminalPaletteOptions(extensionOptions + jumpOptions + terminalOptions))
        return options
    }

    /// Commands published by `ExtensionCommandStore` with stable action-name IDs.
    private var extensionOptions: [CommandOption] {
        let controller = surfaceView.window?.windowController as? TerminalController
        let ctx = OMGControlActionContext(
            workspaceID: controller?.workspaceID.uuidString,
            windowID: controller?.windowSessionID.uuidString,
            tabID: controller?.tabSessionID.uuidString,
            paneID: surfaceView.id.uuidString,
            blockID: surfaceView.id.uuidString,
            layerID: nil,
            origin: "palette"
        )
        return extensionCommandStore.paletteOptions { actionName in
            Task { @MainActor in
                _ = try? await OMGControlService.shared.invokeAction(named: actionName, ctx: ctx)
            }
        }
    }

    /// Commands implemented by the native terminal host.
    private var hostOptions: [CommandOption] {
        var options: [CommandOption] = []
        if sidebarIsSupported {
            options.append(CommandOption(
                title: "Toggle Sidebar",
                symbols: ["⌘", "B"],
                leadingIcon: "sidebar.left",
                action: onToggleSidebar
            ))
        }
        if inspectorIsSupported {
            options.append(CommandOption(
                title: "Toggle Inspector",
                symbols: ["⇧", "⌘", "B"],
                leadingIcon: "sidebar.right",
                action: onToggleInspector
            ))
        }
        options.append(CommandOption(
            title: TerminalCommandOutputActions.copyLastOutputTitle,
            leadingIcon: "doc.on.doc"
        ) {
            _ = TerminalCommandOutputActions.copyLastCommandOutput(from: surfaceView)
        })
        options.append(CommandOption(
            title: TerminalCommandOutputActions.openLastOutputTitle,
            leadingIcon: "doc.text"
        ) {
            _ = TerminalCommandOutputActions.openLastCommandOutputInEditor(from: surfaceView)
        })
        options.append(Self.makeDoctorOption())
        return options
    }

    @MainActor
    static func makeDoctorOption(
        language: OhMyGhosttyLanguage? = nil,
        openDoctor: (() -> Void)? = nil
    ) -> CommandOption {
        let effectiveLanguage = language ?? OhMyGhosttySettings.shared.language
        return CommandOption(
            title: effectiveLanguage == .simplifiedChinese ? "OMG Doctor（健康中心）" : "OMG Doctor",
            description: effectiveLanguage == .simplifiedChinese
                ? "检查辅助功能权限、会话运行时与编辑器内存占用"
                : "Inspect Accessibility permissions, session runtime, backups, and live memory",
            leadingIcon: "stethoscope",
            action: openDoctor ?? {
                Task { @MainActor in
                    SettingsNavigation.open(.advanced)
                }
            }
        )
    }

    /// Commands for installing or canceling available updates.
    private var updateOptions: [CommandOption] {
        var options: [CommandOption] = []

        guard let updateViewModel else {
            return options
        }

        if updateViewModel.state.isInstallable {
            // We override the update available one only because we want to properly
            // convey it'll go all the way through.
            let title: String
            if case .updateAvailable = updateViewModel.state {
                title = "Update OMG and Restart"
            } else {
                title = updateViewModel.text
            }

            options.append(CommandOption(
                title: title,
                description: updateViewModel.description,
                leadingIcon: updateViewModel.iconName ?? "shippingbox.fill",
                badge: updateViewModel.badge,
                emphasis: true
            ) {
                (NSApp.delegate as? AppDelegate)?.updateController.viewModel.state.confirm()
            })
        }

        if updateViewModel.state.isCancellable {
            options.append(CommandOption(
                title: "Cancel or Skip Update",
                description: "Dismiss the current update process"
            ) {
                updateViewModel.state.cancel()
            })
        }

        return options
    }

    /// Custom commands from the command-palette-entry configuration.
    private var terminalOptions: [CommandOption] {
        guard let appDelegate = NSApp.delegate as? AppDelegate else { return [] }
        return appDelegate.ghostty.config.commandPaletteEntries
            .filter(\.isSupported)
            .map { c in
                let symbols = appDelegate.ghostty.config.keyboardShortcut(for: c.action)?.keyList
                return CommandOption(
                    title: c.title,
                    description: c.description,
                    symbols: symbols
                ) {
                    onAction(c.action)
                }
            }
    }

    /// Commands for jumping to other terminal surfaces.
    private var jumpOptions: [CommandOption] {
        TerminalFocusRouter.allTerminalControllers().flatMap { controller -> [CommandOption] in
            guard let window = controller.window else { return [] }

            let color = (window as? TerminalWindow)?.tabColor
            let displayColor = color != TerminalTabColor.none ? color : nil

            return controller.surfaceTree.map { surface in
                let terminalTitle = surface.title.isEmpty ? window.title : surface.title
                let displayTitle: String
                if let override = controller.titleOverride, !override.isEmpty {
                    displayTitle = override
                } else if let surfaceOverride = surface.titleOverride, !surfaceOverride.isEmpty {
                    displayTitle = surfaceOverride
                } else if !terminalTitle.isEmpty {
                    displayTitle = terminalTitle
                } else {
                    displayTitle = "Untitled"
                }
                let pwd = surface.pwd?.abbreviatedPath
                let subtitle: String? = if let pwd, !displayTitle.contains(pwd) {
                    pwd
                } else {
                    nil
                }

                return CommandOption(
                    title: "Focus: \(displayTitle)",
                    subtitle: subtitle,
                    leadingIcon: "rectangle.on.rectangle",
                    leadingColor: displayColor?.displayColor.map { Color($0) },
                    sortKey: ObjectIdentifier(surface)
                ) {
                    _ = TerminalFocusRouter.focus(surface: surface, highlight: true)
                }
            }
        }
    }

}
