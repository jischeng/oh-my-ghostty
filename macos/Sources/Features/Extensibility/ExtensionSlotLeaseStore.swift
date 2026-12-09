import Combine
import Foundation

/// Logical slot category owned by Phase 3 extension slots.
enum ExtensionSlotKind: String, Hashable, Codable, Sendable {
    case inspectorPane = "inspector.pane"
    case tabDecoration = "tab.decoration"
    case tabMenu = "tab.menu"
    case status = "status"
}

/// Fixed arbitration priority order for extension slot leases
/// (`docs/omg-extensibility-design.md` Section 9.1):
/// `userManual` > `agentState` > `userLua` > `plugin(installOrder)` (smaller index wins).
/// Never last-writer-wins.
enum ExtensionSlotOwnerTier: Equatable, Hashable, Comparable, Sendable {
    case userManual
    case agentState
    case userLua
    case plugin(installOrder: Int)

    private var rank: Int {
        switch self {
        case .userManual: 0
        case .agentState: 1
        case .userLua: 2
        case .plugin: 3
        }
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        if lhs.rank != rhs.rank {
            return lhs.rank < rhs.rank
        }
        if case .plugin(let lhsOrder) = lhs, case .plugin(let rhsOrder) = rhs {
            return lhsOrder < rhsOrder
        }
        return false
    }
}

/// Identifies the owner of a slot lease, including its fixed arbitration tier
/// and optional control-plane connection identity for disconnect revocation.
struct ExtensionSlotOwner: Equatable, Hashable, Sendable {
    let id: String
    let tier: ExtensionSlotOwnerTier
    let connectionID: ObjectIdentifier?

    init(
        id: String,
        tier: ExtensionSlotOwnerTier,
        connectionID: ObjectIdentifier? = nil
    ) {
        self.id = id
        self.tier = tier
        self.connectionID = connectionID
    }

    static func from(
        principal: OMGControlPrincipal,
        connectionID: ObjectIdentifier? = nil,
        pluginInstallOrder: (String) -> Int = { _ in Int.max }
    ) -> Self {
        switch principal {
        case .user:
            return .init(id: "user", tier: .userLua, connectionID: connectionID)
        case .plugin(let pluginID):
            return .init(
                id: "plugin:\(pluginID)",
                tier: .plugin(installOrder: pluginInstallOrder(pluginID)),
                connectionID: connectionID
            )
        }
    }

    /// Sanitizes owner identifier into a safe token for virtual Agent context IDs (`omg-lua-<owner>`).
    var sanitizedToken: String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_"))
        let mapped = id.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let result = String(mapped).trimmingCharacters(in: .whitespacesAndNewlines)
        return result.isEmpty ? "unknown" : String(result.prefix(64))
    }
}

/// Composite lease key `(owner, slot, target)`.
struct ExtensionSlotLeaseKey: Hashable, Sendable {
    let ownerID: String
    let slot: ExtensionSlotKind
    let target: String
}

/// Error returned when a lease mutation violates monotonicity or validation rules.
enum ExtensionSlotLeaseError: Error, Equatable, Sendable {
    case staleRevision(expectedGreaterThan: UInt64, received: UInt64)
    case invalidTTL(UInt64)
}

/// Generic lease store keyed by `(owner, slot, target)` with:
/// - monotonic per-key revision enforcement,
/// - optional TTL auto-expiry,
/// - revocation on disconnect, target close, or explicit clear,
/// - fixed deterministic arbitration order (never last-writer-wins).
@MainActor
final class ExtensionSlotLeaseStore<Value: Equatable & Sendable>: ObservableObject {
    struct Lease: Equatable, Sendable {
        let key: ExtensionSlotLeaseKey
        let owner: ExtensionSlotOwner
        let revision: UInt64
        let value: Value
        let expiresAt: Date?
    }

    /// Maximum allowed TTL (24 hours, matching `TabActivityStore.maximumTTLMilliseconds`).
    static var maximumTTLMilliseconds: UInt64 { 86_400_000 }

    @Published private(set) var version: UInt64 = 0

