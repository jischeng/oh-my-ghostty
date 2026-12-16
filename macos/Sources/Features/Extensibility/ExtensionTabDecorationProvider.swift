import AppKit
import Combine
import Foundation

/// Declarative tab decoration submitted via `slot.tab.decorate`.
/// Enters independent accessory slots and never overwrites focused Surface
/// Agent logo, working ring, or right-hand status slot.
struct ExtensionTabDecoration: Equatable, Sendable {
    static let maximumIconLength = 128
    static let maximumBadgeLength = 32
    static let maximumSubtitleLength = 256
    static let maximumTooltipLength = 512

    let icon: String?
    let badge: String?
    let subtitle: String?
    let tooltip: String?

    init(
        icon: String? = nil,
        badge: String? = nil,
        subtitle: String? = nil,
        tooltip: String? = nil
    ) {
        self.icon = Self.sanitizeSymbolName(icon)
        self.badge = Self.sanitizeText(badge, maxLength: Self.maximumBadgeLength)
        self.subtitle = Self.sanitizeText(subtitle, maxLength: Self.maximumSubtitleLength)
        self.tooltip = Self.sanitizeText(tooltip, maxLength: Self.maximumTooltipLength)
    }

    var isEmpty: Bool {
        icon == nil && badge == nil && subtitle == nil && tooltip == nil
    }

    private static func sanitizeSymbolName(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maximumIconLength else { return nil }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_"))
        guard trimmed.unicodeScalars.allSatisfy(allowed.contains) else { return nil }
        return trimmed
    }

    private static func sanitizeText(_ raw: String?, maxLength: Int) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return String(trimmed.prefix(maxLength))
    }
}

/// Extension menu item registered via `slot.tab.menu`.
struct ExtensionTabMenuItem: Identifiable, Equatable, Sendable {
    static let maximumItemsPerOwner = 32
    static let maximumIDLength = 128
    static let maximumTitleLength = 128

    let id: String
    let title: String
    let action: String
    let icon: String?
    let args: OMGControlJSON?

    init(
        id: String,
        title: String,
        action: String,
        icon: String? = nil,
        args: OMGControlJSON? = nil
    ) {
        self.id = String(id.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maximumIDLength))
        self.title = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maximumTitleLength))
        self.action = action.trimmingCharacters(in: .whitespacesAndNewlines)
        self.icon = icon.flatMap { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_"))
            return trimmed.unicodeScalars.allSatisfy(allowed.contains) ? trimmed : nil
        }
        self.args = args
    }
}

/// Bridges `slot.tab.decorate`, `slot.tab.clear`, and `slot.tab.menu` into
/// Vertical Tabs (`CompositeGhosttyTabIconProvider`, `CompositeGhosttyTabMetadataProvider`,
/// and `NativeTabContextMenu`) backed by `ExtensionSlotLeaseStore`.
@MainActor
final class ExtensionTabDecorationProvider: GhosttyTabIconProviding, GhosttyTabMetadataProviding {
    static let shared = ExtensionTabDecorationProvider()
    static let tabPresentationDidChangeNotification = Notification.Name("GhosttyTabPresentationDidChange")
    static let globalMenuTarget = "global"

    let decorationStore: ExtensionSlotLeaseStore<ExtensionTabDecoration>
    let menuStore: ExtensionSlotLeaseStore<[ExtensionTabMenuItem]>

    /// Callback invoked when the user clicks an extension item in `NativeTabContextMenu`.
    var onMenuAction: ((ExtensionTabMenuItem, TerminalController) -> Void)?

    init(autoScheduleExpiry: Bool = true) {
        self.decorationStore = ExtensionSlotLeaseStore(autoScheduleExpiry: autoScheduleExpiry)
        self.menuStore = ExtensionSlotLeaseStore(autoScheduleExpiry: autoScheduleExpiry)
        self.decorationStore.onChange = { _ in
            NotificationCenter.default.post(name: Self.tabPresentationDidChangeNotification, object: nil)
        }
    }

    // MARK: - Decoration Mutations

    @discardableResult
    func decorate(
        owner: ExtensionSlotOwner,
        tabID: UUID,
        revision: UInt64,
        ttlMilliseconds: UInt64? = nil,
        decoration: ExtensionTabDecoration,
        now: Date = Date()
    ) throws -> ExtensionSlotLeaseStore<ExtensionTabDecoration>.Lease {
        try decorationStore.upsert(
            owner: owner,
            slot: .tabDecoration,
            target: tabID.uuidString,
            revision: revision,
            ttlMilliseconds: ttlMilliseconds,
            value: decoration,
            now: now
        )
    }

