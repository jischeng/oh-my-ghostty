import Combine
import Foundation

/// Serializes on-demand quota reads off the main thread.
actor AgentQuotaReader {
    func read(
        _ agent: SupportedAgent,
        sessionPath: String?,
        manual: Bool,
        environment: [String: String],
        now: Date
    ) -> AgentQuotaReport {
        switch agent {
        case .codex:
            return readCodex(
                sessionPath: sessionPath,
                manual: manual,
                environment: environment,
                now: now
            )
        case .antigravity:
            guard let executable = AgentQuotaCLI.findExecutable(
                named: "agy", inPATH: environment["PATH"] ?? "/usr/bin:/bin"
            ) else {
                return .unavailable(.antigravity, "agy is not installed")
            }
            do {
                return try AgentQuotaProviders.readAntigravity(
                    executable: executable, environment: environment, now: now
                )
            } catch {
                return .unavailable(.antigravity, Self.reason(error))
            }
        case .claude:
            guard AgentQuotaClaudeStatusLine.currentState().isInstalled else {
                return .claudeStatusLineNotEnabled()
            }
            do {
                return try AgentQuotaProviders.readClaude(
                    cacheURL: AgentQuotaClaudeStatusLine.cacheURL, now: now
                )
            } catch {
                return .unavailable(.claude, Self.reason(error))
            }
        default:
            return .unavailable(agent, "Quota is not supported for this agent")
        }
    }

    private func readCodex(
        sessionPath: String?,
        manual: Bool,
        environment: [String: String],
        now: Date
    ) -> AgentQuotaReport {
        // Prefer one-shot `codex app-server` so account email, plan, and reset
        // credits are populated alongside rate limits (shared 15-minute cache).
        // Fall back to the local session JSONL transcript if the CLI is absent
        // or unavailable.
        if let executable = AgentQuotaCLI.findExecutable(
            named: "codex", inPATH: environment["PATH"] ?? "/usr/bin:/bin"
        ) {
            do {
                return try AgentQuotaProviders.readCodexViaCLI(
                    executable: executable, environment: environment, now: now
                )
            } catch {
                if !manual, let sessionPath,
                   let report = AgentQuotaProviders.readCodexFromTranscript(path: sessionPath, now: now) {
                    return report
                }
                return .unavailable(.codex, Self.reason(error))
            }
        }
        if !manual, let sessionPath,
           let report = AgentQuotaProviders.readCodexFromTranscript(path: sessionPath, now: now) {
            return report
        }
        return .unavailable(.codex, "codex is not installed")
    }

    nonisolated static func reason(_ error: Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
    }
}

/// Identifies one quota cache slot: local (`remoteHost == nil`) or a specific
/// remote SSH host.
struct AgentQuotaKey: Hashable, Sendable {
    let agent: SupportedAgent
    let remoteHost: String?

    init(agent: SupportedAgent, remoteHost: String? = nil) {
        self.agent = agent
        let trimmed = remoteHost?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.remoteHost = (trimmed?.isEmpty == false) ? trimmed : nil
    }

    var storageKey: String {
        if let remoteHost {
            return "\(agent.rawValue)@\(remoteHost)"
        }
        return agent.rawValue
    }

    init?(storageKey: String) {
        if let separator = storageKey.firstIndex(of: "@") {
            let rawAgent = String(storageKey[..<separator])
            let host = String(storageKey[storageKey.index(after: separator)...])
            guard let agent = SupportedAgent(rawValue: rawAgent), !host.isEmpty else {
                return nil
            }
            self.init(agent: agent, remoteHost: host)
        } else {
            guard let agent = SupportedAgent(rawValue: storageKey) else { return nil }
            self.init(agent: agent, remoteHost: nil)
        }
    }
}

/// Identifies one shared quota bucket for a specific vendor account email
/// across local and SSH hosts.
struct AgentQuotaAccountKey: Hashable, Sendable {
    let agent: SupportedAgent
    let accountID: String
}

/// On-demand, per-agent (and per-host/account) quota cache for the Inspector Info pane.
///
/// Safety and stability rules:
/// - Never polls on a timer.
/// - Never reads vendor OAuth tokens or calls vendor HTTP endpoints.
/// - Local and remote SSH hosts keep independent host entries, and automatically
///   share cached quota reports whenever their detected account emails match.
/// - Antigravity is strictly manual-trigger only (never invoked automatically)
///   and cached for 15 minutes after a successful manual check.
/// - Codex prefers one-shot `codex app-server` (with transcript fallback) so
///   account email, plan, and reset credits are populated alongside rate limits.
/// - Claude reads passively from its `statusLine` cache file (local or remote).
@MainActor
final class AgentQuotaStore: ObservableObject {
    static let shared = AgentQuotaStore()

