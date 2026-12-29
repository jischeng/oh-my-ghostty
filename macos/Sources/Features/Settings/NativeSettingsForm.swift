import AppKit

final class SettingsActionButton: NSButton {
    var invoke: (() -> Void)?
    init(_ title: String, action: @escaping () -> Void) {
        super.init(frame: .zero)
        self.title = title
        bezelStyle = .rounded
        controlSize = .regular
        target = self
        self.action = #selector(performAction)
        invoke = action
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    @objc private func performAction() { invoke?() }
}

final class SettingsSwitch: NSSwitch {
    var change: ((Bool) -> Void)?
    init(value: Bool, change: @escaping (Bool) -> Void) {
        super.init(frame: .zero)
        state = value ? .on : .off
        self.change = change
        target = self
        action = #selector(changed)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    @objc private func changed() { change?(state == .on) }
}

final class SettingsPopup: NSPopUpButton {
    var change: ((Int) -> Void)?
    /// Choices shown but not selectable, e.g. ones another setting already uses.
    var disabledIndices: Set<Int> = [] {
        didSet {
            for (index, item) in itemArray.enumerated() {
                item.isEnabled = !disabledIndices.contains(index)
            }
        }
    }
    init(titles: [String], selected: Int, change: @escaping (Int) -> Void) {
        super.init(frame: .zero, pullsDown: false)
        let choices = NSMenu()
        choices.autoenablesItems = false
        for title in titles { choices.addItem(withTitle: title, action: nil, keyEquivalent: "") }
        menu = choices
        selectItem(at: selected)
        self.change = change
        target = self
        action = #selector(changed)
        widthAnchor.constraint(equalToConstant: 200).isActive = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    @objc private func changed() {
        guard indexOfSelectedItem >= 0, !disabledIndices.contains(indexOfSelectedItem) else { return }
        change?(indexOfSelectedItem)
    }

    /// Open the choices below the control, as wide as it, instead of the stock
    /// pop-up that covers the control and its neighbouring rows.
    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        window?.makeFirstResponder(self)
        // A separate menu: items of the pop-up's own menu are re-targeted by
        // AppKit, which selects the title without reporting the change.
        let dropdown = NSMenu()
        dropdown.autoenablesItems = false
        dropdown.minimumWidth = bounds.width
        for (index, title) in itemTitles.enumerated() {
            let item = NSMenuItem(title: title, action: #selector(pick(_:)), keyEquivalent: "")
            item.tag = index
            item.target = self
            item.isEnabled = !disabledIndices.contains(index)
            item.state = index == indexOfSelectedItem ? .on : .off
            dropdown.addItem(item)
        }
        dropdown.popUp(positioning: nil, at: NSPoint(x: 0, y: isFlipped ? bounds.maxY + 5 : -5), in: self)
    }
    @objc private func pick(_ item: NSMenuItem) {
        guard item.tag != indexOfSelectedItem else { return }
        selectItem(at: item.tag)
        changed()
    }
}

final class SettingsTextField: NSTextField, NSTextFieldDelegate {
    var commit: ((String) -> Void)?
    init(_ value: String, placeholder: String = "", commit: @escaping (String) -> Void) {
        super.init(frame: .zero)
        stringValue = value
        placeholderString = placeholder
        self.commit = commit
        delegate = self
        bezelStyle = .roundedBezel
        lineBreakMode = .byTruncatingMiddle
        widthAnchor.constraint(equalToConstant: 220).isActive = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func controlTextDidEndEditing(_ obj: Notification) { commit?(stringValue) }
}

/// Password-style field for values that must not be shown on screen, such as the
/// API key of an AI connection. Mirrors `SettingsTextField`.
final class SettingsSecureField: NSSecureTextField, NSTextFieldDelegate {
    var commit: ((String) -> Void)?
    init(_ value: String, placeholder: String = "", commit: @escaping (String) -> Void) {
        super.init(frame: .zero)
        stringValue = value
        placeholderString = placeholder
        self.commit = commit
        delegate = self
        bezelStyle = .roundedBezel
        widthAnchor.constraint(equalToConstant: 220).isActive = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func controlTextDidEndEditing(_ obj: Notification) { commit?(stringValue) }
}

/// Accept the stored fraction as well as the percentage shown to the user.
/// A bare 1 retains its existing meaning of full opacity.
final class SettingsOpacityFormatter: Formatter {
    private let percent: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.numberStyle = .percent
        formatter.maximumFractionDigits = 2
        return formatter
    }()

