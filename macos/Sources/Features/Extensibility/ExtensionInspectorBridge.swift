import Foundation

/// Alias matching the design doc's `JSONValue` name for declarative action payloads.
typealias JSONValue = OMGControlJSON

// MARK: - Declarative InspectorNode (aligned with control-protocol schema)

enum InspectorNodeTextStyle: String, Codable, Equatable, Sendable {
    case body
    case caption
    case headline
    case monospaced
}

enum InspectorNodeTone: String, Codable, Equatable, Sendable {
    case `default`
    case secondary
    case accent
    case success
    case warning
    case error
}

enum InspectorNodeActionRole: String, Codable, Equatable, Sendable {
    case `default`
    case primary
    case destructive
}

struct InspectorDeclarativeField: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let label: String
    let value: String
    let monospaced: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case label
        case value
        case monospaced
    }

    init(id: String? = nil, label: String, value: String, monospaced: Bool = false) {
        self.id = id ?? label
        self.label = label
        self.value = value
        self.monospaced = monospaced
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let label = try container.decode(String.self, forKey: .label)
        self.label = label
        self.id = try container.decodeIfPresent(String.self, forKey: .id) ?? label
        self.value = try container.decode(String.self, forKey: .value)
        self.monospaced = try container.decodeIfPresent(Bool.self, forKey: .monospaced) ?? false
    }
}

struct InspectorDeclarativeRowAction: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let title: String
    let icon: String?
    let role: InspectorNodeActionRole?
    let payload: JSONValue?

    init(
        id: String,
        title: String,
        icon: String? = nil,
        role: InspectorNodeActionRole? = nil,
        payload: JSONValue? = nil
    ) {
        self.id = id
        self.title = title
        self.icon = icon
        self.role = role
        self.payload = payload
    }
}

struct InspectorDeclarativeListItem: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let title: String
    let subtitle: String?
    let icon: String?
    let badge: String?
    let action: String?
    let actions: [InspectorDeclarativeRowAction]?

    init(
        id: String,
        title: String,
        subtitle: String? = nil,
        icon: String? = nil,
        badge: String? = nil,
        action: String? = nil,
        actions: [InspectorDeclarativeRowAction]? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.icon = icon
        self.badge = badge
        self.action = action
        self.actions = actions
    }
}

enum InspectorNodeValidationError: Error, Equatable, Sendable {
    case nodeCountExceeded(limit: Int)
    case depthExceeded(limit: Int)
    case textLengthExceeded(limit: Int)
    case invalidProgress
}

