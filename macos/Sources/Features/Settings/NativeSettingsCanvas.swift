import AppKit

final class NativeSettingsCanvas: NSView {
    var background: NSColor? { didSet { needsDisplay = true } }
    var onWindowDidChange: (() -> Void)?
    override var wantsUpdateLayer: Bool { false }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        onWindowDidChange?()
    }
    override func draw(_ dirtyRect: NSRect) {
        (background ?? window?.backgroundColor ?? .windowBackgroundColor).setFill()
        bounds.intersection(dirtyRect).fill()
    }
}

/// Source-list vibrancy assumes a system sidebar. Settings draws its own
/// solid theme canvas, so keep normal label ink even in an inactive window.
final class SettingsNavigationRow: NSTableRowView {
    private var tracking: NSTrackingArea?
    private var hovering = false { didSet { needsDisplay = true } }
    private var outline: NSBezierPath {
        NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 1), xRadius: 6, yRadius: 6)
    }
    override var interiorBackgroundStyle: NSView.BackgroundStyle { .normal }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }

    override func drawBackground(in dirtyRect: NSRect) {
        super.drawBackground(in: dirtyRect)
        guard hovering, !isSelected, !isGroupRowStyle else { return }
        NSColor.labelColor.withAlphaComponent(0.06).setFill()
        outline.fill()
    }

    override func drawSelection(in dirtyRect: NSRect) {
        let accent = NSColor.controlAccentColor
        let shape = outline
        accent.withAlphaComponent(isEmphasized ? 0.18 : 0.12).setFill()
        shape.fill()
        if NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast {
            NSColor.labelColor.setStroke()
            shape.lineWidth = 1
            shape.stroke()
        }
    }
}

extension NativeSettingsController {
    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        SettingsNavigationRow()
    }
}