    private var leases: [ExtensionSlotLeaseKey: Lease] = [:]
    private var lastRevisions: [ExtensionSlotLeaseKey: UInt64] = [:]
    private var expirationWorkItems: [ExtensionSlotLeaseKey: DispatchWorkItem] = [:]
    private let autoScheduleExpiry: Bool

    /// Invoked on MainActor whenever leases are inserted, updated, cleared, revoked, or expired.
    var onChange: (([ExtensionSlotLeaseKey]) -> Void)?

    init(autoScheduleExpiry: Bool = true) {
        self.autoScheduleExpiry = autoScheduleExpiry
    }

    var count: Int { leases.count }

    var allLeases: [Lease] {
        Array(leases.values)
    }

    func lease(for key: ExtensionSlotLeaseKey, now: Date = Date()) -> Lease? {
        guard let existing = leases[key] else { return nil }
        if let expiresAt = existing.expiresAt, expiresAt <= now {
            return nil
        }
        return existing
    }

    /// Inserts or updates a lease for `(owner, slot, target)`.
    /// If `revision` is `nil`, the store assigns `lastRevision + 1`.
    /// If `revision` is provided, it must be strictly greater than `lastRevision`.
    @discardableResult
    func upsert(
        owner: ExtensionSlotOwner,
        slot: ExtensionSlotKind,
        target: String,
        revision: UInt64? = nil,
        ttlMilliseconds: UInt64? = nil,
        value: Value,
        now: Date = Date()
    ) throws -> Lease {
        if let ttl = ttlMilliseconds, ttl == 0 || ttl > Self.maximumTTLMilliseconds {
            throw ExtensionSlotLeaseError.invalidTTL(ttl)
        }

        let key = ExtensionSlotLeaseKey(ownerID: owner.id, slot: slot, target: target)
        let previousRevision = lastRevisions[key] ?? 0
        let resolvedRevision: UInt64
        if let revision {
            guard revision > previousRevision else {
                throw ExtensionSlotLeaseError.staleRevision(
                    expectedGreaterThan: previousRevision,
                    received: revision
                )
            }
            resolvedRevision = revision
        } else {
            resolvedRevision = previousRevision &+ 1
        }

        let expiresAt = ttlMilliseconds.map {
            now.addingTimeInterval(TimeInterval($0) / 1_000)
        }
        let lease = Lease(
            key: key,
            owner: owner,
            revision: resolvedRevision,
            value: value,
            expiresAt: expiresAt
        )
        lastRevisions[key] = resolvedRevision
        leases[key] = lease
        scheduleExpiration(for: key, lease: lease, now: now)
        notifyChanged([key])
        return lease
    }

    /// Explicitly clears a lease for `(ownerID, slot, target)`.
    @discardableResult
    func clear(
        ownerID: String,
        slot: ExtensionSlotKind,
        target: String,
        revision: UInt64? = nil
    ) throws -> Bool {
        let key = ExtensionSlotLeaseKey(ownerID: ownerID, slot: slot, target: target)
        let previousRevision = lastRevisions[key] ?? 0
        if let revision {
            guard revision > previousRevision else {
                throw ExtensionSlotLeaseError.staleRevision(
                    expectedGreaterThan: previousRevision,
                    received: revision
                )
            }
            lastRevisions[key] = revision
        }
        guard removeLease(for: key) else { return false }
        notifyChanged([key])
        return true
    }

    /// Revokes all leases owned by `connectionID` (e.g. on socket disconnect).
    @discardableResult
    func revoke(connectionID: ObjectIdentifier) -> [ExtensionSlotLeaseKey] {
        let removedKeys = leases.compactMap { key, lease in
            lease.owner.connectionID == connectionID ? key : nil
        }
        for key in removedKeys {
            _ = removeLease(for: key)
            lastRevisions.removeValue(forKey: key)
        }
        if !removedKeys.isEmpty {
            notifyChanged(removedKeys)
        }
        return removedKeys
    }