/// Internally-tagged declarative UI tree (`"kind"` discriminator) shared between
/// `slot.inspector.update` and `InspectorPaneContent.declarative`.
indirect enum InspectorNode: Codable, Equatable, Sendable {
    static let maximumNodeCount = 512
    static let maximumDepth = 16
    static let maximumTextBytes = 16_384

    case section(title: String?, collapsible: Bool, collapsed: Bool, children: [InspectorNode])
    case text(text: String, style: InspectorNodeTextStyle?, tone: InspectorNodeTone?)
    case markdown(markdown: String)
    case fields(items: [InspectorDeclarativeField])
    case list(items: [InspectorDeclarativeListItem])
    case button(
        title: String,
        action: String,
        icon: String?,
        role: InspectorNodeActionRole?,
        disabled: Bool,
        payload: JSONValue?
    )
    case toggle(title: String, value: Bool, action: String, disabled: Bool)
    case progress(label: String?, value: Double?, total: Double?)
    case separator
    case empty(title: String, message: String?, icon: String?)

    private enum CodingKeys: String, CodingKey {
        case kind
        case title
        case collapsible
        case collapsed
        case children
        case text
        case style
        case tone
        case markdown
        case items
        case action
        case icon
        case role
        case disabled
        case payload
        case value
        case label
        case total
        case message
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "section":
            self = .section(
                title: try container.decodeIfPresent(String.self, forKey: .title),
                collapsible: try container.decodeIfPresent(Bool.self, forKey: .collapsible) ?? false,
                collapsed: try container.decodeIfPresent(Bool.self, forKey: .collapsed) ?? false,
                children: try container.decodeIfPresent([InspectorNode].self, forKey: .children) ?? []
            )
        case "text":
            self = .text(
                text: try container.decode(String.self, forKey: .text),
                style: try container.decodeIfPresent(InspectorNodeTextStyle.self, forKey: .style),
                tone: try container.decodeIfPresent(InspectorNodeTone.self, forKey: .tone)
            )
        case "markdown":
            self = .markdown(markdown: try container.decode(String.self, forKey: .markdown))
        case "fields":
            self = .fields(
                items: try container.decodeIfPresent([InspectorDeclarativeField].self, forKey: .items) ?? []
            )
        case "list":
            self = .list(
                items: try container.decodeIfPresent([InspectorDeclarativeListItem].self, forKey: .items) ?? []
            )
        case "button":
            self = .button(
                title: try container.decode(String.self, forKey: .title),
                action: try container.decode(String.self, forKey: .action),
                icon: try container.decodeIfPresent(String.self, forKey: .icon),
                role: try container.decodeIfPresent(InspectorNodeActionRole.self, forKey: .role),
                disabled: try container.decodeIfPresent(Bool.self, forKey: .disabled) ?? false,
                payload: try container.decodeIfPresent(JSONValue.self, forKey: .payload)
            )
        case "toggle":
            self = .toggle(
                title: try container.decode(String.self, forKey: .title),
                value: try container.decode(Bool.self, forKey: .value),
                action: try container.decode(String.self, forKey: .action),
                disabled: try container.decodeIfPresent(Bool.self, forKey: .disabled) ?? false
            )
        case "progress":
            self = .progress(
                label: try container.decodeIfPresent(String.self, forKey: .label),
                value: try container.decodeIfPresent(Double.self, forKey: .value),
                total: try container.decodeIfPresent(Double.self, forKey: .total)
            )
        case "separator":
            self = .separator
        case "empty":
            self = .empty(
                title: try container.decode(String.self, forKey: .title),
                message: try container.decodeIfPresent(String.self, forKey: .message),
                icon: try container.decodeIfPresent(String.self, forKey: .icon)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown InspectorNode kind `\(kind)`"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .section(let title, let collapsible, let collapsed, let children):
            try container.encode("section", forKey: .kind)
            try container.encodeIfPresent(title, forKey: .title)
            try container.encode(collapsible, forKey: .collapsible)
            try container.encode(collapsed, forKey: .collapsed)
            try container.encode(children, forKey: .children)
        case .text(let text, let style, let tone):
            try container.encode("text", forKey: .kind)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(style, forKey: .style)
            try container.encodeIfPresent(tone, forKey: .tone)
        case .markdown(let markdown):
            try container.encode("markdown", forKey: .kind)
            try container.encode(markdown, forKey: .markdown)
        case .fields(let items):
            try container.encode("fields", forKey: .kind)
            try container.encode(items, forKey: .items)
        case .list(let items):
            try container.encode("list", forKey: .kind)
            try container.encode(items, forKey: .items)
        case .button(let title, let action, let icon, let role, let disabled, let payload):
            try container.encode("button", forKey: .kind)
            try container.encode(title, forKey: .title)
            try container.encode(action, forKey: .action)
            try container.encodeIfPresent(icon, forKey: .icon)
            try container.encodeIfPresent(role, forKey: .role)
            try container.encode(disabled, forKey: .disabled)
            try container.encodeIfPresent(payload, forKey: .payload)
        case .toggle(let title, let value, let action, let disabled):
            try container.encode("toggle", forKey: .kind)
            try container.encode(title, forKey: .title)
            try container.encode(value, forKey: .value)
            try container.encode(action, forKey: .action)
            try container.encode(disabled, forKey: .disabled)
        case .progress(let label, let value, let total):
            try container.encode("progress", forKey: .kind)
            try container.encodeIfPresent(label, forKey: .label)
            try container.encodeIfPresent(value, forKey: .value)
            try container.encodeIfPresent(total, forKey: .total)
        case .separator:
            try container.encode("separator", forKey: .kind)
        case .empty(let title, let message, let icon):
            try container.encode("empty", forKey: .kind)
            try container.encode(title, forKey: .title)
            try container.encodeIfPresent(message, forKey: .message)
            try container.encodeIfPresent(icon, forKey: .icon)
        }
    }

    /// Validates node count (<= 512), nesting depth (<= 16), and text lengths (<= 16384 UTF-8 bytes).
    func validate() throws {
        var count = 0
        try validateRecursive(depth: 1, count: &count)
    }

    private func validateRecursive(depth: Int, count: inout Int) throws {
        guard depth <= Self.maximumDepth else {
            throw InspectorNodeValidationError.depthExceeded(limit: Self.maximumDepth)
        }
        count += 1
        guard count <= Self.maximumNodeCount else {
            throw InspectorNodeValidationError.nodeCountExceeded(limit: Self.maximumNodeCount)
        }

        switch self {
        case .section(let title, _, _, let children):
            try Self.checkText(title)
            for child in children {
                try child.validateRecursive(depth: depth + 1, count: &count)
            }
        case .text(let text, _, _):
            try Self.checkText(text)
        case .markdown(let markdown):
            try Self.checkText(markdown)
        case .fields(let items):
            count += items.count
            guard count <= Self.maximumNodeCount else {
                throw InspectorNodeValidationError.nodeCountExceeded(limit: Self.maximumNodeCount)
            }
            for field in items {
                try Self.checkText(field.id)
                try Self.checkText(field.label)
                try Self.checkText(field.value)
            }
        case .list(let items):
            count += items.count
            guard count <= Self.maximumNodeCount else {
                throw InspectorNodeValidationError.nodeCountExceeded(limit: Self.maximumNodeCount)
            }
            for item in items {
                try Self.checkText(item.id)
                try Self.checkText(item.title)
                try Self.checkText(item.subtitle)
                try Self.checkText(item.icon)
                try Self.checkText(item.badge)
                try Self.checkText(item.action)
                if let actions = item.actions {
                    for rowAction in actions {
                        try Self.checkText(rowAction.id)
                        try Self.checkText(rowAction.title)
                        try Self.checkText(rowAction.icon)
                    }
                }
            }
        case .button(let title, let action, let icon, _, _, _):
            try Self.checkText(title)
            try Self.checkText(action)
            try Self.checkText(icon)
        case .toggle(let title, _, let action, _):
            try Self.checkText(title)
            try Self.checkText(action)
        case .progress(let label, let value, let total):
            try Self.checkText(label)
            if let value, !value.isFinite || value < 0 {
                throw InspectorNodeValidationError.invalidProgress
            }
            if let total, !total.isFinite || total <= 0 {
                throw InspectorNodeValidationError.invalidProgress
            }
        case .separator:
            break
        case .empty(let title, let message, let icon):
            try Self.checkText(title)
            try Self.checkText(message)
            try Self.checkText(icon)
        }
    }

    private static func checkText(_ value: String?) throws {
        guard let value else { return }
        if value.utf8.count > maximumTextBytes {
            throw InspectorNodeValidationError.textLengthExceeded(limit: maximumTextBytes)
        }
    }
}

