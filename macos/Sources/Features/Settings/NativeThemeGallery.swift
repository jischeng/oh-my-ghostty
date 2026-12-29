import AppKit
import Combine
import GhosttyKit

struct SettingsThemeSample {
    let background: NSColor
    let foreground: NSColor
    let cursor: NSColor
    let colors: [NSColor]

    init(config: ghostty_config_t?) {
        func color(_ key: String, fallback: NSColor) -> NSColor {
            var value = ghostty_config_color_s()
            guard let config, ghostty_config_get(config, &value, key, UInt(key.utf8.count)) else { return fallback }
            return NSColor(ghostty: value)
        }
        background = color("background", fallback: .textBackgroundColor)
        foreground = color("foreground", fallback: .textColor)
        cursor = color("cursor-color", fallback: foreground)
        var palette = ghostty_config_palette_s()
        if let config, ghostty_config_get(config, &palette, "palette", 7) {
            colors = withUnsafeBytes(of: &palette.colors) {
                Array($0.bindMemory(to: ghostty_config_color_s.self).prefix(16)).map { NSColor(ghostty: $0) }
            }
        } else {
            colors = Array(repeating: foreground, count: 16)
        }
    }

    static func load(_ name: String, resourceURL: URL? = Bundle.main.resourceURL,
                     homeURL: URL = FileManager.default.homeDirectoryForCurrentUser) -> Self? {
        guard name == (name as NSString).lastPathComponent,
              let config = ghostty_config_new() else { return nil }
        defer { ghostty_config_free(config) }
        let roots = [homeURL.appendingPathComponent(".config/ghostty/themes"),
                     resourceURL?.appendingPathComponent("ghostty/themes")].compactMap { $0 }
        guard let path = roots.map({ $0.appendingPathComponent(name) })
            .first(where: { FileManager.default.fileExists(atPath: $0.path) }) else { return nil }
        // Use the same parser as the terminal, without user overlays or CLI flags.
        ghostty_config_load_file(config, path.path)
        ghostty_config_load_recursive_files(config)
        ghostty_config_finalize(config)
        guard ghostty_config_diagnostics_count(config) == 0 else { return nil }
        return Self(config: config)
    }
}

