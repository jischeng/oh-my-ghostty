import Foundation

/// Payload stored per `(owner, .status, paneID)` lease for `slot.status.set`.
struct ExtensionVirtualStatus: Equatable, Sendable {
    static let maximumMessageLength = 512

    let contextID: String
    let state: TabActivityState
    let message: String?

    init(contextID: String, state: TabActivityState, message: String? = nil) {
        self.contextID = contextID
        self.state = state
        if let raw = message?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            self.message = String(raw.prefix(Self.maximumMessageLength))
        } else {
            self.message = nil
        }
    }
}

/// Routes `slot.status.set` and `slot.status.clear` as virtual Agent contexts
/// (`omg-lua-<owner>`) into the existing per-surface 32-context normalization
/// pipeline (`agentReducers` -> `agentActivities`), respecting TTL expiry,
/// pane close, disconnect revocation, and fixed arbitration order.
@MainActor
final class ExtensionStatusBridge {
    typealias ApplySink = @MainActor (
        _ paneID: UUID,
        _ contextID: String,
        _ state: TabActivityState?,
        _ message: String?
    ) -> Void

    static let shared = ExtensionStatusBridge()

    let leaseStore: ExtensionSlotLeaseStore<ExtensionVirtualStatus>
    private let applySink: ApplySink
    /// Tracks which virtual context ID is currently projected onto each pane so
    /// arbitration changes, clears, revocations, and TTL expirations clean up cleanly.
    private var projectedContextByPane: [UUID: String] = [:]
    private var lastEvaluationDate = Date()

    init(
        autoScheduleExpiry: Bool = true,
        applySink: ApplySink? = nil
    ) {
        self.leaseStore = ExtensionSlotLeaseStore(autoScheduleExpiry: autoScheduleExpiry)
        self.applySink = applySink ?? Self.liveApplySink
        self.leaseStore.onChange = { [weak self] changedKeys in
            self?.syncAffectedTargets(changedKeys)
        }
    }

    static func virtualContextID(for owner: ExtensionSlotOwner) -> String {
        "\(AgentContextSignalReducer.virtualExtensionContextPrefix)\(owner.sanitizedToken)"
    }

    /// Sets a virtual Agent status lease for `paneID` and projects the winning
    /// status into the surface's 32-context normalization pipeline.
    @discardableResult
    func setStatus(
        owner: ExtensionSlotOwner,
        paneID: UUID,
        state: TabActivityState,
        message: String? = nil,
        revision: UInt64? = nil,
        ttlMilliseconds: UInt64? = nil,
        now: Date = Date()
    ) throws -> ExtensionSlotLeaseStore<ExtensionVirtualStatus>.Lease {
        let contextID = Self.virtualContextID(for: owner)
        lastEvaluationDate = now
        let payload = ExtensionVirtualStatus(
            contextID: contextID,
            state: state,
            message: message
        )
        return try leaseStore.upsert(
            owner: owner,
            slot: .status,
            target: paneID.uuidString,
            revision: revision,
            ttlMilliseconds: ttlMilliseconds,
            value: payload,
            now: now
        )
    }

    /// Clears `owner`'s virtual Agent status lease for `paneID`.
    @discardableResult
    func clearStatus(ownerID: String, paneID: UUID) -> Bool {
        (try? leaseStore.clear(
            ownerID: ownerID,
            slot: .status,
            target: paneID.uuidString
        )) ?? false
    }

    /// Revokes all virtual status leases owned by a disconnecting connection.
    func revoke(connectionID: ObjectIdentifier) {
        _ = leaseStore.revoke(connectionID: connectionID)
    }

    /// Revokes all virtual status leases targeting a closed pane.
    func revoke(paneID: UUID) {
        _ = leaseStore.revoke(target: paneID.uuidString, slot: .status)
    }

    /// Deterministically expires overdue TTL leases (also called automatically by timers).
    func pruneExpired(at date: Date = Date()) {
        lastEvaluationDate = date
        _ = leaseStore.pruneExpired(at: date)
    }

    /// Returns the winning active virtual status for `paneID`, if any.
    func activeStatus(for paneID: UUID, now: Date = Date()) -> ExtensionVirtualStatus? {
        leaseStore.winningLease(slot: .status, target: paneID.uuidString, now: now)?.value
    }

    private func syncAffectedTargets(_ keys: [ExtensionSlotLeaseKey]) {
        let targets = Set(keys.filter { $0.slot == .status }.map(\.target))
        for target in targets {
            guard let paneID = UUID(uuidString: target) else { continue }
            syncPane(paneID)
        }
    }

    private func syncPane(_ paneID: UUID) {
        let winning = leaseStore.winningLease(
            slot: .status,
            target: paneID.uuidString,
            now: lastEvaluationDate
        )?.value
        let previousContext = projectedContextByPane[paneID]

        if let winning {
            if let previousContext, previousContext != winning.contextID {
                applySink(paneID, previousContext, nil, nil)
            }
            projectedContextByPane[paneID] = winning.contextID
            applySink(paneID, winning.contextID, winning.state, winning.message)
        } else if let previousContext {
            projectedContextByPane.removeValue(forKey: paneID)
            applySink(paneID, previousContext, nil, nil)
        }
    }

    private static let liveApplySink: ApplySink = { paneID, contextID, state, message in
        let controllers = TerminalFocusRouter.allTerminalControllers(coordinator: .shared)
        for controller in controllers where controller.surfaceTree.contains(where: { $0.id == paneID }) {
            controller.applyVirtualExtensionStatus(
                contextID: contextID,
                state: state,
                message: message,
                for: paneID
            )
            return
        }
    }
}