    override func string(for obj: Any?) -> String? {
        guard let value = obj as? NSNumber else { return nil }
        return percent.string(from: value)
    }

    override func getObjectValue(_ obj: AutoreleasingUnsafeMutablePointer<AnyObject?>?,
                                 for string: String, errorDescription error: AutoreleasingUnsafeMutablePointer<NSString?>?) -> Bool {
        let input = string.trimmingCharacters(in: .whitespacesAndNewlines)
        if let localized = percent.number(from: input), percent.string(from: localized) == input,
           (0.05...1).contains(localized.doubleValue) {
            obj?.pointee = localized
            return true
        }
        let suffix = [percent.percentSymbol ?? "%", "%", "％"].first { !$0.isEmpty && input.hasSuffix($0) }
        let number = input.dropLast(suffix?.count ?? 0).trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: percent.decimalSeparator ?? ".", with: ".")
        guard let raw = Double(number), raw.isFinite else { return false }
        let value = suffix != nil || raw > 1 ? raw / 100 : raw
        guard (0.05...1).contains(value) else { return false }
        obj?.pointee = NSNumber(value: value)
        return true
    }
}

final class SettingsNumberField: NSStackView, NSTextFieldDelegate {
    let field = NSTextField()
    let stepper = NSStepper()
    private let range: ClosedRange<Double>
    private let change: (Double) -> Void
    init(value: Double, range: ClosedRange<Double>, step: Double, change: @escaping (Double) -> Void) {
        self.range = range
        self.change = change
        super.init(frame: .zero)
        orientation = .horizontal
        spacing = 6
        let formatter = NumberFormatter()
        formatter.minimum = NSNumber(value: range.lowerBound)
        formatter.maximum = NSNumber(value: range.upperBound)
        formatter.maximumFractionDigits = step < 1 ? 2 : 0
        field.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
        field.formatter = formatter
        field.doubleValue = value
        field.alignment = .right
        field.bezelStyle = .roundedBezel
        field.widthAnchor.constraint(equalToConstant: 72).isActive = true
        stepper.minValue = range.lowerBound
        stepper.maxValue = range.upperBound
        stepper.increment = step
        stepper.doubleValue = value
        field.target = self
        field.delegate = self
        field.action = #selector(fieldChanged)
        stepper.target = self
        stepper.action = #selector(stepChanged)
        addArrangedSubview(field)
        addArrangedSubview(stepper)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    @objc private func fieldChanged() { set(field.doubleValue) }
    func controlTextDidEndEditing(_ obj: Notification) { set(field.doubleValue) }
    @objc private func stepChanged() { set(stepper.doubleValue) }
    private func set(_ value: Double) {
        let clamped = min(range.upperBound, max(range.lowerBound, value))
        field.doubleValue = clamped
        stepper.doubleValue = clamped
        change(clamped)
    }
}

final class SettingsSlider: NSStackView {
    private let slider = NSSlider()
    private let label = NSTextField(labelWithString: "")
    private let change: (Double) -> Void
    init(value: Double, minimum: Double = 0.05, change: @escaping (Double) -> Void) {
        self.change = change
        super.init(frame: .zero)
        orientation = .horizontal
        spacing = 8
        slider.minValue = minimum * 100
        slider.maxValue = 100
        slider.doubleValue = value * 100
        slider.target = self
        slider.action = #selector(changed)
        label.stringValue = "\(Int(value * 100))%"
        label.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
        label.widthAnchor.constraint(equalToConstant: 42).isActive = true
        label.alignment = .right
        addArrangedSubview(slider)
        addArrangedSubview(label)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func fit(in row: NSView) {
        slider.widthAnchor.constraint(equalTo: row.widthAnchor, multiplier: 0.2, constant: SettingsFormStyle.inset).isActive = true
    }
    @objc private func changed() {
        slider.doubleValue = (slider.doubleValue / 5).rounded() * 5
        label.stringValue = "\(Int(slider.doubleValue))%"
        change(slider.doubleValue / 100)
    }
    func setValue(_ value: Double) {
        slider.doubleValue = value * 100
        label.stringValue = "\(Int(value * 100))%"
    }
}

final class SettingsDatePicker: NSDatePicker {
    var change: ((Date) -> Void)?
    init(value: Date, change: @escaping (Date) -> Void) {
        super.init(frame: .zero)
        datePickerStyle = .textFieldAndStepper
        datePickerElements = [.yearMonthDay, .hourMinute]
        dateValue = value
        self.change = change
        target = self
        action = #selector(changed)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    @objc private func changed() { change?(dateValue) }
}

final class NativeSettingsFlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// A scroll area nested in a settings page. Once it reaches an edge, the wheel
/// moves the page instead of leaving the pointer stuck over the inner list.
final class SettingsNestedScrollView: NSScrollView {
    override func scrollWheel(with event: NSEvent) {
        let visible = contentView.bounds
        let height = documentView?.frame.height ?? 0
        let flipped = documentView?.isFlipped ?? true
        let towardStart = flipped ? event.scrollingDeltaY > 0 : event.scrollingDeltaY < 0
        let atStart = visible.minY <= 0
        let atEnd = visible.maxY >= height - 0.5
        if event.scrollingDeltaY != 0, towardStart ? atStart : atEnd {
            nextResponder?.scrollWheel(with: event)
        } else {
            super.scrollWheel(with: event)
        }
    }
}

/// Hosts a navigation row and shows that the whole row is clickable.
final class SettingsLinkRowView: NSView {
    private var hovering = false { didSet { needsDisplay = true } }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                       owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }
    override func draw(_ dirtyRect: NSRect) {
        guard hovering else { return }
        NSColor.labelColor.withAlphaComponent(0.06).setFill()
        bounds.fill()
    }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
}

enum SettingsFormStyle {
    static let inset: CGFloat = 16
    static let pageInsets = NSEdgeInsets(top: 12, left: 28, bottom: 28, right: 32)
    static let pageWidth: CGFloat = 880