// MARK: - ExtensionInspectorBridge

/// Bridges `slot.inspector.register/unregister/update` into `InspectorRegistry`,
/// emits `slot.inspector.visibility` (`appeared`/`disappeared`) for lazy rendering,
/// and forwards `.plugin(actionID, itemID, payload)` actions back to the owning client.
@MainActor
final class ExtensionInspectorBridge {
    struct VisibilityEvent: Equatable, Sendable {
        let paneID: String
        let tabID: UUID
        let visible: Bool
        let context: InspectorPaneContext
    }

    struct ActionEvent: Equatable, Sendable {
        let paneID: String
        let tabID: UUID
        let action: String
        let itemID: String?
        let payload: JSONValue?
        let context: InspectorPaneContext
    }

    private let registry: InspectorRegistry
    let contentLeaseStore: ExtensionSlotLeaseStore<InspectorNode>
    private var paneOwners: [String: ExtensionSlotOwner] = [:]

    var onVisibilityChanged: ((ExtensionSlotOwner, VisibilityEvent) -> Void)?
    var onAction: ((ExtensionSlotOwner, ActionEvent) -> Void)?

    init(
        registry: InspectorRegistry,
        autoScheduleExpiry: Bool = true
    ) {
        self.registry = registry
        self.contentLeaseStore = ExtensionSlotLeaseStore(autoScheduleExpiry: autoScheduleExpiry)
        self.contentLeaseStore.onChange = { [weak self] changedKeys in
            self?.syncExpiredContent(changedKeys)
        }
    }

