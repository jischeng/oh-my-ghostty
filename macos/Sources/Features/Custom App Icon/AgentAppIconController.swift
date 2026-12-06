import AppKit
import Combine
import Foundation

/// Coordinates OMG's dynamic agent-status application icon while running.
///
/// Updates `NSApp.applicationIconImage` (and `NSApp.dockTile.contentView` on
/// macOS < 26 so `DockTilePlugin`'s static `contentView` cannot mask the live
/// status icon) without modifying `NSApp.dockTile.badgeLabel` or calling
/// `NSWorkspace.shared.setIcon`.
@MainActor
final class AgentAppIconController {
    private(set) var currentState: AgentAppIconState = .normal
    private var hasAppliedOverride = false
    private var imageCache: [AgentAppIconState: NSImage] = [:]
    private var cancellables = Set<AnyCancellable>()
    private var windowCloseObserver: NSObjectProtocol?
    private var isObserving = false

    private let macosIconProvider: @MainActor () -> Ghostty.MacOSIcon
    private let tabActivitiesProvider: @MainActor () -> TabActivityStore?
    private let controllersProvider: @MainActor () -> [TerminalController]
    private let enabledProvider: @MainActor () -> Bool
    private let isRunningTests: @MainActor () -> Bool
    private let imageLoader: @MainActor (String) -> NSImage?
    private let applyIcon: @MainActor (AgentAppIconState, NSImage?) -> Void

    init(
        macosIconProvider: @escaping @MainActor () -> Ghostty.MacOSIcon,
        tabActivitiesProvider: @escaping @MainActor () -> TabActivityStore?,
        controllersProvider: (@MainActor () -> [TerminalController])? = nil,
        enabledProvider: (@MainActor () -> Bool)? = nil,
        isRunningTests: (@MainActor () -> Bool)? = nil,
        imageLoader: (@MainActor (String) -> NSImage?)? = nil,
        applyIcon: (@MainActor (AgentAppIconState, NSImage?) -> Void)? = nil
    ) {
        self.macosIconProvider = macosIconProvider
        self.tabActivitiesProvider = tabActivitiesProvider
        self.controllersProvider = controllersProvider ?? {
            TerminalFocusRouter.allTerminalControllers()
        }
        self.enabledProvider = enabledProvider ?? {
            OhMyGhosttySettings.shared.notificationAgentStatusIcon
        }
        self.isRunningTests = isRunningTests ?? {
            OMGApplicationEnvironment.isRunningTests
        }
        self.imageLoader = imageLoader ?? { name in
            NSImage(named: NSImage.Name(name))
        }
        self.applyIcon = applyIcon ?? { _, image in
            AgentAppIconController.defaultApplyIcon(image: image)
        }
    }

    deinit {
        if let windowCloseObserver {
            NotificationCenter.default.removeObserver(windowCloseObserver)
        }
    }

    func startObserving() {
        guard !isObserving else { return }
        isObserving = true

        OhMyGhosttySettings.shared.$notificationAgentStatusIcon
            .removeDuplicates()
            .dropFirst()
            .sink { [weak self] _ in
                self?.sync()
            }
            .store(in: &cancellables)

        windowCloseObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard (notification.object as? NSWindow)?.windowController is TerminalController else {
                return
            }
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .omgDockAttentionDidChange, object: nil)
                self?.sync()
            }
        }
    }

    func cachedImage(for state: AgentAppIconState) -> NSImage? {
        if let cached = imageCache[state] {
            return cached
        }
        guard let loaded = imageLoader(state.assetName) else {
            return nil
        }
        imageCache[state] = loaded
        return loaded
    }

    func sync() {
        let enabled = enabledProvider()
        let macosIcon = macosIconProvider()
        let runningTests = isRunningTests()

        guard AgentAppIconPolicy.isDynamicIconAllowed(
            enabled: enabled,
            macosIcon: macosIcon,
            isRunningTests: runningTests
        ) else {
            if hasAppliedOverride {
                resetToDefault()
            } else {
                currentState = .normal
            }
            return
        }

        let states = TerminalFocusRouter.unacknowledgedStatusIconStates(
            controllers: controllersProvider(),
            tabActivities: tabActivitiesProvider()
        )
        let targetState = AgentAppIconPolicy.resolvedState(
            from: states,
            enabled: enabled,
            macosIcon: macosIcon,
            isRunningTests: runningTests
        )

        guard targetState != currentState || (targetState != .normal && !hasAppliedOverride) else {
            return
        }

        currentState = targetState
        if targetState == .normal {
            hasAppliedOverride = false
            applyIcon(.normal, nil)
        } else if let image = cachedImage(for: targetState) {
            hasAppliedOverride = true
            applyIcon(targetState, image)
        } else {
            hasAppliedOverride = false
            applyIcon(.normal, nil)
        }
    }

    func resetToDefault() {
        currentState = .normal
        guard hasAppliedOverride else { return }
        hasAppliedOverride = false
        applyIcon(.normal, nil)
    }

    private static func defaultApplyIcon(image: NSImage?) {
        guard let app = NSApp else { return }
        app.applicationIconImage = image
        if #unavailable(macOS 26.0) {
            if let image {
                let iconView = NSImageView(frame: CGRect(origin: .zero, size: app.dockTile.size))
                iconView.wantsLayer = true
                iconView.imageScaling = .scaleProportionallyUpOrDown
                iconView.image = image
                app.dockTile.contentView = iconView
            } else {
                app.dockTile.contentView = nil
            }
        }
        app.dockTile.display()
    }
}
