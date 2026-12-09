import AppKit
import SwiftUI

// MARK: - Pane Overlay Model (Option A: Generalized Overlay on Base Terminal Leaves)

/// Declarative content hosted as an overlay on top of a Base terminal leaf
/// (`SurfaceView.id`) without modifying upstream `SplitTree<Ghostty.SurfaceView>`.
enum PaneOverlayContent: Codable, Equatable, Sendable {
    case editor(path: String?, line: Int?)
    case viewer(path: String?)
    case widget(node: InspectorNode, onAction: String?)

    var flavor: OMGBlockFlavor {
        switch self {
        case .editor: .editor
        case .viewer: .viewer
        case .widget: .widget
        }
    }

    var documentPath: String? {
        switch self {
        case .editor(let path, _), .viewer(let path):
            path
        case .widget:
            nil
        }
    }

    var documentLine: Int? {
        switch self {
        case .editor(_, let line):
            line
        case .viewer, .widget:
            nil
        }
    }

    var widgetNode: InspectorNode? {
        switch self {
        case .widget(let node, _):
            node
        case .editor, .viewer:
            nil
        }
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case path
        case line
        case node
        case onAction = "on_action"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "editor", OMGBlockFlavor.editor.rawValue:
            let path = try container.decodeIfPresent(String.self, forKey: .path)
            let line = try container.decodeIfPresent(Int.self, forKey: .line)
            self = .editor(path: path, line: line)
        case "viewer", OMGBlockFlavor.viewer.rawValue:
            let path = try container.decodeIfPresent(String.self, forKey: .path)
            self = .viewer(path: path)
        case "widget", OMGBlockFlavor.widget.rawValue:
            let node = try container.decode(InspectorNode.self, forKey: .node)
            let onAction = try container.decodeIfPresent(String.self, forKey: .onAction)
            self = .widget(node: node, onAction: onAction)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown PaneOverlayContent kind `\(kind)`"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .editor(let path, let line):
            try container.encode("editor", forKey: .kind)
            try container.encodeIfPresent(path, forKey: .path)
            try container.encodeIfPresent(line, forKey: .line)
        case .viewer(let path):
            try container.encode("viewer", forKey: .kind)
            try container.encodeIfPresent(path, forKey: .path)
        case .widget(let node, let onAction):
            try container.encode("widget", forKey: .kind)
            try container.encode(node, forKey: .node)
            try container.encodeIfPresent(onAction, forKey: .onAction)
        }
    }
}

/// A single overlay Block attached above a Base terminal leaf.
struct PaneOverlayItem: Codable, Equatable, Identifiable, Sendable {
    var id: UUID
    var label: String?
    var owner: String?
    var content: PaneOverlayContent

    init(
        id: UUID = UUID(),
        label: String? = nil,
        owner: String? = nil,
        content: PaneOverlayContent
    ) {
        self.id = id
        self.label = label
        self.owner = owner
        self.content = content
    }

    var flavor: OMGBlockFlavor { content.flavor }
}

/// Per-pane deck state tracking overlays and which overlay (if any) currently covers
/// the underlying terminal. When `activeOverlayID == nil`, the terminal is uncovered.
struct PaneDeckEntry: Equatable, Sendable {
    var paneID: UUID
    var tabID: UUID?
    var overlays: [PaneOverlayItem] = []
    var activeOverlayID: UUID?

    var activeOverlay: PaneOverlayItem? {
        guard let activeOverlayID else { return nil }
        return overlays.first { $0.id == activeOverlayID }
    }

    var isCovered: Bool {
        activeOverlay != nil
    }
}

struct PaneOverlayLookup: Equatable, Sendable {
    let paneID: UUID
    let tabID: UUID?
    let item: PaneOverlayItem
    let isActive: Bool
}

// MARK: - Sidecar Persistence Model (for TerminalWorkspaceSessionState)

/// Value-only sidecar descriptor written to `TerminalWorkspaceSessionState` for
/// Base `PaneContentDeck` overlays. Keeps `SplitTree` encoding version unchanged (`1`).
struct PaneContentDeckPersistedEntry: Codable, Equatable, Sendable {
    var paneID: String
    var activeOverlayID: String?
    var overlays: [PaneOverlayItem]