    /// Revokes all leases owned by `ownerID`.
    @discardableResult
    func revoke(ownerID: String) -> [ExtensionSlotLeaseKey] {
        let removedKeys = leases.keys.filter { $0.ownerID == ownerID }
        for key in removedKeys {
            _ = removeLease(for: key)
        }
        lastRevisions = lastRevisions.filter { $0.key.ownerID != ownerID }
        if !removedKeys.isEmpty {
            notifyChanged(removedKeys)
        }
        return removedKeys
    }

    /// Revokes all leases targeting `target` (e.g. on tab or pane close).
    @discardableResult
    func revoke(target: String, slot: ExtensionSlotKind? = nil) -> [ExtensionSlotLeaseKey] {
        let removedKeys = leases.keys.filter { key in
            key.target == target && (slot == nil || key.slot == slot)
        }
        for key in removedKeys {
            _ = removeLease(for: key)
        }
        lastRevisions = lastRevisions.filter { key, _ in
            !(key.target == target && (slot == nil || key.slot == slot))
        }
        if !removedKeys.isEmpty {
            notifyChanged(removedKeys)
        }
        return removedKeys
    }

    /// Removes all leases whose `expiresAt <= date`.
    @discardableResult
    func pruneExpired(at date: Date = Date()) -> [ExtensionSlotLeaseKey] {
        let expiredKeys = leases.compactMap { key, lease -> ExtensionSlotLeaseKey? in
            guard let expiresAt = lease.expiresAt, expiresAt <= date else { return nil }
            return key
        }
        guard !expiredKeys.isEmpty else { return [] }
        for key in expiredKeys {
            _ = removeLease(for: key)
        }
        notifyChanged(expiredKeys)
        return expiredKeys
    }

    /// Returns all active (non-expired) leases for `(slot, target)` ordered by
    /// fixed arbitration priority (`userManual` > `agentState` > `userLua` > `plugin(installOrder)`).
    func orderedLeases(
        slot: ExtensionSlotKind,
        target: String,
        now: Date = Date()
    ) -> [Lease] {
        leases.values
            .filter { lease in
                guard lease.key.slot == slot, lease.key.target == target else { return false }
                if let expiresAt = lease.expiresAt, expiresAt <= now { return false }
                return true
            }
            .sorted { lhs, rhs in
                if lhs.owner.tier != rhs.owner.tier {
                    return lhs.owner.tier < rhs.owner.tier
                }
                return lhs.owner.id < rhs.owner.id
            }
    }

    /// Returns the single highest-priority active lease for `(slot, target)`.
    func winningLease(
        slot: ExtensionSlotKind,
        target: String,
        now: Date = Date()
    ) -> Lease? {
        orderedLeases(slot: slot, target: target, now: now).first
    }

    /// Returns all active leases for a given `slot` across all targets, sorted by arbitration order.
    func orderedLeases(
        slot: ExtensionSlotKind,
        now: Date = Date()
    ) -> [Lease] {
        leases.values
            .filter { lease in
                guard lease.key.slot == slot else { return false }
                if let expiresAt = lease.expiresAt, expiresAt <= now { return false }
                return true
            }
            .sorted { lhs, rhs in
                if lhs.owner.tier != rhs.owner.tier {
                    return lhs.owner.tier < rhs.owner.tier
                }
                if lhs.owner.id != rhs.owner.id {
                    return lhs.owner.id < rhs.owner.id
                }
                return lhs.key.target < rhs.key.target
            }
    }

    private func scheduleExpiration(for key: ExtensionSlotLeaseKey, lease: Lease, now: Date) {
        expirationWorkItems.removeValue(forKey: key)?.cancel()
        guard autoScheduleExpiry, let expiresAt = lease.expiresAt else { return }

        let delay = max(0, expiresAt.timeIntervalSince(now))
        let workItem = DispatchWorkItem { [weak self] in
            guard let self, self.leases[key] == lease else { return }
            _ = self.pruneExpired(at: Date())
        }
        expirationWorkItems[key] = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
    }

    private func removeLease(for key: ExtensionSlotLeaseKey) -> Bool {
        expirationWorkItems.removeValue(forKey: key)?.cancel()
        return leases.removeValue(forKey: key) != nil
    }

    private func notifyChanged(_ keys: [ExtensionSlotLeaseKey]) {
        version &+= 1
        onChange?(keys)
    }
}