    // MARK: - Register / Unregister / Update

    func registerPane(
        owner: ExtensionSlotOwner,
        id: String,
        title: String,
        icon: String? = nil,
        preferredWidth: CGFloat? = nil,
        minimumWidth: CGFloat? = nil
    ) throws {
        let resolvedIcon = icon?.trimmingCharacters(in: .whitespacesAndNewlines)
        let symbol = (resolvedIcon?.isEmpty == false ? resolvedIcon : nil) ?? "puzzlepiece.extension"
        let clampedPreferred = min(
            max(preferredWidth ?? RightInspectorMetrics.defaultWidth, RightInspectorMetrics.minimumWidth),
            RightInspectorMetrics.maximumWidth
        )
        let clampedMinimum = min(
            max(minimumWidth ?? RightInspectorMetrics.minimumWidth, RightInspectorMetrics.minimumWidth),
            clampedPreferred
        )
        let descriptor = InspectorPaneDescriptor(
            id: id,
            title: title,
            systemImage: symbol,
            source: .plugin(owner.id),
            preferredWidth: clampedPreferred,
            minimumWidth: clampedMinimum
        )

        // Allow re-registration by the same owner (e.g., on config reload).
        if let existingOwner = paneOwners[id], existingOwner.id == owner.id {
            try? registry.unregisterPluginPane(id: id, pluginID: owner.id)
            paneOwners.removeValue(forKey: id)
        }

        try registry.registerPluginPane(
            descriptor,
            lifecycle: { [weak self] event in
                guard let self, let currentOwner = self.paneOwners[id] else { return }
                switch event {
                case .appeared(let context):
                    self.onVisibilityChanged?(
                        currentOwner,
                        VisibilityEvent(paneID: id, tabID: context.tabID, visible: true, context: context)
                    )
                case .disappeared(let context):
                    self.onVisibilityChanged?(
                        currentOwner,
                        VisibilityEvent(paneID: id, tabID: context.tabID, visible: false, context: context)
                    )
                }
            },
            action: { [weak self] paneAction in
                guard let self, let currentOwner = self.paneOwners[id] else { return }
                guard case .plugin(let actionID, let itemID, let payload) = paneAction.kind else { return }
                self.onAction?(
                    currentOwner,
                    ActionEvent(
                        paneID: id,
                        tabID: paneAction.context.tabID,
                        action: actionID,
                        itemID: itemID,
                        payload: payload,
                        context: paneAction.context
                    )
                )
            }
        )
        paneOwners[id] = owner
    }

    func unregisterPane(owner: ExtensionSlotOwner, id: String) throws {
        guard let existingOwner = paneOwners[id] else {
            throw InspectorRegistry.RegistryError.paneNotFound
        }
        guard existingOwner.id == owner.id else {
            throw InspectorRegistry.RegistryError.ownerMismatch
        }
        try registry.unregisterPluginPane(id: id, pluginID: owner.id)
        paneOwners.removeValue(forKey: id)
        revokeContentLeases(forPaneID: id)
    }

