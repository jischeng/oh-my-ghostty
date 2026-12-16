import AppKit
import Combine
import Foundation

enum TabAttentionKind: String, Codable, Sendable {
    case question
    case permission
}

enum TabActivityState: String, Codable, CaseIterable, Sendable {
    case idle
    case working
    case done
    case needsAttention
    case error
}

enum TabActivityPhase: String, Codable, Sendable {
    case background
}

struct PluginTabIcon: Codable, Equatable, Sendable {
    enum Kind: String, Codable, Sendable {
        case systemSymbol
        case bundledAsset
    }

    let kind: Kind
    let name: String
}

struct TabActivity: Equatable, Sendable {
    let source: String
    let state: TabActivityState
    let phase: TabActivityPhase?
    let attentionKind: TabAttentionKind?
    let label: String?
    let message: String?
    let detail: String?
    let progress: Double?
    let icon: PluginTabIcon?

    init(
        source: String,
        state: TabActivityState,
        phase: TabActivityPhase? = nil,
        attentionKind: TabAttentionKind? = nil,
        label: String?,
        message: String?,
        detail: String?,
        progress: Double?,
        icon: PluginTabIcon?
    ) {
        self.source = source
        self.state = state
        self.phase = phase
        self.attentionKind = attentionKind
        self.label = label
        self.message = message
        self.detail = detail
        self.progress = progress
        self.icon = icon
    }
}

struct PluginSessionStatus: Codable, Equatable, Sendable {
    enum State: String, Codable, CaseIterable, Sendable {
        case running
        case waiting
        case completed
        case failed
    }

    let agent: String
    let title: String?
    let state: State
    let message: String?
    let detail: String?
    let progress: Double?
    let icon: PluginTabIcon?

    init(
        agent: String,
        title: String?,
        state: State,
        message: String? = nil,
        detail: String? = nil,
        progress: Double? = nil,
        icon: PluginTabIcon? = nil
    ) {
        self.agent = agent
        self.title = title
        self.state = state
        self.message = message
        self.detail = detail
        self.progress = progress
        self.icon = icon
    }

    var activity: TabActivity {
        let activityState: TabActivityState
        switch state {
        case .running: activityState = .working
        case .waiting: activityState = .needsAttention
        case .completed: activityState = .done
        case .failed: activityState = .error
        }
        return .init(
            source: agent,
            state: activityState,
            label: title,
            message: message,
            detail: detail,
            progress: progress,
            icon: icon
        )
    }
}

struct PluginSetSessionStatus: Codable, Equatable, Sendable {
    let sessionID: UUID
    let revision: UInt64
    let status: PluginSessionStatus
    let ttlMilliseconds: UInt64?
}

struct PluginClearSessionStatus: Codable, Equatable, Sendable {
    let sessionID: UUID
    let revision: UInt64
}

struct PluginProtocolFailure: Codable, Equatable, Error, Sendable {
    enum Code: String, Codable, Sendable {
        case incompatibleVersion
        case invalidMessage
        case permissionDenied
        case sessionNotFound
        case staleRevision
        case internalError
    }

    let code: Code
    let message: String
}

@MainActor
final class TabActivityStore: ObservableObject {
    struct Entry: Equatable, Sendable {
        let pluginID: String
        let revision: UInt64
        let status: PluginSessionStatus
        let expiresAt: Date?
    }

    private struct RevisionKey: Hashable {
        let pluginID: String
        let sessionID: UUID
    }

    static let maximumTTLMilliseconds: UInt64 = 86_400_000

    @Published private(set) var entries: [UUID: Entry] = [:] {
        didSet {
            TerminalFocusRouter.notifyActivityMapChanged(
                previous: oldValue.mapValues(\.status.activity),
                current: entries.mapValues(\.status.activity)
            )
        }
    }

    private var lastRevisions: [RevisionKey: UInt64] = [:]
    private var expirationWorkItems: [UUID: DispatchWorkItem] = [:]

    func status(for sessionID: UUID) -> PluginSessionStatus? {
        entries[sessionID]?.status
    }

    func activity(for sessionID: UUID) -> TabActivity? {
        entries[sessionID]?.status.activity
    }