    @MainActor static func constrainPageWidth(
        _ page: NSView, in container: NSView, insets: NSEdgeInsets = pageInsets, bleed: CGFloat = 0
    ) {
        let fill = page.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: bleed - insets.right)
        fill.priority = .dragThatCannotResizeWindow
        NSLayoutConstraint.activate([
            page.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: insets.left - bleed),
            page.trailingAnchor.constraint(lessThanOrEqualTo: container.trailingAnchor, constant: bleed - insets.right),
            page.widthAnchor.constraint(lessThanOrEqualToConstant: pageWidth + 2 * bleed),
            fill
        ])
    }

    @MainActor static func explanation(_ text: String) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.font = .systemFont(ofSize: 12)
        field.textColor = .secondaryLabelColor
        field.setContentHuggingPriority(.init(1), for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.required, for: .vertical)
        return field
    }
}

/// Keep the separator out of the rounded edges, aligned with the row labels.
private final class SettingsRowSeparator: NSView {
    override func draw(_ dirtyRect: NSRect) {
        let line = bounds.insetBy(dx: SettingsFormStyle.inset, dy: 0)
        NSColor.separatorColor.setFill()
        NSRect(x: line.minX, y: 0, width: line.width, height: 1 / (window?.backingScaleFactor ?? 1)).fill()
    }
}

struct NativeSettingsRow {
    let view: NSStackView
    let labels: NSStackView
    let separator: NSView?
    func setVisible(_ visible: Bool) { view.isHidden = !visible; separator?.isHidden = !visible }
    @MainActor func setSubtitle(_ text: String) {
        if let existing = labels.arrangedSubviews.dropFirst().first as? NSTextField {
            existing.stringValue = text
            existing.isHidden = text.isEmpty
        } else if !text.isEmpty {
            let detail = SettingsFormStyle.explanation(text)
            labels.addArrangedSubview(detail)
            detail.widthAnchor.constraint(equalTo: labels.widthAnchor).isActive = true
        }
    }
    @MainActor var subtitleText: String? {
        (labels.arrangedSubviews.dropFirst().first as? NSTextField)?.stringValue
    }
}

@MainActor
final class NativeSettingsForm: NSViewController {
    let stack = NSStackView()
    let contentInsets: NSEdgeInsets
    private var group: NSStackView?
    private var rowCount = 0
    private(set) var rowTitles: [String] = []
    private(set) var controls: [NSView] = []
    var retained: [AnyObject] = []
    var refreshers: [() -> Void] = []
    private var anchors: [String: (view: NSView, heading: NSTextField)] = [:]
    private var headings: [NSTextField] = []
    var sectionTitles: [String] { headings.map(\.stringValue) }
    private weak var highlighted: NSView?
    private var boxes: [NSBox] = []
    private var palette: OMGThemePalette?
    /// Divider above the most recent `embed`, for callers that hide an empty embed.
    private(set) var embedSeparator: NSView?

