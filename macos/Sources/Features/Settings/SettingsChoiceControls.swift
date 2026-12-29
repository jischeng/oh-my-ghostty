import AppKit

@MainActor
final class SettingsSegments: NSSegmentedControl {
    private let change: (Int) -> Void

    init(labels: [String], selected: Int, change: @escaping (Int) -> Void) {
        self.change = change
        super.init(frame: .zero)
        segmentCount = labels.count
        trackingMode = .selectOne
        segmentStyle = .rounded
        for (index, label) in labels.enumerated() {
            setLabel(label, forSegment: index)
        }
        selectedSegment = selected
        target = self
        action = #selector(changed)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func changed() {
        guard selectedSegment >= 0 else { return }
        change(selectedSegment)
    }
}

extension NativeSettingsController {
    func segments<Value: Equatable>(
        _ form: NativeSettingsForm,
        _ title: String,
        _ key: ReferenceWritableKeyPath<OhMyGhosttySettings, Value>,
        _ choices: [(Value, String)],
        help: String? = nil
    ) {
        let control = SettingsSegments(
            labels: choices.map(\.1),
            selected: choices.firstIndex { $0.0 == settings[keyPath: key] } ?? -1
        ) { [weak settings] index in
            guard choices.indices.contains(index) else { return }
            settings?[keyPath: key] = choices[index].0
        }
        form.row(title, control: control, help: help)
        form.refreshers.append { [weak settings, weak control] in
            guard let settings, let control else { return }
            control.selectedSegment = choices.firstIndex { $0.0 == settings[keyPath: key] } ?? -1
        }
    }

    func startupOptions(_ form: NativeSettingsForm) {
        let copy = strings
        form.section(copy.startupModeLabel)
        let options = SettingsStartupChoices(settings: settings, strings: copy)
        form.addCustomRow(options)
        form.refreshers.append { [weak options] in options?.refresh() }
    }
}

@MainActor
final class SettingsStartupChoices: NSStackView {
    private let settings: OhMyGhosttySettings
    private var buttons: [NSButton] = []

    init(settings: OhMyGhosttySettings, strings: SettingsStrings) {
        self.settings = settings
        super.init(frame: .zero)
        orientation = .vertical
        alignment = .leading
        let inset = SettingsFormStyle.inset
        edgeInsets = NSEdgeInsets(top: 12, left: inset, bottom: 12, right: inset)
        spacing = 4
        setAccessibilityLabel(strings.startupModeLabel)
        for (index, mode) in OMGStartupMode.allCases.enumerated() {
            let title = strings.startupModeTitle(mode)
            let explanation = strings.startupDescription(mode)
            let button = NSButton(radioButtonWithTitle: title, target: self, action: #selector(selectMode(_:)))
            button.tag = index
            button.setAccessibilityIdentifier("settings.startup." + mode.rawValue)
            button.setAccessibilityHelp(explanation)
            buttons.append(button)
            addArrangedSubview(button)
            let detail = SettingsFormStyle.explanation(explanation)
            let line = NSStackView(views: [detail])
            line.edgeInsets = NSEdgeInsets(top: 0, left: 20, bottom: 0, right: 0)
            line.addGestureRecognizer(NSClickGestureRecognizer(target: button, action: #selector(NSButton.performClick(_:))))
            addArrangedSubview(line)
            line.widthAnchor.constraint(equalTo: widthAnchor, constant: -2 * inset).isActive = true
            setCustomSpacing(12, after: line)
        }
        refresh()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func selectMode(_ sender: NSButton) {
        settings.startupMode = OMGStartupMode.allCases[sender.tag]
        refresh()
    }

    func refresh() {
        for (button, mode) in zip(buttons, OMGStartupMode.allCases) {
            button.state = settings.startupMode == mode ? .on : .off
        }
    }
}