    static let supportedAgents: Set<SupportedAgent> = [.codex, .claude, .antigravity]

    typealias Fetcher = @Sendable (
        _ agent: SupportedAgent,
        _ sessionPath: String?,
        _ conversationID: String?,
        _ remoteHost: String?,
        _ manual: Bool,
        _ now: Date
    ) async -> AgentQuotaReport

    typealias LocalAccountEmailResolver = @MainActor (_ agent: SupportedAgent) -> String?

    @Published private(set) var reports: [AgentQuotaKey: AgentQuotaReport] = [:]
    @Published private(set) var refreshing: Set<AgentQuotaKey> = []
    @Published private(set) var consumingCodexResetHosts: Set<AgentQuotaKey> = []

    private let fetcher: Fetcher
    private let now: () -> Date
    private let cacheInterval: TimeInterval
    private let remoteClaudeCacheInterval: TimeInterval
    private let failureRetryInterval: TimeInterval
    private let antigravityManualOnly: () -> Bool
    private let localAccountEmailResolver: LocalAccountEmailResolver
    private let cacheURL: URL?
    private var lastAttempt: [AgentQuotaKey: Date] = [:]
    private var inFlight: [AgentQuotaKey: Task<Void, Never>] = [:]
    /// Maps each host slot to its last detected normalized account email.
    private var hostAccounts: [AgentQuotaKey: String] = [:]
    /// Latest successful quota report per `(agent, normalizedEmail)`, shared across hosts.
    private var accountReports: [AgentQuotaAccountKey: AgentQuotaReport] = [:]
    /// Latest observed subscription plan label per `(agent, normalizedEmail)` (e.g. from `agy` banner).
    private var accountPlans: [AgentQuotaAccountKey: String] = [:]

    static var defaultCacheURL: URL {
        AgentQuotaClaudeStatusLine.supportDirectory
            .appendingPathComponent("quota-cache.json")
    }

    init(
        fetcher: Fetcher? = nil,
        now: @escaping () -> Date = Date.init,
        cacheInterval: TimeInterval = 15 * 60,
        remoteClaudeCacheInterval: TimeInterval = 60,
        failureRetryInterval: TimeInterval = 60,
        antigravityManualOnly: (() -> Bool)? = nil,
        localAccountEmailResolver: LocalAccountEmailResolver? = nil,
        cacheURL: URL? = nil
    ) {
        let reader = AgentQuotaReader()
        let usesDefaultFetcher = fetcher == nil
        self.fetcher = fetcher ?? { agent, sessionPath, conversationID, remoteHost, manual, timestamp in
            if let remoteHost, !remoteHost.isEmpty {
                return await AgentQuotaRemote.read(
                    agent,
                    conversationID: conversationID,
                    remoteHost: remoteHost,
                    manual: manual,
                    now: timestamp
                )
            }
            let environment = AgentQuotaCLI.environment()
            return await reader.read(
                agent,
                sessionPath: sessionPath,
                manual: manual,
                environment: environment,
                now: timestamp
            )
        }
        self.now = now
        self.cacheInterval = cacheInterval
        self.remoteClaudeCacheInterval = remoteClaudeCacheInterval
        self.failureRetryInterval = failureRetryInterval
        self.antigravityManualOnly = antigravityManualOnly ?? { OhMyGhosttySettings.shared.antigravityManualQuota }
        self.localAccountEmailResolver = localAccountEmailResolver ?? Self.defaultLocalAccountEmail
        self.cacheURL = cacheURL ?? (usesDefaultFetcher ? Self.defaultCacheURL : nil)
        loadDiskCache()
    }

    private static func defaultLocalAccountEmail(for agent: SupportedAgent) -> String? {
        switch agent {
        case .antigravity:
            AgentQuotaProviders.localAntigravityAccountEmail()
        case .claude:
            AgentQuotaProviders.localClaudeAccountEmail()
        default:
            nil
        }
    }

    static func supports(_ agent: SupportedAgent) -> Bool {
        supportedAgents.contains(agent)
    }