    init(contentInsets: NSEdgeInsets = SettingsFormStyle.pageInsets) {
        self.contentInsets = contentInsets
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func applyPalette(_ palette: OMGThemePalette) {
        self.palette = palette
        for box in boxes {
            box.fillColor = palette.background.blended(withFraction: 0.045, of: palette.foreground) ?? palette.background
        }
    }

    override func loadView() {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        // Overlay scrollers keep every page's column width identical.
        scroll.scrollerStyle = .overlay
        let document = NativeSettingsFlippedView()
        document.translatesAutoresizingMaskIntoConstraints = false
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        document.addSubview(stack)
        scroll.documentView = document
        view = scroll
        // Fill the window up to a readable width instead of stretching rows on wide windows.
        SettingsFormStyle.constrainPageWidth(stack, in: document, insets: contentInsets)
        NSLayoutConstraint.activate([
            document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            stack.topAnchor.constraint(equalTo: document.topAnchor, constant: contentInsets.top),
            stack.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -contentInsets.bottom)
        ])
    }

    func section(_ title: String, caption: String? = nil) {
        _ = view
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: 14, weight: .semibold)
        if let previous = stack.arrangedSubviews.last { stack.setCustomSpacing(24, after: previous) }
        stack.addArrangedSubview(label)
        anchors[title] = (label, label)
        headings.append(label)
        let box = NSBox()
        box.boxType = .custom
        box.borderWidth = 0
        box.fillColor = NSColor.labelColor.withAlphaComponent(0.045)
        box.cornerRadius = 8
        boxes.append(box)
        if let palette { applyPalette(palette) }
        box.contentViewMargins = .zero
        box.translatesAutoresizingMaskIntoConstraints = false
        let rows = NSStackView()
        rows.orientation = .vertical
        rows.alignment = .leading
        rows.spacing = 0
        rows.translatesAutoresizingMaskIntoConstraints = false
        box.contentView = rows
        NSLayoutConstraint.activate([
            rows.leadingAnchor.constraint(equalTo: box.leadingAnchor),
            rows.trailingAnchor.constraint(equalTo: box.trailingAnchor),
            rows.topAnchor.constraint(equalTo: box.topAnchor),
            rows.bottomAnchor.constraint(equalTo: box.bottomAnchor)
        ])
        stack.addArrangedSubview(box)
        box.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        group = rows
        rowCount = 0
        if let caption { note(caption) }
    }