    enum CodingKeys: String, CodingKey {
        case paneID = "pane_id"
        case activeOverlayID = "active_overlay_id"
        case overlays
    }

    init(paneID: String, activeOverlayID: String? = nil, overlays: [PaneOverlayItem]) {
        self.paneID = paneID
        self.activeOverlayID = activeOverlayID
        self.overlays = overlays
    }

    init(from entry: PaneDeckEntry) {
        self.paneID = entry.paneID.uuidString
        self.activeOverlayID = entry.activeOverlayID?.uuidString
        self.overlays = entry.overlays
    }

    mutating func prepareRuntimeQuit(_ replacements: [UUID: SessionRuntimeQuitReplacement]) {
        if let id = UUID(uuidString: paneID), let replacement = replacements[id] {
            paneID = replacement.pane.uuidString
        }
    }

    mutating func remapPaneIDs(using mapping: [String: String]) {
        if let remapped = mapping[paneID] {
            paneID = remapped
        }
    }
}

// MARK: - PaneContentDeckStore

/// Generalized per-`paneID` (`SurfaceView.id`) overlay content deck store (Section 12.2).
///
/// Supports `.editor`, `.viewer`, and `.widget(InspectorNode)` overlays on Base
/// terminal leaves. The user can always reveal/uncover back to the underlying terminal.
@MainActor
final class PaneContentDeckStore: ObservableObject {
    static let shared = PaneContentDeckStore()

    @Published private(set) var entries: [UUID: PaneDeckEntry] = [:]

    /// Optional callbacks for control-plane `block.created` / `block.closed` events
    /// and widget action dispatch.
    var onBlockCreated: ((PaneOverlayItem, UUID, UUID?) -> Void)?
    var onBlockClosed: ((PaneOverlayItem, UUID, UUID?) -> Void)?
    var onWidgetAction: ((_ paneID: UUID, _ blockID: UUID, _ action: String, _ itemID: String?, _ payload: JSONValue?) -> Void)?

    init() {}

    /// Attaches an overlay item to a Base terminal leaf (`paneID`).
    /// Validates `InspectorNode` payloads for `.widget` overlays.
    @discardableResult
    func attach(
        _ item: PaneOverlayItem,
        to paneID: UUID,
        tabID: UUID? = nil,
        activate: Bool = true
    ) throws -> PaneOverlayItem {
        if case .widget(let node, _) = item.content {
            try node.validate()
        }

        var entry = entries[paneID] ?? PaneDeckEntry(paneID: paneID, tabID: tabID)
        if let tabID {
            entry.tabID = tabID
        }
        let isReplacement: Bool
        if let existingIndex = entry.overlays.firstIndex(where: { $0.id == item.id }) {
            entry.overlays[existingIndex] = item
            isReplacement = true
        } else {
            entry.overlays.append(item)
            isReplacement = false
        }
        if activate {
            entry.activeOverlayID = item.id
        }
        entries[paneID] = entry

        if !isReplacement {
            onBlockCreated?(item, paneID, entry.tabID)
        }
        return item
    }

    /// Updates the declarative `InspectorNode` content of an existing `.widget` overlay.
    @discardableResult
    func updateWidget(blockID: UUID, node: InspectorNode, label: String? = nil) throws -> PaneOverlayItem {
        try node.validate()
        for (paneID, var entry) in entries {
            guard let idx = entry.overlays.firstIndex(where: { $0.id == blockID }) else { continue }
            guard case .widget(_, let onAction) = entry.overlays[idx].content else {
                throw OMGControlError.invalidParams("Block `\(blockID.uuidString)` is not an omg.widget overlay")
            }
            entry.overlays[idx].content = .widget(node: node, onAction: onAction)
            if let label {
                entry.overlays[idx].label = label
            }
            let updated = entry.overlays[idx]
            entries[paneID] = entry
            return updated
        }
        throw OMGControlError.notFound("Widget block `\(blockID.uuidString)` not found in PaneContentDeck")
    }

