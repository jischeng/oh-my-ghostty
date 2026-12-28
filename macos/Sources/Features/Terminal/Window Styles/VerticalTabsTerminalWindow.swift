import AppKit
import Combine
import SwiftUI

/// A terminal window that keeps AppKit tab grouping but renders tabs in the content sidebar.
final class VerticalTabsTerminalWindow: TransparentTitlebarTerminalWindow {
    override var supportsUpdateAccessory: Bool { false }
    override var usesNativeTitleDecorations: Bool { terminalController?.tabLayout == .horizontal }

    private let sidebarToggleAccessory = NSTitlebarAccessoryViewController()
    private var sidebarToggleWidthConstraint: NSLayoutConstraint?
    private var keyViewLoopPending = false

    override func recalculateKeyViewLoop() {
        guard terminalController?.presentingVerticalTab == true else {
            keyViewLoopPending = false
            super.recalculateKeyViewLoop()
            return
        }
        guard !keyViewLoopPending else { return }
        keyViewLoopPending = true
        DispatchQueue.main.async { [weak self] in
            self?.finishKeyViewLoopUpdate()
        }
    }

    private func finishKeyViewLoopUpdate() {
        guard keyViewLoopPending else { return }
        keyViewLoopPending = false
        guard isVisible, isSelectedInTabGroup else { return }
        super.recalculateKeyViewLoop()
    }

    override func awakeFromNib() {
        super.awakeFromNib()
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
    }

    override var title: String {
        didSet { if titleVisibility != .hidden { titleVisibility = .hidden } }
    }

    override func becomeMain() {
        super.becomeMain()
        if titleVisibility != .hidden { titleVisibility = .hidden }
    }

    override func syncAppearance(_ surfaceConfig: Ghostty.SurfaceView.DerivedConfig) {
        super.syncAppearance(surfaceConfig)
        if titleVisibility != .hidden { titleVisibility = .hidden }
    }

    func installSidebarToggle(controller: TerminalController) {
        guard styleMask.contains(.titled) else { return }
        guard controller.supportsSidebar else { removeSidebarToggle(); return }
        let isInstalled = titlebarAccessoryViewControllers.contains(sidebarToggleAccessory)
        sidebarToggleAccessory.layoutAttribute = .left
        sidebarToggleAccessory.view = AlignedTerminalTitlebarControlsView(
            minimumWidth: TerminalTitlebarMetrics.leftAccessoryWidth,
            rootView: VerticalTabsTitlebarControls(
                layoutState: controller.tabLayoutState,
                tabID: ObjectIdentifier(controller),
                toggleSidebar: { [weak controller] in controller?.toggleSidebar(nil) },
                newTab: { [weak controller] in controller?.newVerticalTab() }
            )
        )
        sidebarToggleAccessory.view.translatesAutoresizingMaskIntoConstraints = false
        sidebarToggleWidthConstraint?.isActive = false
        let widthConstraint = sidebarToggleAccessory.view.widthAnchor.constraint(
            equalToConstant: TerminalTitlebarMetrics.leftAccessoryWidth
        )
        sidebarToggleWidthConstraint = widthConstraint
        widthConstraint.isActive = true
        if !isInstalled {
            addTitlebarAccessoryViewController(sidebarToggleAccessory)
        }
    }

    func removeSidebarToggle() {
        guard styleMask.contains(.titled) else { return }
        if let index = titlebarAccessoryViewControllers.firstIndex(of: sidebarToggleAccessory) {
            removeTitlebarAccessoryViewController(at: index)
        }
    }

    var sidebarToggleIsInstalled: Bool {
        titlebarAccessoryViewControllers.contains(sidebarToggleAccessory)
    }

    var titlebarControlsCenterY: CGFloat? {
        (sidebarToggleAccessory.view as? TerminalTitlebarControlsCentering)?.contentCenterYInWindow
    }

    var titlebarControlsHeight: CGFloat? {
        guard sidebarToggleAccessory.view.window != nil else { return nil }
        return sidebarToggleAccessory.view.bounds.height
    }

    var titlebarControlsWidth: CGFloat? {
        guard sidebarToggleAccessory.view.window != nil else { return nil }
        return sidebarToggleAccessory.view.bounds.width
    }

    var trafficLightsCenterY: CGFloat? {
        let buttons = [
            standardWindowButton(.closeButton),
            standardWindowButton(.miniaturizeButton),
            standardWindowButton(.zoomButton),
        ].compactMap { $0 }
        guard !buttons.isEmpty else { return nil }
        let centers = buttons.compactMap { button -> CGFloat? in
            guard let superview = button.superview else { return nil }
            return superview.convert(
                NSPoint(x: button.frame.midX, y: button.frame.midY),
                to: nil
            ).y
        }
        guard !centers.isEmpty else { return nil }
        return centers.reduce(0, +) / CGFloat(centers.count)
    }

    var nativeTabBarIsSuppressed: Bool {
        !nativeTabStripIsVisible
    }
}

private struct VerticalTabsTitlebarControls: View {
    let layoutState: VerticalTabWindowLayoutState
    let tabID: ObjectIdentifier
    @State private var sidebarVisible: Bool?
    // Tooltips follow the live language and shortcut settings.
    @ObservedObject private var settings = OhMyGhosttySettings.shared
    let toggleSidebar: () -> Void
    let newTab: () -> Void

    var body: some View {
        HStack(spacing: TerminalTitlebarControlStyle.itemSpacing) {
            TerminalTitlebarIconButton(
                systemName: "sidebar.left",
                help: ChromeStrings.current.toggleSidebar(visible: sidebarVisible ?? layoutState.isSidebarVisible),
                action: toggleSidebar
            )
            TerminalTitlebarIconButton(
                systemName: "plus",
                help: ChromeStrings.current.newTab,
                action: newTab
            )
            Spacer(minLength: 0)
        }
        .onReceive(layoutState.$isSidebarVisible.combineLatest(
            layoutState.tabPresentation.$tabSnapshot
                .map { $0.selectedID == nil || $0.selectedID == tabID }
                .removeDuplicates()
        ).compactMap { visible, selected in selected ? visible : nil }.removeDuplicates()) {
            sidebarVisible = $0
        }
    }
}