final class SettingsTerminalPreview: NSView {
    var sample: SettingsThemeSample? { didSet { needsDisplay = true } }
    var font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular) { didSet { needsDisplay = true } }
    var opacity: Double = 1 { didSet { needsDisplay = true } }
    var cursorStyle: OhMyGhosttyCursorStyle = .block { didSet { needsDisplay = true } }
    var compact = false
    override var isFlipped: Bool { true }

    private static let sampleLines = ["~/project  main", "$ git status --short", " M Sources/App.swift", "✓ All tests passed", "$ "]
    private static let tileLines = ["~  git status", "  main  ✓", "$ _"]
    private static let paletteHeight: CGFloat = 22
    private static let padding: CGFloat = 14

    // Fit the complete terminal sample, reserving a separate strip for ANSI colors.
    // Keep the actual font preference intact, including its family and point size.
    var previewScale: CGFloat {
        guard !compact, bounds.width > 0, bounds.height > 0 else { return 1 }
        let widest = Self.sampleLines.map { ($0 as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        let lineHeight = font.ascender - font.descender + 6
        let height = CGFloat(Self.sampleLines.count) * lineHeight
        return max(0, min(1, (bounds.width - 2 * Self.padding) / max(1, widest),
                          (bounds.height - Self.padding - Self.paletteHeight) / height))
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let sample else { return }
        let outline = NSBezierPath(roundedRect: bounds, xRadius: 7, yRadius: 7)
        NSGraphicsContext.saveGraphicsState()
        outline.addClip()
        NSColor.windowBackgroundColor.setFill()
        bounds.fill()
        sample.background.withAlphaComponent(opacity).setFill()
        bounds.fill()
        let padding: CGFloat = compact ? 8 : Self.padding
        let size = compact ? NSFont.monospacedSystemFont(ofSize: 8, weight: .regular) : font
        let lineHeight = size.ascender - size.descender + (compact ? 3 : 6)
        let lines = compact ? Self.tileLines : Self.sampleLines
        NSGraphicsContext.saveGraphicsState()
        let transform = NSAffineTransform()
        transform.translateX(by: padding, yBy: padding)
        transform.scale(by: previewScale)
        transform.concat()
        for (index, text) in lines.enumerated() {
            let color = index == 0 ? sample.colors[4] : index == 2 ? sample.colors[3] :
                index == 3 ? sample.colors[2] : sample.foreground
            (text as NSString).draw(at: .init(x: 0, y: CGFloat(index) * lineHeight),
                withAttributes: [.font: size, .foregroundColor: color])
        }
        if !compact {
            let x = ("$ " as NSString).size(withAttributes: [.font: size]).width
            let y = CGFloat(lines.count - 1) * lineHeight
            sample.cursor.setFill()
            let width = ("M" as NSString).size(withAttributes: [.font: size]).width
            let rect: NSRect
            switch cursorStyle {
            case .bar: rect = .init(x: x, y: y, width: 2, height: lineHeight - 3)
            case .underline: rect = .init(x: x, y: y + lineHeight - 5, width: width, height: 2)
            default: rect = .init(x: x, y: y, width: width, height: lineHeight - 3)
            }
            if cursorStyle == .blockHollow { NSBezierPath(rect: rect).stroke() } else { rect.fill() }
        }
        NSGraphicsContext.restoreGraphicsState()
        if !compact {
            let dot: CGFloat = 8
            for (index, color) in sample.colors.enumerated() {
                color.setFill()
                NSBezierPath(ovalIn: .init(x: bounds.maxX - 14 - CGFloat(16 - index) * 12,
                                          y: bounds.maxY - 15, width: dot, height: dot)).fill()
            }
        }
        NSGraphicsContext.restoreGraphicsState()
    }
}

private final class SettingsThemeItem: NSCollectionViewItem {
    let preview = SettingsTerminalPreview()
    private let name = NSTextField(labelWithString: "")
    override func loadView() {
        view = NSView()
        preview.compact = true
        preview.translatesAutoresizingMaskIntoConstraints = false
        name.translatesAutoresizingMaskIntoConstraints = false
        name.font = .systemFont(ofSize: 11)
        name.alignment = .center
        name.lineBreakMode = .byTruncatingMiddle
        view.addSubview(preview)
        view.addSubview(name)
        NSLayoutConstraint.activate([
            preview.topAnchor.constraint(equalTo: view.topAnchor, constant: 3),
            preview.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 3),
            preview.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -3),
            preview.heightAnchor.constraint(equalToConstant: 60),
            name.topAnchor.constraint(equalTo: preview.bottomAnchor, constant: 5),
            name.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            name.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            name.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor)
        ])
        view.wantsLayer = true
        view.layer?.cornerRadius = 9
    }
    func configure(name: String, sample: SettingsThemeSample?) {
        _ = view
        self.name.stringValue = name
        view.toolTip = name
        preview.sample = sample
        view.setAccessibilityLabel(name)
        updateBorder()
    }
    override var isSelected: Bool { didSet { updateBorder() } }
    private func updateBorder() {
        view.layer?.borderWidth = isSelected ? 2 : 0
        view.layer?.borderColor = NSColor.controlAccentColor.cgColor
    }
}

@MainActor
final class NativeThemeGallery: NSViewController, NSCollectionViewDataSource, NSCollectionViewDelegate, NSSearchFieldDelegate {
    private let settings: OhMyGhosttySettings
    private let names: [String]
    private var filtered: [String] = []
    private var cache: [String: SettingsThemeSample] = [:]
    private let collection = NSCollectionView()
    private let search = NSSearchField()
    var searchField: NSSearchField { search }
    private let opensLight: Bool
    private let empty = NSStackView()
    private let reset = SettingsActionButton("") {}
    private let scope = NSSegmentedControl()
    private let preview = SettingsTerminalPreview()
    private let caption = NSTextField(labelWithString: "")
    private let apply = SettingsActionButton("") {}
    private var token: AnyCancellable?
    private(set) var previewedTheme: String?
    var strings: SettingsStrings { .init(language: settings.language) }