    /// Selects a specific overlay (`overlayID != nil`) or uncovers back to the underlying terminal (`overlayID == nil`).
    func select(overlayID: UUID?, for paneID: UUID) {
        guard var entry = entries[paneID] else { return }
        if let overlayID {
            guard entry.overlays.contains(where: { $0.id == overlayID }) else { return }
            entry.activeOverlayID = overlayID
        } else {
            entry.activeOverlayID = nil
        }
        entries[paneID] = entry
    }

    /// Uncovers the underlying terminal for `paneID` without closing attached overlays.
    func uncover(paneID: UUID) {
        select(overlayID: nil, for: paneID)
    }

    /// Reveals a previously attached overlay on `paneID`.
    func reveal(overlayID: UUID, for paneID: UUID) {
        select(overlayID: overlayID, for: paneID)
    }

    /// Removes a specific overlay block by ID (optionally scoped to `paneID`).
    @discardableResult
    func remove(overlayID: UUID, from paneID: UUID? = nil) -> PaneOverlayItem? {
        let candidatePaneIDs: [UUID] = paneID.map { [$0] } ?? Array(entries.keys)
        for targetPaneID in candidatePaneIDs {
            guard var entry = entries[targetPaneID],
                  let idx = entry.overlays.firstIndex(where: { $0.id == overlayID }) else {
                continue
            }
            let removed = entry.overlays.remove(at: idx)
            if entry.activeOverlayID == overlayID {
                entry.activeOverlayID = entry.overlays.last?.id
            }
            if entry.overlays.isEmpty {
                entries.removeValue(forKey: targetPaneID)
            } else {
                entries[targetPaneID] = entry
            }
            onBlockClosed?(removed, targetPaneID, entry.tabID)
            return removed
        }
        return nil
    }

    /// Removes all overlays for `paneID` (e.g. when the underlying terminal leaf closes).
    func removeAll(for paneID: UUID) {
        guard let removedEntry = entries.removeValue(forKey: paneID) else { return }
        for item in removedEntry.overlays {
            onBlockClosed?(item, paneID, removedEntry.tabID)
        }
    }

    func overlays(for paneID: UUID) -> [PaneOverlayItem] {
        entries[paneID]?.overlays ?? []
    }

    func activeOverlay(for paneID: UUID) -> PaneOverlayItem? {
        entries[paneID]?.activeOverlay
    }

    func isCovered(paneID: UUID) -> Bool {
        entries[paneID]?.isCovered ?? false
    }

    func lookup(blockID: UUID) -> PaneOverlayLookup? {
        for (paneID, entry) in entries {
            if let item = entry.overlays.first(where: { $0.id == blockID }) {
                return PaneOverlayLookup(
                    paneID: paneID,
                    tabID: entry.tabID,
                    item: item,
                    isActive: entry.activeOverlayID == item.id
                )
            }
        }
        return nil
    }

    func allOverlays(forTabID tabID: UUID? = nil) -> [PaneOverlayLookup] {
        var result: [PaneOverlayLookup] = []
        for (paneID, entry) in entries {
            if let tabID, entry.tabID != tabID { continue }
            for item in entry.overlays {
                result.append(PaneOverlayLookup(
                    paneID: paneID,
                    tabID: entry.tabID,
                    item: item,
                    isActive: entry.activeOverlayID == item.id
                ))
            }
        }
        return result
    }

    // MARK: - Sidecar Persistence

    func persistedDescriptors(forPaneIDs paneIDs: [UUID]) -> [PaneContentDeckPersistedEntry] {
        paneIDs.compactMap { paneID in
            guard let entry = entries[paneID], !entry.overlays.isEmpty else { return nil }
            return PaneContentDeckPersistedEntry(from: entry)
        }
    }

    func restorePersistedDescriptors(_ descriptors: [PaneContentDeckPersistedEntry], tabID: UUID? = nil) {
        for descriptor in descriptors {
            guard let paneID = UUID(uuidString: descriptor.paneID),
                  !descriptor.overlays.isEmpty else {
                continue
            }
            let activeID = descriptor.activeOverlayID.flatMap(UUID.init(uuidString:))
            let validActiveID = activeID.flatMap { id in
                descriptor.overlays.contains(where: { $0.id == id }) ? id : nil
            }
            entries[paneID] = PaneDeckEntry(
                paneID: paneID,
                tabID: tabID,
                overlays: descriptor.overlays,
                activeOverlayID: validActiveID
            )
        }
    }
}

