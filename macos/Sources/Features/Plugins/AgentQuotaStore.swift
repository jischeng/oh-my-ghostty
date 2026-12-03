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
        // Automatic reads prefer the active session's local JSONL transcript:
        // zero child processes and zero network requests.
        if !manual, let sessionPath,
           let report = AgentQuotaProviders.readCodexFromTranscript(path: sessionPath, now: now) {
            return report
        }
        guard let executable = AgentQuotaCLI.findExecutable(
            named: "codex", inPATH: environment["PATH"] ?? "/usr/bin:/bin"
        ) else {
            return .unavailable(.codex, "codex is not installed")
        }
        do {
            return try AgentQuotaProviders.readCodexViaCLI(
                executable: executable, environment: environment, now: now
            )
        } catch {
            return .unavailable(.codex, Self.reason(error))
        }
    }

    nonisolated static func reason(_ error: Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
    }
}

/// On-demand, per-agent quota cache for the Inspector Info pane.
///
/// Safety and stability rules:
/// - Never polls on a timer.
/// - Never reads vendor OAuth tokens or calls vendor HTTP endpoints.
/// - Remote SSH agents are ignored (local CLI quota does not apply to them).
/// - Antigravity is strictly manual-trigger only (never invoked automatically)
///   and cached for 15 minutes after a successful manual check.
/// - Codex prefers the local session JSONL transcript and only runs a one-shot
///   `codex app-server` when needed or manually refreshed.
/// - Claude reads passively from its local `statusLine` cache file.
@MainActor
final class AgentQuotaStore: ObservableObject {
    static let shared = AgentQuotaStore()

    static let supportedAgents: Set<SupportedAgent> = [.codex, .claude, .antigravity]

    typealias Fetcher = @Sendable (
        _ agent: SupportedAgent,
        _ sessionPath: String?,
        _ manual: Bool,
        _ now: Date
    ) async -> AgentQuotaReport

    @Published private(set) var reports: [SupportedAgent: AgentQuotaReport] = [:]
    @Published private(set) var refreshing: Set<SupportedAgent> = []
    @Published private(set) var consumingCodexReset = false

    private let fetcher: Fetcher
    private let now: () -> Date
    private let cacheInterval: TimeInterval
    private let failureRetryInterval: TimeInterval
    private let antigravityManualOnly: () -> Bool
    private let cacheURL: URL?
    private var lastAttempt: [SupportedAgent: Date] = [:]
    private var inFlight: [SupportedAgent: Task<Void, Never>] = [:]

    static var defaultCacheURL: URL {
        AgentQuotaClaudeStatusLine.supportDirectory
            .appendingPathComponent("quota-cache.json")
    }