    private func beginRow(in group: NSStackView) -> NSView? {
        defer { rowCount += 1 }
        guard rowCount > 0 else { return nil }
        let separator = SettingsRowSeparator()
        group.addArrangedSubview(separator)
        separator.widthAnchor.constraint(equalTo: group.widthAnchor).isActive = true
        separator.heightAnchor.constraint(equalToConstant: 1).isActive = true
        return separator
    }

    func note(_ text: String) {
        let label = SettingsFormStyle.explanation(text)
        label.translatesAutoresizingMaskIntoConstraints = false
        stack.addArrangedSubview(label)
        label.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
    }

    @discardableResult
    func row(_ title: String, subtitle: String? = nil, control: NSView, help: String? = nil) -> NativeSettingsRow? {
        guard let group, let heading = headings.last else { return nil }
        // Explanations stay visible in the row; a tooltip alone is undiscoverable.
        let subtitle = subtitle ?? help
        rowTitles.append(title)
        controls.append(control)
        let divider = beginRow(in: group)
        let row = NSStackView()
        row.orientation = .horizontal
        row.distribution = .fill
        row.alignment = .centerY
        row.spacing = 16
        let inset = SettingsFormStyle.inset
        row.edgeInsets = NSEdgeInsets(top: 12, left: inset, bottom: 12, right: inset)
        let labels = NSStackView()
        labels.orientation = .vertical
        labels.alignment = .leading
        labels.spacing = 3
        labels.setClippingResistancePriority(.required, for: .vertical)
        labels.setHuggingPriority(.required, for: .vertical)
        let label = NSTextField(wrappingLabelWithString: title)
        label.font = .systemFont(ofSize: 13, weight: .medium)
        label.setContentHuggingPriority(.init(1), for: .horizontal)
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.setContentCompressionResistancePriority(.required, for: .vertical)
        labels.addArrangedSubview(label)
        label.widthAnchor.constraint(equalTo: labels.widthAnchor).isActive = true
        if let subtitle, !subtitle.isEmpty {
            let detail = SettingsFormStyle.explanation(subtitle)
            labels.addArrangedSubview(detail)
            detail.widthAnchor.constraint(equalTo: labels.widthAnchor).isActive = true
        }
        labels.setContentHuggingPriority(.init(1), for: .horizontal)
        control.setContentHuggingPriority(.required, for: .horizontal)
        control.setContentCompressionResistancePriority(.required, for: .horizontal)
        if let stack = control as? NSStackView {
            stack.distribution = .fill
            stack.setHuggingPriority(.required, for: .horizontal)
            for arranged in stack.arrangedSubviews {
                arranged.setContentHuggingPriority(.required, for: .horizontal)
                arranged.setContentCompressionResistancePriority(.required, for: .horizontal)
            }
        }
        control.setAccessibilityLabel(title)
        control.toolTip = help
        row.addArrangedSubview(labels)
        row.addArrangedSubview(control)
        group.addArrangedSubview(row)
        if let buttons = control as? NSStackView {
            for slider in buttons.arrangedSubviews.compactMap({ $0 as? SettingsSlider }) {
                slider.fit(in: row)
            }
        }
        anchors[title] = (row, heading)
        NSLayoutConstraint.activate([
            row.widthAnchor.constraint(equalTo: group.widthAnchor),
            row.heightAnchor.constraint(greaterThanOrEqualTo: labels.heightAnchor, constant: 24),
            row.heightAnchor.constraint(greaterThanOrEqualTo: control.heightAnchor, constant: 24)
        ])
        return NativeSettingsRow(view: row, labels: labels, separator: divider)
    }