// MARK: - Generalized AppKit Deck Controller

/// Generalized content key for `PaneContentDeckController`.
enum PaneContentDeckKey: Hashable {
    case terminal
    case editor
    case overlay(UUID)
}

struct PaneContentDeckItem {
    let id: PaneContentDeckKey
    let content: AnyView
}

/// AppKit deck controller using native hiding (`NSView.isHidden`) so the underlying
/// terminal leaf remains mounted and alive while `.editor`, `.viewer`, or `.widget`
/// overlays cover it.
@MainActor
final class PaneContentDeckController: NSViewController {
    private(set) var hosts: [PaneContentDeckKey: NSHostingView<AnyView>] = [:]
    private(set) var selectedID: PaneContentDeckKey?

    override func loadView() {
        view = NSView()
        view.wantsLayer = true
        view.layer?.masksToBounds = true
    }

    func update(
        items: [PaneContentDeckItem],
        selectedID: PaneContentDeckKey,
        didSelect: (PaneContentDeckKey) -> Void = { _ in }
    ) {
        _ = view
        let available = Set(items.map(\.id))
        for key in hosts.keys where !available.contains(key) {
            if let host = hosts.removeValue(forKey: key) {
                relinquishFocus(in: host)
                host.removeFromSuperview()
            }
        }
        for item in items {
            if let host = hosts[item.id] {
                host.rootView = item.content
            } else if item.id == selectedID || item.id == .terminal {
                let host = NSHostingView(rootView: item.content)
                host.sizingOptions = []
                host.frame = view.bounds
                host.autoresizingMask = [.width, .height]
                view.addSubview(host)
                hosts[item.id] = host
            }
        }
        for (id, host) in hosts {
            if id != selectedID { relinquishFocus(in: host) }
            host.isHidden = id != selectedID
        }
        let changed = self.selectedID != nil && self.selectedID != selectedID
        self.selectedID = selectedID
        if changed { didSelect(selectedID) }
    }

    private func relinquishFocus(in host: NSView) {
        if let responder = view.window?.firstResponder as? NSView, responder.isDescendant(of: host) {
            view.window?.makeFirstResponder(nil)
        }
    }
}

struct NativePaneContentDeck: NSViewControllerRepresentable {
    let items: [PaneContentDeckItem]
    let selectedID: PaneContentDeckKey
    var didSelect: (PaneContentDeckKey) -> Void = { _ in }

    func makeNSViewController(context: Context) -> PaneContentDeckController {
        PaneContentDeckController()
    }

    func updateNSViewController(_ controller: PaneContentDeckController, context: Context) {
        controller.update(
            items: items.map {
                PaneContentDeckItem(id: $0.id, content: AnyView($0.content.environment(\.self, context.environment)))
            },
            selectedID: selectedID,
            didSelect: didSelect
        )
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        nsViewController: PaneContentDeckController,
        context: Context
    ) -> CGSize? {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
    }
}

// MARK: - SwiftUI PaneContentDeckHost (Base Leaf Host)

/// Generalized Base-leaf overlay host wrapping `EditorPaneContainer` (as the first
/// consumer) plus any `.viewer` / `.widget` overlays registered in `PaneContentDeckStore`.
struct PaneContentDeckHost<Terminal: View>: View {
    @ObservedObject private var deckStore = PaneContentDeckStore.shared
    let surfaceView: Ghostty.SurfaceView
    @ViewBuilder var terminal: () -> Terminal

    private var activeOverlay: PaneOverlayItem? {
        deckStore.activeOverlay(for: surfaceView.id)
    }

    private var allOverlays: [PaneOverlayItem] {
        deckStore.overlays(for: surfaceView.id)
    }