    /// Clears a specific tab decoration for `ownerID`, or all tab decorations for `ownerID` when `tabID == nil`.
    @discardableResult
    func clearDecoration(ownerID: String, tabID: UUID?) -> Bool {
        if let tabID {
            return (try? decorationStore.clear(
                ownerID: ownerID,
                slot: .tabDecoration,
                target: tabID.uuidString
            )) ?? false
        }
        return !decorationStore.revoke(ownerID: ownerID).isEmpty
    }

    // MARK: - Menu Mutations

    @discardableResult
    func setMenuItems(
        owner: ExtensionSlotOwner,
        items: [ExtensionTabMenuItem],
        now: Date = Date()
    ) throws -> ExtensionSlotLeaseStore<[ExtensionTabMenuItem]>.Lease {
        let bounded = Array(items.prefix(ExtensionTabMenuItem.maximumItemsPerOwner))
        return try menuStore.upsert(
            owner: owner,
            slot: .tabMenu,
            target: Self.globalMenuTarget,
            revision: nil,
            ttlMilliseconds: nil,
            value: bounded,
            now: now
        )
    }

    func menuItems(now: Date = Date()) -> [ExtensionTabMenuItem] {
        var result: [ExtensionTabMenuItem] = []
        var seen = Set<String>()
        for lease in menuStore.orderedLeases(slot: .tabMenu, target: Self.globalMenuTarget, now: now) {
            for item in lease.value {
                let dedupeKey = "\(lease.owner.id)::\(item.id)"
                if seen.insert(dedupeKey).inserted {
                    result.append(item)
                }
            }
        }
        return result
    }

    func invokeMenuAction(_ item: ExtensionTabMenuItem, tab: TerminalController) {
        onMenuAction?(item, tab)
    }

    // MARK: - Revocation & Expiry

    func revoke(connectionID: ObjectIdentifier) {
        _ = decorationStore.revoke(connectionID: connectionID)
        _ = menuStore.revoke(connectionID: connectionID)
    }

    func revoke(tabID: UUID) {
        _ = decorationStore.revoke(target: tabID.uuidString, slot: .tabDecoration)
    }

    func pruneExpired(at date: Date = Date()) {
        _ = decorationStore.pruneExpired(at: date)
        _ = menuStore.pruneExpired(at: date)
    }

    // MARK: - Querying Winning Decoration

    /// Returns the winning active decoration for `tabID` according to fixed arbitration order.
    func decoration(for tabID: UUID, now: Date = Date()) -> ExtensionTabDecoration? {
        decorationStore.winningLease(
            slot: .tabDecoration,
            target: tabID.uuidString,
            now: now
        )?.value
    }

    // MARK: - GhosttyTabIconProviding

    /// Never overwrites focused Surface Agent logo, working ring, or right-hand status slot.
    /// Returns a custom SF Symbol only when no Agent activity or Agent asset icon is active.
    nonisolated func icon(for context: GhosttyTabIconContext) -> GhosttyTabIcon? {
        MainActor.assumeIsolated {
            // Guard 1: Active Agent state (working ring, right-hand status, or Agent activity) always wins.
            guard context.activity == nil else { return nil }
            // Guard 2: Focused Surface Agent logo (bundled asset or image) is never overwritten.
            if case .asset = context.defaultIcon { return nil }
            if case .image = context.defaultIcon { return nil }
            guard let symbol = decoration(for: context.tabID)?.icon else { return nil }
            return .systemSymbol(symbol)
        }
    }

    // MARK: - GhosttyTabMetadataProviding

    /// Contributes optional extension custom group metadata without touching `agent`, `project`, or `workspace`.
    nonisolated func metadata(for context: GhosttyTabMetadataContext) -> GhosttyTabMetadata? {
        MainActor.assumeIsolated {
            guard let decoration = decoration(for: context.tabID),
                  let badge = decoration.badge else {
                return nil
            }
            let icon: GhosttyTabIcon = decoration.icon.map { .systemSymbol($0) }
                ?? .systemSymbol("puzzlepiece.extension")
            return GhosttyTabMetadata(
                project: nil,
                agent: nil,
                workspace: nil,
                customGroup: GhosttyTabGroupIdentity(
                    id: "extension:\(badge)",
                    title: badge,
                    icon: icon
                )
            )
        }
    }
}