    /// Normalizes a vendor account label into a cross-host sharing key when it
    /// represents an email address. Non-email display labels (e.g. model names)
    /// return nil so unrelated hosts are never merged.
    static func normalizedAccountID(_ label: String?) -> String? {
        guard let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !trimmed.isEmpty,
              trimmed.contains("@"),
              !trimmed.contains(where: \.isWhitespace) else {
            return nil
        }
        return trimmed
    }

    func report(for agent: SupportedAgent, remoteHost: String? = nil) -> AgentQuotaReport {
        let key = AgentQuotaKey(agent: agent, remoteHost: remoteHost)
        if let existing = reports[key] {
            return existing
        }
        if agent == .antigravity && antigravityManualOnly() {
            return .awaitingManualTrigger(.antigravity)
        }
        return .unavailable(agent, "")
    }

    func isRefreshing(_ agent: SupportedAgent, remoteHost: String? = nil) -> Bool {
        let key = AgentQuotaKey(agent: agent, remoteHost: remoteHost)
        if refreshing.contains(key) { return true }
        if let accountID = hostAccounts[key] {
            return refreshing.contains { $0.agent == agent && hostAccounts[$0] == accountID }
        }
        return false
    }

    func isConsumingCodexReset(remoteHost: String? = nil) -> Bool {
        consumingCodexResetHosts.contains(AgentQuotaKey(agent: .codex, remoteHost: remoteHost))
    }

    /// Called when the Info pane displays a supported Agent (and periodically
    /// while the Info pane remains visible).
    ///
    /// Shared across all tabs, workspaces, windows, and machines signed into
    /// the same account: reads hit the shared memory/disk cache first and
    /// refresh at most once every 15 minutes (60 seconds for remote Claude
    /// status-line reads), with in-flight deduplication so multiple open panes
    /// or hosts never trigger duplicate CLI or SSH calls. Antigravity stays
    /// manual-only when `antigravityManualQuota` is enabled.
    func inspectIfNeeded(
        for agent: SupportedAgent,
        sessionPath: String?,
        conversationID: String? = nil,
        remoteHost: String?
    ) {
        guard Self.supports(agent) else { return }
        let key = AgentQuotaKey(agent: agent, remoteHost: remoteHost)
        let currentTime = now()
        let successInterval = (agent == .claude && key.remoteHost != nil)
            ? remoteClaudeCacheInterval
            : cacheInterval

        // For local panes that haven't fetched yet, passively read the non-secret
        // local account email so a fresh report already fetched on an SSH host
        // with the same account is reused immediately (zero CLI/network calls).
        if key.remoteHost == nil,
           hostAccounts[key] == nil,
           let localEmail = Self.normalizedAccountID(localAccountEmailResolver(agent)) {
            hostAccounts[key] = localEmail
        }

        // If this host is known to use an account that already has a fresh
        // report from another host (e.g. local Mac <-> SSH box), reuse it.
        if let accountID = hostAccounts[key],
           let shared = accountReports[.init(agent: agent, accountID: accountID)],
           let sharedReadAt = shared.readAt,
           currentTime.timeIntervalSince(sharedReadAt) < successInterval {
            if reports[key] != shared {
                reports[key] = shared
            }
            lastAttempt[key] = sharedReadAt
            return
        }

        if agent == .antigravity && antigravityManualOnly() {
            if reports[key] == nil {
                reports[key] = .awaitingManualTrigger(.antigravity)
            }
            return
        }

        if agent == .claude && key.remoteHost == nil {
            // Local file read only — cheap and zero-network, so always reflect latest turn.
            startFetch(for: key, sessionPath: sessionPath, conversationID: conversationID, manual: false)
            return
        }

        if let existing = reports[key], let last = lastAttempt[key] {
            let interval = existing.availability.isAvailable ? successInterval : failureRetryInterval
            if currentTime.timeIntervalSince(last) < interval {
                return
            }
        }
        startFetch(for: key, sessionPath: sessionPath, conversationID: conversationID, manual: false)
    }

    /// Called only when the user explicitly clicks "Check Quota" / "Refresh".
    func refreshManually(
        for agent: SupportedAgent,
        sessionPath: String?,
        conversationID: String? = nil,
        remoteHost: String?
    ) {
        guard Self.supports(agent) else { return }
        let key = AgentQuotaKey(agent: agent, remoteHost: remoteHost)
        startFetch(for: key, sessionPath: sessionPath, conversationID: conversationID, manual: true)
    }