    var body: some View {
        let baseItems = makeDeckItems()
        let selectedKey: PaneContentDeckKey = activeOverlay.map { .overlay($0.id) } ?? .terminal

        NativePaneContentDeck(items: baseItems, selectedID: selectedKey) { selected in
            if selected == .terminal, surfaceView.window?.isKeyWindow == true {
                Ghostty.moveFocus(to: surfaceView)
            }
        }
    }

    private func makeDeckItems() -> [PaneContentDeckItem] {
        var items: [PaneContentDeckItem] = [
            PaneContentDeckItem(
                id: .terminal,
                content: AnyView(
                    EditorPaneContainer(surfaceView: surfaceView, terminal: terminal)
                        .overlay(alignment: .topTrailing) {
                            if activeOverlay == nil, let firstOverlay = allOverlays.first {
                                Button {
                                    deckStore.reveal(overlayID: firstOverlay.id, for: surfaceView.id)
                                } label: {
                                    Label(
                                        firstOverlay.label ?? overlayDefaultTitle(for: firstOverlay.flavor),
                                        systemImage: overlaySystemImage(for: firstOverlay.flavor)
                                    )
                                    .font(.caption)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .padding(.top, 6)
                                .padding(.trailing, 8)
                                .accessibilityIdentifier("pane.deck.reveal.pill")
                            }
                        }
                )
            ),
        ]

        for overlay in allOverlays {
            items.append(PaneContentDeckItem(
                id: .overlay(overlay.id),
                content: AnyView(
                    PaneOverlayContainerView(
                        paneID: surfaceView.id,
                        overlay: overlay,
                        onUncover: { deckStore.uncover(paneID: surfaceView.id) },
                        onClose: { _ = deckStore.remove(overlayID: overlay.id, from: surfaceView.id) },
                        onWidgetAction: { action, itemID, payload in
                            deckStore.onWidgetAction?(surfaceView.id, overlay.id, action, itemID, payload)
                        }
                    )
                )
            ))
        }
        return items
    }

    private func overlayDefaultTitle(for flavor: OMGBlockFlavor) -> String {
        switch flavor {
        case .editor: "Editor"
        case .viewer: "Viewer"
        case .widget: "Widget"
        case .terminal: "Terminal"
        }
    }

    private func overlaySystemImage(for flavor: OMGBlockFlavor) -> String {
        switch flavor {
        case .editor: "doc.text"
        case .viewer: "eye"
        case .widget: "square.grid.2x2"
        case .terminal: "terminal"
        }
    }
}

private struct PaneOverlayContainerView: View {
    let paneID: UUID
    let overlay: PaneOverlayItem
    let onUncover: () -> Void
    let onClose: () -> Void
    let onWidgetAction: (String, String?, JSONValue?) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(overlay.label ?? defaultTitle)
                    .font(.headline)
                    .lineLimit(1)
                Spacer()
                Button("Terminal") {
                    onUncover()
                }
                .buttonStyle(.borderless)
                .controlSize(.small)
                .help("Uncover underlying terminal")
                .accessibilityIdentifier("pane.deck.uncover.button")

                Button {
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.borderless)
                .controlSize(.small)
                .help("Close overlay")
                .accessibilityIdentifier("pane.deck.close.button")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.03))

            Divider()

            overlayBody
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var defaultTitle: String {
        switch overlay.content {
        case .editor(let path, _):
            path.map { ($0 as NSString).lastPathComponent } ?? "Editor"
        case .viewer(let path):
            path.map { ($0 as NSString).lastPathComponent } ?? "Viewer"
        case .widget:
            "Widget"
        }
    }

    @ViewBuilder
    private var overlayBody: some View {
        switch overlay.content {
        case .widget(let node, _):
            ScrollView {
                InspectorDeclarativeNodeView(node: node, perform: onWidgetAction)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            }
        case .viewer(let path):
            VStack(alignment: .leading, spacing: 8) {
                Text(path ?? "No file selected")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                Spacer()
            }
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        case .editor(let path, let line):
            VStack(alignment: .leading, spacing: 8) {
                Text(path ?? "No file selected")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                if let line {
                    Text("Line \(line)")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
                Spacer()
            }
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}