    /// Returns the row's hit target so callers can give it an accessibility identifier.
    @discardableResult
    func link(_ title: String, subtitle: String? = nil, action: @escaping () -> Void) -> NSButton? {
        let arrow = NSImageView(image: NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil) ?? NSImage())
        arrow.contentTintColor = .tertiaryLabelColor
        arrow.widthAnchor.constraint(equalToConstant: 14).isActive = true
        arrow.setAccessibilityElement(false)
        guard let row = row(title, subtitle: subtitle, control: arrow) else { return nil }
        let button = SettingsActionButton("", action: action)
        button.isTransparent = true
        button.setAccessibilityLabel(title)
        if let subtitle { button.setAccessibilityHelp(subtitle) }
        button.translatesAutoresizingMaskIntoConstraints = false
        guard let group else { return nil }
        // Keep the hit target outside NSStackView's arranged layout.
        group.removeArrangedSubview(row.view)
        row.view.removeFromSuperview()
        let container = SettingsLinkRowView()
        container.translatesAutoresizingMaskIntoConstraints = false
        row.view.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(row.view)
        container.addSubview(button)
        group.addArrangedSubview(container)
        NSLayoutConstraint.activate([
            container.widthAnchor.constraint(equalTo: group.widthAnchor),
            row.view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            row.view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            row.view.topAnchor.constraint(equalTo: container.topAnchor),
            row.view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            button.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            button.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            button.topAnchor.constraint(equalTo: container.topAnchor),
            button.bottomAnchor.constraint(equalTo: container.bottomAnchor)
        ])
        return button
    }

    func toggle(_ title: String, value: Bool, help: String? = nil, change: @escaping (Bool) -> Void) {
        row(title, control: SettingsSwitch(value: value, change: change), help: help)
    }

    func hasAnchor(_ title: String) -> Bool {
        anchors[title] != nil
    }

    func scrollTo(_ title: String) {
        view.layoutSubtreeIfNeeded()
        guard let (anchor, heading) = anchors[title], let scroll = view as? NSScrollView,
              let document = scroll.documentView else { return }
        let frame = anchor.convert(anchor.bounds, to: document)
        let height = scroll.contentView.bounds.height
        let sectionTop = heading.convert(heading.bounds, to: document).minY - contentInsets.top
        let fitsWithHeading = frame.maxY + contentInsets.bottom <= sectionTop + height
        let target = fitsWithHeading ? sectionTop : frame.minY - contentInsets.top
        let top = min(target, document.bounds.height - height)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, top)))
        scroll.reflectScrolledClipView(scroll.contentView)
        let key = "settings.destination"
        highlighted?.layer?.removeAnimation(forKey: key)
        highlighted = anchor
        guard view.window?.isVisible == true, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        anchor.wantsLayer = true
        let pulse = CABasicAnimation(keyPath: "backgroundColor")
        pulse.fromValue = NSColor.controlAccentColor.withAlphaComponent(0.2).cgColor
        pulse.toValue = NSColor.clear.cgColor
        pulse.duration = 1.2
        pulse.timingFunction = CAMediaTimingFunction(name: .easeIn)
        anchor.layer?.add(pulse, forKey: key)
    }

    @discardableResult
    func embed(_ child: NSView, height: CGFloat) -> NSLayoutConstraint? {
        guard let group else { return nil }
        embedSeparator = beginRow(in: group)
        group.addArrangedSubview(child)
        child.translatesAutoresizingMaskIntoConstraints = false
        child.widthAnchor.constraint(equalTo: group.widthAnchor).isActive = true
        let constraint = child.heightAnchor.constraint(equalToConstant: height)
        constraint.isActive = true
        return constraint
    }

    func addCustomRow(_ child: NSView) {
        guard let group else { return }
        _ = beginRow(in: group)
        child.translatesAutoresizingMaskIntoConstraints = false
        group.addArrangedSubview(child)
        child.widthAnchor.constraint(equalTo: group.widthAnchor).isActive = true
    }
}