    /// Records the account email and subscription plan observed from an active
    /// `agy` terminal startup banner. Updates cached plan labels for that
    /// account across all matching hosts (so a tier change or downgrade is
    /// reflected when a new session opens), and silently does nothing when no
    /// banner is observed.
    func applyObservedBanner(
        _ banner: AgentQuotaProviders.AntigravityBannerInfo,
        remoteHost: String?
    ) {
        guard let accountID = Self.normalizedAccountID(banner.email) else { return }
        let key = AgentQuotaKey(agent: .antigravity, remoteHost: remoteHost)
        let accountKey = AgentQuotaAccountKey(agent: .antigravity, accountID: accountID)
        hostAccounts[key] = accountID
        accountPlans[accountKey] = banner.planLabel

        var didMutate = false
        if var shared = accountReports[accountKey] {
            if shared.planLabel != banner.planLabel || shared.accountLabel == nil {
                shared.planLabel = banner.planLabel
                if shared.accountLabel == nil {
                    shared.accountLabel = banner.email
                }
                accountReports[accountKey] = shared
                didMutate = true
            }
            for (otherKey, otherAccountID) in hostAccounts
            where otherKey.agent == .antigravity && otherAccountID == accountID {
                if reports[otherKey] != shared {
                    reports[otherKey] = shared
                    if let readAt = shared.readAt {
                        lastAttempt[otherKey] = readAt
                    }
                    didMutate = true
                }
            }
        } else if var existing = reports[key], existing.availability.isAvailable {
            if existing.planLabel != banner.planLabel || existing.accountLabel == nil {
                existing.planLabel = banner.planLabel
                if existing.accountLabel == nil {
                    existing.accountLabel = banner.email
                }
                reports[key] = existing
                accountReports[accountKey] = existing
                didMutate = true
            }
        }
        if didMutate {
            saveDiskCache()
        }
    }

    /// Re-checks Claude status-line state after enabling/disabling it in Settings
    /// or from the Info pane button.
    func reloadClaudeState(remoteHost: String? = nil) {
        let key = AgentQuotaKey(agent: .claude, remoteHost: remoteHost)
        startFetch(for: key, sessionPath: nil, conversationID: nil, manual: false)
    }

    /// Consumes one Codex rate-limit reset card via `codex app-server` (locally
    /// or on the pane's remote SSH host), then refreshes Codex quota when the
    /// server state may have changed.
    func consumeCodexResetCredit(
        remoteHost: String? = nil
    ) async -> Result<AgentQuotaProviders.ResetCreditOutcome, Error> {
        let key = AgentQuotaKey(agent: .codex, remoteHost: remoteHost)
        guard !consumingCodexResetHosts.contains(key) else {
            return .failure(AgentQuotaCLI.Failure(message: "A reset request is already in progress"))
        }
        consumingCodexResetHosts.insert(key)
        defer { consumingCodexResetHosts.remove(key) }

        let idempotencyKey = UUID().uuidString
        let outcomeResult: Result<AgentQuotaProviders.ResetCreditOutcome, Error>
        if let remoteHost = key.remoteHost {
            do {
                let outcome = try await AgentQuotaRemote.consumeCodexResetCredit(
                    remoteHost: remoteHost,
                    idempotencyKey: idempotencyKey
                )
                outcomeResult = .success(outcome)
            } catch {
                outcomeResult = .failure(error)
            }
        } else {
            let environment = AgentQuotaCLI.environment()
            outcomeResult = await Task.detached(priority: .userInitiated) {
                guard let executable = AgentQuotaCLI.findExecutable(
                    named: "codex", inPATH: environment["PATH"] ?? "/usr/bin:/bin"
                ) else {
                    return .failure(AgentQuotaCLI.Failure(message: "codex is not installed"))
                }
                do {
                    let outcome = try AgentQuotaProviders.consumeCodexResetCredit(
                        executable: executable,
                        environment: environment,
                        idempotencyKey: idempotencyKey
                    )
                    return .success(outcome)
                } catch {
                    return .failure(error)
                }
            }.value
        }

        if case .success(let outcome) = outcomeResult,
           outcome == .reset || outcome == .alreadyRedeemed || outcome == .noCredit {
            startFetch(for: key, sessionPath: nil, conversationID: nil, manual: true)
        }
        return outcomeResult
    }