    init(
        fetcher: Fetcher? = nil,
        now: @escaping () -> Date = Date.init,
        cacheInterval: TimeInterval = 15 * 60,
        failureRetryInterval: TimeInterval = 60,
        antigravityManualOnly: (() -> Bool)? = nil,
        cacheURL: URL? = nil
    ) {
        let reader = AgentQuotaReader()
        let usesDefaultFetcher = fetcher == nil
        self.fetcher = fetcher ?? { agent, sessionPath, manual, timestamp in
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
        self.failureRetryInterval = failureRetryInterval
        self.antigravityManualOnly = antigravityManualOnly ?? { OhMyGhosttySettings.shared.antigravityManualQuota }
        self.cacheURL = cacheURL ?? (usesDefaultFetcher ? Self.defaultCacheURL : nil)
        loadDiskCache()
    }

    static func supports(_ agent: SupportedAgent) -> Bool {
        supportedAgents.contains(agent)
    }

    func report(for agent: SupportedAgent) -> AgentQuotaReport {
        if let existing = reports[agent] {
            return existing
        }
        if agent == .antigravity && antigravityManualOnly() {
            return .awaitingManualTrigger(.antigravity)
        }
        return .unavailable(agent, "")
    }

    func isRefreshing(_ agent: SupportedAgent) -> Bool {
        refreshing.contains(agent)
    }

    /// Called when the Info pane displays a local supported Agent (and
    /// periodically while the Info pane remains visible).
    ///
    /// Shared across all tabs, workspaces, and windows: reads hit the shared
    /// memory/disk cache first and refresh at most once every 15 minutes, with
    /// in-flight deduplication so multiple open panes never trigger duplicate
    /// CLI calls. Antigravity stays manual-only when `antigravityManualQuota`
    /// is enabled.
    func inspectIfNeeded(for agent: SupportedAgent, sessionPath: String?, remoteHost: String?) {
        guard remoteHost == nil, Self.supports(agent) else { return }

        if agent == .antigravity && antigravityManualOnly() {
            if reports[.antigravity] == nil {
                reports[.antigravity] = .awaitingManualTrigger(.antigravity)
            }
            return
        }

        if agent == .claude {
            // Local file read only — cheap and zero-network, so always reflect latest turn.
            startFetch(for: .claude, sessionPath: sessionPath, manual: false)
            return
        }

        // Codex, or Antigravity when manual-only is turned off.
        let currentTime = now()
        if let existing = reports[agent], let last = lastAttempt[agent] {
            let interval = existing.availability.isAvailable ? cacheInterval : failureRetryInterval
            if currentTime.timeIntervalSince(last) < interval {
                return
            }
        }
        startFetch(for: agent, sessionPath: sessionPath, manual: false)
    }

    /// Called only when the user explicitly clicks "Check Quota" / "Refresh".
    func refreshManually(for agent: SupportedAgent, sessionPath: String?, remoteHost: String?) {
        guard remoteHost == nil, Self.supports(agent) else { return }
        startFetch(for: agent, sessionPath: sessionPath, manual: true)
    }

    /// Re-checks Claude status-line state after enabling/disabling it in Settings
    /// or from the Info pane button.
    func reloadClaudeState() {
        startFetch(for: .claude, sessionPath: nil, manual: false)
    }

    /// Consumes one Codex rate-limit reset card via `codex app-server`, then
    /// refreshes Codex quota when the server state may have changed.
    func consumeCodexResetCredit() async -> Result<AgentQuotaProviders.ResetCreditOutcome, Error> {
        guard !consumingCodexReset else {
            return .failure(AgentQuotaCLI.Failure(message: "A reset request is already in progress"))
        }
        consumingCodexReset = true
        defer { consumingCodexReset = false }

        let environment = AgentQuotaCLI.environment()
        let key = UUID().uuidString
        let outcomeResult: Result<AgentQuotaProviders.ResetCreditOutcome, Error> = await Task.detached(priority: .userInitiated) {
            guard let executable = AgentQuotaCLI.findExecutable(
                named: "codex", inPATH: environment["PATH"] ?? "/usr/bin:/bin"
            ) else {
                return .failure(AgentQuotaCLI.Failure(message: "codex is not installed"))
            }
            do {
                let outcome = try AgentQuotaProviders.consumeCodexResetCredit(
                    executable: executable,
                    environment: environment,
                    idempotencyKey: key
                )
                return .success(outcome)
            } catch {
                return .failure(error)
            }
        }.value

        if case .success(let outcome) = outcomeResult,
           outcome == .reset || outcome == .alreadyRedeemed || outcome == .noCredit {
            startFetch(for: .codex, sessionPath: nil, manual: true)
        }
        return outcomeResult
    }

    /// True when a cached report is older than the 15-minute freshness window.
    func isStale(_ report: AgentQuotaReport) -> Bool {
        guard report.availability.isAvailable, let readAt = report.readAt else { return false }
        return now().timeIntervalSince(readAt) >= cacheInterval
    }

    private func startFetch(for agent: SupportedAgent, sessionPath: String?, manual: Bool) {
        if inFlight[agent] != nil { return }
        refreshing.insert(agent)
        let timestamp = now()
        lastAttempt[agent] = timestamp

        let task = Task { [weak self] in
            guard let self else { return }
            let result = await self.fetcher(agent, sessionPath, manual, timestamp)
            self.reports[agent] = result
            if result.availability.isAvailable {
                self.saveDiskCache()
            }
            self.refreshing.remove(agent)
            self.inFlight.removeValue(forKey: agent)
        }
        inFlight[agent] = task
    }

    private func loadDiskCache() {
        guard let cacheURL,
              let data = try? Data(contentsOf: cacheURL),
              let cached = try? JSONDecoder().decode([String: AgentQuotaReport].self, from: data) else {
            return
        }
        for (rawAgent, report) in cached {
            guard let agent = SupportedAgent(rawValue: rawAgent),
                  Self.supports(agent),
                  report.availability.isAvailable else { continue }
            reports[agent] = report
            if let readAt = report.readAt {
                lastAttempt[agent] = readAt
            }
        }
    }

    private func saveDiskCache() {
        guard let cacheURL else { return }
        var payload: [String: AgentQuotaReport] = [:]
        for (agent, report) in reports where report.availability.isAvailable {
            payload[agent.rawValue] = report
        }
        guard let data = try? JSONEncoder().encode(payload) else { return }
        try? OMGPrivateFileWriter.writeAtomically(data, to: cacheURL)
    }
}