    func set(
        _ command: PluginSetSessionStatus,
        pluginID: String,
        sessionExists: (UUID) -> Bool,
        now: Date = Date()
    ) -> PluginProtocolFailure? {
        guard sessionExists(command.sessionID) else {
            return .init(code: .sessionNotFound, message: "Session does not exist")
        }
        guard validate(command.status, ttlMilliseconds: command.ttlMilliseconds) else {
            return .init(code: .invalidMessage, message: "Invalid session status")
        }
        if let current = entries[command.sessionID], current.pluginID != pluginID {
            return .init(code: .permissionDenied, message: "Session status is owned by another plugin")
        }

        let revisionKey = RevisionKey(pluginID: pluginID, sessionID: command.sessionID)
        guard command.revision > (lastRevisions[revisionKey] ?? 0) else {
            return .init(code: .staleRevision, message: "Status revision is stale")
        }

        let expiresAt = command.ttlMilliseconds.map {
            now.addingTimeInterval(TimeInterval($0) / 1_000)
        }
        lastRevisions[revisionKey] = command.revision
        entries[command.sessionID] = .init(
            pluginID: pluginID,
            revision: command.revision,
            status: command.status,
            expiresAt: expiresAt
        )
        scheduleExpiration(for: command.sessionID, entry: entries[command.sessionID])
        return nil
    }

    func clear(
        _ command: PluginClearSessionStatus,
        pluginID: String
    ) -> PluginProtocolFailure? {
        if let current = entries[command.sessionID], current.pluginID != pluginID {
            return .init(code: .permissionDenied, message: "Session status is owned by another plugin")
        }

        let revisionKey = RevisionKey(pluginID: pluginID, sessionID: command.sessionID)
        guard command.revision > (lastRevisions[revisionKey] ?? 0) else {
            return .init(code: .staleRevision, message: "Status revision is stale")
        }

        lastRevisions[revisionKey] = command.revision
        removeEntry(for: command.sessionID)
        return nil
    }

    func removeSession(_ sessionID: UUID) {
        removeEntry(for: sessionID)
        lastRevisions = lastRevisions.filter { $0.key.sessionID != sessionID }
    }

    func disconnect(pluginID: String) {
        for sessionID in entries.compactMap({ $0.value.pluginID == pluginID ? $0.key : nil }) {
            removeEntry(for: sessionID)
        }
        lastRevisions = lastRevisions.filter { $0.key.pluginID != pluginID }
    }

    func removeExpired(at date: Date = Date()) {
        for (sessionID, entry) in entries where entry.expiresAt.map({ $0 <= date }) == true {
            removeEntry(for: sessionID)
        }
    }

    private func validate(_ status: PluginSessionStatus, ttlMilliseconds: UInt64?) -> Bool {
        let agent = status.agent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !agent.isEmpty, agent.count <= 64 else { return false }
        guard status.title?.count ?? 0 <= 256 else { return false }
        guard status.message?.count ?? 0 <= 512 else { return false }
        guard status.detail?.count ?? 0 <= 2_048 else { return false }
        guard status.progress.map({ (0...1).contains($0) }) ?? true else { return false }
        guard status.icon.map(validate) ?? true else { return false }
        guard ttlMilliseconds.map({ $0 > 0 && $0 <= Self.maximumTTLMilliseconds }) ?? true else {
            return false
        }
        return true
    }

    private func validate(_ icon: PluginTabIcon) -> Bool {
        let name = icon.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 128 else { return false }
        guard name.unicodeScalars.allSatisfy({
            CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_"))
                .contains($0)
        }) else {
            return false
        }
        if icon.kind == .bundledAsset {
            return Bundle.main.image(forResource: name) != nil
        }
        return true
    }

    private func scheduleExpiration(for sessionID: UUID, entry: Entry?) {
        expirationWorkItems.removeValue(forKey: sessionID)?.cancel()
        guard let entry, let expiresAt = entry.expiresAt else { return }

        let workItem = DispatchWorkItem { [weak self] in
            guard let self, self.entries[sessionID] == entry else { return }
            self.removeExpired()
        }
        expirationWorkItems[sessionID] = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + max(0, expiresAt.timeIntervalSinceNow),
            execute: workItem
        )
    }

    private func removeEntry(for sessionID: UUID) {
        expirationWorkItems.removeValue(forKey: sessionID)?.cancel()
        entries.removeValue(forKey: sessionID)
    }
}