    /// True when a cached report is older than the 15-minute freshness window.
    func isStale(_ report: AgentQuotaReport) -> Bool {
        guard report.availability.isAvailable, let readAt = report.readAt else { return false }
        return now().timeIntervalSince(readAt) >= cacheInterval
    }

    private func startFetch(
        for key: AgentQuotaKey,
        sessionPath: String?,
        conversationID: String?,
        manual: Bool
    ) {
        if inFlight[key] != nil { return }
        if !manual, let accountID = hostAccounts[key],
           inFlight.keys.contains(where: { $0.agent == key.agent && hostAccounts[$0] == accountID }) {
            return
        }
        refreshing.insert(key)
        let timestamp = now()
        lastAttempt[key] = timestamp

        let task = Task { [weak self] in
            guard let self else { return }
            var result = await self.fetcher(
                key.agent,
                sessionPath,
                conversationID,
                key.remoteHost,
                manual,
                timestamp
            )
            if result.availability.isAvailable,
               result.accountLabel == nil,
               let previousAccount = self.reports[key]?.accountLabel {
                result.accountLabel = previousAccount
            }
            if result.availability.isAvailable {
                if let accountID = Self.normalizedAccountID(result.accountLabel) {
                    let accountKey = AgentQuotaAccountKey(agent: key.agent, accountID: accountID)
                    if result.planLabel == nil, let knownPlan = self.accountPlans[accountKey] {
                        result.planLabel = knownPlan
                    } else if let plan = result.planLabel, !plan.isEmpty {
                        self.accountPlans[accountKey] = plan
                    }
                    self.reports[key] = result
                    self.hostAccounts[key] = accountID
                    let localKey = AgentQuotaKey(agent: key.agent, remoteHost: nil)
                    if key.remoteHost != nil,
                       self.hostAccounts[localKey] == nil,
                       let localEmail = Self.normalizedAccountID(self.localAccountEmailResolver(key.agent)) {
                        self.hostAccounts[localKey] = localEmail
                    }
                    self.accountReports[accountKey] = result
                    for (otherKey, otherAccountID) in self.hostAccounts
                    where otherKey != key && otherKey.agent == key.agent && otherAccountID == accountID {
                        self.reports[otherKey] = result
                        self.lastAttempt[otherKey] = timestamp
                    }
                } else {
                    self.reports[key] = result
                }
                self.saveDiskCache()
            } else {
                self.reports[key] = result
            }
            self.refreshing.remove(key)
            self.inFlight.removeValue(forKey: key)
        }
        inFlight[key] = task
    }

    private func loadDiskCache() {
        guard let cacheURL,
              let data = try? Data(contentsOf: cacheURL),
              let cached = try? JSONDecoder().decode([String: AgentQuotaReport].self, from: data) else {
            return
        }
        for (rawKey, report) in cached {
            guard let key = AgentQuotaKey(storageKey: rawKey),
                  Self.supports(key.agent),
                  report.availability.isAvailable else { continue }
            reports[key] = report
            if let readAt = report.readAt {
                lastAttempt[key] = readAt
            }
            if let accountID = Self.normalizedAccountID(report.accountLabel) {
                hostAccounts[key] = accountID
                let accountKey = AgentQuotaAccountKey(agent: key.agent, accountID: accountID)
                let existingDate = accountReports[accountKey]?.readAt ?? .distantPast
                let candidateDate = report.readAt ?? .distantPast
                if accountReports[accountKey] == nil || candidateDate >= existingDate {
                    accountReports[accountKey] = report
                    if let plan = report.planLabel, !plan.isEmpty {
                        accountPlans[accountKey] = plan
                    }
                }
            }
        }
        for (key, accountID) in hostAccounts {
            let accountKey = AgentQuotaAccountKey(agent: key.agent, accountID: accountID)
            if let latest = accountReports[accountKey] {
                reports[key] = latest
                if let readAt = latest.readAt {
                    lastAttempt[key] = readAt
                }
            }
        }
    }

    private func saveDiskCache() {
        guard let cacheURL else { return }
        var payload: [String: AgentQuotaReport] = [:]
        for (key, report) in reports where report.availability.isAvailable {
            payload[key.storageKey] = report
        }
        guard let data = try? JSONEncoder().encode(payload) else { return }
        try? OMGPrivateFileWriter.writeAtomically(data, to: cacheURL)
    }
}