    init(settings: OhMyGhosttySettings, light: Bool? = nil) {
        self.settings = settings
        self.opensLight = light ?? (settings.windowThemeOverride == .light)
        let available = GhosttyThemeCatalog.availableThemes()
        let known = Set(available)
        let featured = [settings.darkThemeOverride, settings.lightThemeOverride,
                        "Atom One Dark", "Nord", "Dracula", "Solarized Dark",
                        "Solarized Light", "GitHub Light"].compactMap { $0 }
        var seen = Set<String>()
        names = (featured + available).filter { known.contains($0) && seen.insert($0).inserted }
        super.init(nibName: nil, bundle: nil)
        filtered = names
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func loadView() {
        view = NSView()
        scope.segmentCount = 2
        scope.setLabel(strings.t("Light", "浅色"), forSegment: 0)
        scope.setLabel(strings.t("Dark", "深色"), forSegment: 1)
        scope.selectedSegment = opensLight ? 0 : 1
        let target = NSTextField(labelWithString: strings.t("Apply to", "应用到"))
        target.font = .systemFont(ofSize: 13, weight: .medium)
        scope.setAccessibilityLabel(target.stringValue)
        scope.setAccessibilityIdentifier("settings.theme.scope")
        scope.target = self
        scope.action = #selector(changeScope)
        search.placeholderString = strings.t("Find a theme", "搜索主题")
        search.setAccessibilityIdentifier("settings.theme.search")
        search.setAccessibilityLabel(search.placeholderString)
        search.delegate = self
        search.sendsSearchStringImmediately = true
        let header = NSStackView(views: [target, scope, NSView(), search])
        collection.collectionViewLayout = NSCollectionViewCompositionalLayout { _, environment in
            let gap: CGFloat = 8
            let width = environment.container.effectiveContentSize.width
            let columns = max(1, Int((width + gap) / (130 + gap)))
            let size = NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute(90))
            let group = NSCollectionLayoutGroup.horizontal(layoutSize: size, subitem: NSCollectionLayoutItem(layoutSize: size), count: columns)
            group.interItemSpacing = .fixed(gap)
            let section = NSCollectionLayoutSection(group: group)
            section.interGroupSpacing = 10
            return section
        }
        collection.isSelectable = true
        collection.backgroundColors = [.clear]
        collection.dataSource = self
        collection.delegate = self
        collection.register(SettingsThemeItem.self, forItemWithIdentifier: .init("theme"))
        collection.setAccessibilityIdentifier("settings.theme.gallery")
        let doubleClick = NSClickGestureRecognizer(target: self, action: #selector(applyDoubleClicked(_:)))
        doubleClick.numberOfClicksRequired = 2
        doubleClick.delaysPrimaryMouseButtonEvents = false
        collection.addGestureRecognizer(doubleClick)
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.documentView = collection
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        apply.setAccessibilityIdentifier("settings.theme.apply")
        apply.invoke = { [weak self] in self?.applyPreview() }
        caption.setAccessibilityIdentifier("settings.theme.caption")
        caption.font = .systemFont(ofSize: 12)
        caption.lineBreakMode = .byTruncatingMiddle
        reset.title = strings.t("Use Default", "恢复默认")
        reset.setAccessibilityIdentifier("settings.theme.reset")
        reset.invoke = { [weak self] in
            guard let self else { return }
            if self.scope.selectedSegment == 0 { self.settings.lightThemeOverride = nil } else { self.settings.darkThemeOverride = nil }
            self.search.stringValue = ""
            self.filterThemes()
        }
        caption.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let footer = NSStackView(views: [caption, NSView(), reset, apply])
        let stack = NSStackView(views: [header, scroll, preview, footer])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        empty.orientation = .vertical
        empty.alignment = .centerX
        empty.spacing = 12
        empty.addArrangedSubview(NSTextField(labelWithString: strings.t("No matching themes", "没有找到匹配的主题")))
        let clear = SettingsActionButton(strings.clearSettingsSearch) { [weak self] in
            self?.clearSearch()
        }
        clear.setAccessibilityIdentifier("settings.theme.clear")
        empty.addArrangedSubview(clear)
        empty.isHidden = true
        empty.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(empty)
        let insets = SettingsFormStyle.pageInsets
        SettingsFormStyle.constrainPageWidth(stack, in: view)
        NSLayoutConstraint.activate([
            empty.centerXAnchor.constraint(equalTo: scroll.centerXAnchor),
            empty.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            stack.topAnchor.constraint(equalTo: view.topAnchor, constant: insets.top),
            stack.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -insets.bottom),
            header.widthAnchor.constraint(equalTo: stack.widthAnchor),
            search.widthAnchor.constraint(equalToConstant: 180),
            scroll.widthAnchor.constraint(equalTo: stack.widthAnchor),
            scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 120),
            preview.widthAnchor.constraint(equalTo: stack.widthAnchor),
            preview.heightAnchor.constraint(equalToConstant: 160),
            footer.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
        changeScope()
        token = settings.objectWillChange.receive(on: RunLoop.main).sink { [weak self] _ in self?.refreshPreview() }
    }
    func collectionView(_ collectionView: NSCollectionView, numberOfItemsInSection section: Int) -> Int { filtered.count }
    func collectionView(_ collectionView: NSCollectionView, itemForRepresentedObjectAt indexPath: IndexPath) -> NSCollectionViewItem {
        let item = collectionView.makeItem(withIdentifier: .init("theme"), for: indexPath)
        guard let item = item as? SettingsThemeItem else { return item }
        let name = filtered[indexPath.item]
        item.configure(name: name, sample: sample(name))
        return item
    }
    func collectionView(_ collectionView: NSCollectionView, didSelectItemsAt indexPaths: Set<IndexPath>) {
        guard let index = indexPaths.first?.item, filtered.indices.contains(index) else { return }
        previewTheme(filtered[index])
    }
    func controlTextDidChange(_ obj: Notification) {
        guard (search.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        filterThemes()
    }
    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
        guard control === search, !textView.hasMarkedText(), command == #selector(NSResponder.cancelOperation(_:)),
              !search.stringValue.isEmpty else { return false }
        clearSearch()
        return true
    }

    private func clearSearch() {
        search.stringValue = ""
        filterThemes()
        view.window?.makeFirstResponder(search)
    }

    private func filterThemes() {
        let query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        filtered = names.filter { query.isEmpty || $0.localizedCaseInsensitiveContains(query) }
        collection.reloadData()
        empty.isHidden = !filtered.isEmpty
        let exact = filtered.first { $0.localizedCaseInsensitiveCompare(query) == .orderedSame }
        let matchingPreview = previewedTheme.flatMap { filtered.contains($0) ? $0 : nil }
        selectTheme(query.isEmpty ? currentTheme : exact ?? matchingPreview ?? filtered.first)
    }
    private var currentTheme: String? {
        scope.selectedSegment == 0 ? settings.lightThemeOverride : settings.darkThemeOverride
    }
    @objc private func changeScope() {
        selectTheme(currentTheme.flatMap { filtered.contains($0) ? $0 : nil } ??
                    (search.stringValue.isEmpty ? nil : filtered.first))
    }
    private func selectTheme(_ name: String?) {
        previewedTheme = name
        collection.selectionIndexPaths = name.flatMap { filtered.firstIndex(of: $0) }.map { [.init(item: $0, section: 0)] } ?? []
        if let index = collection.selectionIndexPaths.first {
            collection.scrollToItems(at: [index], scrollPosition: .top)
        } else {
            collection.scroll(.zero)
        }
        refreshPreview()
    }
    func previewTheme(_ name: String) {
        previewedTheme = name
        refreshPreview()
    }
    @objc private func applyDoubleClicked(_ recognizer: NSClickGestureRecognizer) {
        guard let path = collection.indexPathForItem(at: recognizer.location(in: collection)),
              filtered.indices.contains(path.item) else { return }
        previewTheme(filtered[path.item])
        applyPreview()
    }
    func applyPreview() {
        guard let name = previewedTheme, filtered.contains(name), sample(name) != nil else { return }
        if scope.selectedSegment == 0 { settings.lightThemeOverride = name } else { settings.darkThemeOverride = name }
        refreshPreview()
    }
    private func sample(_ name: String) -> SettingsThemeSample? {
        if let value = cache[name] { return value }
        let value = SettingsThemeSample.load(name)
        cache[name] = value
        return value
    }
    private func refreshPreview() {
        let current = currentTheme
        let light = scope.selectedSegment == 0
        apply.title = light ? strings.t("Use in Light Mode", "用于浅色外观") : strings.t("Use in Dark Mode", "用于深色外观")
        reset.toolTip = light ? strings.t("Reset the light appearance only", "仅恢复浅色外观的默认主题")
                              : strings.t("Reset the dark appearance only", "仅恢复深色外观的默认主题")
        reset.isEnabled = current != nil
        let selection = previewedTheme ?? current
        let selectedSample = selection.flatMap(sample)
        let available = selection == nil || selectedSample != nil
        preview.sample = selectedSample ??
            SettingsThemeSample(config: (NSApp.delegate as? AppDelegate)?.ghostty.inheritedConfig.config)
        preview.font = settings.fontFamilyOverride.flatMap { NSFont(name: $0, size: settings.fontSizeOverride ?? 13) } ??
            .monospacedSystemFont(ofSize: settings.fontSizeOverride ?? 13, weight: .regular)
        preview.opacity = settings.backgroundOpacityOverride ?? 1
        preview.cursorStyle = settings.cursorStyleOverride ?? .block
        let name = selection ?? strings.t("Terminal default", "终端默认")
        if !available {
            caption.stringValue = name + strings.t(" · Preview unavailable", " · 无法预览")
        } else if previewedTheme == nil || previewedTheme == current {
            caption.stringValue = name + strings.t(" · Current", " · 当前使用")
        } else {
            caption.stringValue = name + strings.t(" · Preview", " · 预览中")
        }
        caption.toolTip = caption.stringValue
        preview.toolTip = available ? strings.t("Sample scaled to fit the preview", "示例会根据预览区域缩放")
                                    : strings.t("Showing the terminal default", "当前展示终端默认主题")
        apply.isEnabled = previewedTheme != nil && previewedTheme != current && available
        // A pending preview is the page's one primary action.
        apply.bezelColor = apply.isEnabled ? .controlAccentColor : nil
    }
}