    func updateContent(
        owner: ExtensionSlotOwner,
        paneID: String,
        tabID: UUID?,
        content: InspectorNode,
        revision: UInt64,
        ttlMilliseconds: UInt64? = nil,
        now: Date = Date()
    ) throws {
        guard let existingOwner = paneOwners[paneID] else {
            throw InspectorRegistry.RegistryError.paneNotFound
        }
        guard existingOwner.id == owner.id else {
            throw InspectorRegistry.RegistryError.ownerMismatch
        }
        try content.validate()

        let leaseTarget = Self.contentLeaseTarget(paneID: paneID, tabID: tabID)
        _ = try contentLeaseStore.upsert(
            owner: owner,
            slot: .inspectorPane,
            target: leaseTarget,
            revision: revision,
            ttlMilliseconds: ttlMilliseconds,
            value: content,
            now: now
        )
        try registry.updatePluginContent(
            paneID: paneID,
            pluginID: owner.id,
            tabID: tabID,
            content: .declarative(content)
        )
    }

    // MARK: - Revocation & Expiry

    func revoke(connectionID: ObjectIdentifier) {
        let ownedPaneIDs = paneOwners.compactMap { paneID, owner in
            owner.connectionID == connectionID ? paneID : nil
        }
        _ = contentLeaseStore.revoke(connectionID: connectionID)
        for paneID in ownedPaneIDs {
            if let owner = paneOwners.removeValue(forKey: paneID) {
                try? registry.unregisterPluginPane(id: paneID, pluginID: owner.id)
            }
        }
    }

    func revoke(tabID: UUID) {
        let suffix = ":\(tabID.uuidString)"
        let matchingTargets = Set(
            contentLeaseStore.allLeases
                .map(\.key.target)
                .filter { $0.hasSuffix(suffix) }
        )
        for target in matchingTargets {
            _ = contentLeaseStore.revoke(target: target, slot: .inspectorPane)
        }
        registry.closeTab(tabID)
    }

    func pruneExpired(at date: Date = Date()) {
        _ = contentLeaseStore.pruneExpired(at: date)
    }

    func owner(forPaneID paneID: String) -> ExtensionSlotOwner? {
        paneOwners[paneID]
    }

    // MARK: - Helpers

    private static func contentLeaseTarget(paneID: String, tabID: UUID?) -> String {
        "\(paneID):\(tabID?.uuidString ?? "global")"
    }

    private static func parseContentLeaseTarget(_ target: String) -> (paneID: String, tabID: UUID?)? {
        guard let sep = target.lastIndex(of: ":") else { return nil }
        let paneID = String(target[..<sep])
        let tabToken = String(target[target.index(after: sep)...])
        if tabToken == "global" {
            return (paneID, nil)
        }
        return (paneID, UUID(uuidString: tabToken))
    }

    private func revokeContentLeases(forPaneID paneID: String) {
        let prefix = "\(paneID):"
        let matchingTargets = Set(
            contentLeaseStore.allLeases
                .map(\.key.target)
                .filter { $0.hasPrefix(prefix) }
        )
        for target in matchingTargets {
            _ = contentLeaseStore.revoke(target: target, slot: .inspectorPane)
        }
    }

    private func syncExpiredContent(_ changedKeys: [ExtensionSlotLeaseKey]) {
        for key in changedKeys where key.slot == .inspectorPane {
            guard contentLeaseStore.winningLease(slot: .inspectorPane, target: key.target) == nil,
                  let (paneID, tabID) = Self.parseContentLeaseTarget(key.target),
                  let owner = paneOwners[paneID],
                  let descriptor = registry.descriptor(id: paneID) else {
                continue
            }
            try? registry.updatePluginContent(
                paneID: paneID,
                pluginID: owner.id,
                tabID: tabID,
                content: .empty(title: descriptor.title, message: "Waiting for plugin data")
            )
        }
    }
}
