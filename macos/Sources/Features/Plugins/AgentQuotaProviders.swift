import Foundation

/// Reads subscription quota from each vendor's own local log or CLI.
///
/// None of these providers reads a vendor token or calls a vendor HTTP endpoint.
/// - Codex: prefers the active session's local JSONL `rate_limits` snapshot
///   (zero processes, zero network), and falls back to a one-shot `codex
///   app-server` call when requested explicitly or when the transcript has not
///   recorded rate limits yet.
/// - Antigravity: runs `agy -p "/usage" --output-format json` only on explicit
///   user action (never automatically).
/// - Claude: passively reads the JSON snapshot written by Claude Code's own
///   status line command.
enum AgentQuotaProviders {
    // MARK: - Codex

    static let sessionWindowMinutes = 300
    static let weeklyWindowMinutes = 10_080
    private static let transcriptTailBytes: UInt64 = 256 * 1024

    /// Reads the latest non-empty `rate_limits` entry from a local Codex session
    /// JSONL file without spawning any process.
    static func readCodexFromTranscript(path: String, now: Date) -> AgentQuotaReport? {
        guard let handle = try? FileHandle(forReadingFrom: URL(fileURLWithPath: path)) else {
            return nil
        }
        defer { try? handle.close() }
        let fileSize = (try? handle.seekToEnd()) ?? 0
        guard fileSize > 0 else { return nil }
        let startOffset = fileSize > transcriptTailBytes ? fileSize - transcriptTailBytes : 0
        try? handle.seek(toOffset: startOffset)
        guard let data = try? handle.readToEnd(), !data.isEmpty else { return nil }
        return codexTranscriptReport(from: data, now: now)
    }

    /// Pure parse of Codex JSONL transcript bytes (newest `rate_limits` wins).
    static func codexTranscriptReport(from data: Data, now: Date) -> AgentQuotaReport? {
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: true)
        for rawLine in lines.reversed() {
            guard rawLine.contains("rate_limits"),
                  let lineData = rawLine.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else {
                continue
            }
            let payload = object["payload"] as? [String: Any]
            guard let rateLimits = (payload?["rate_limits"] as? [String: Any])
                ?? (object["rate_limits"] as? [String: Any]) else {
                continue
            }
            let windows = codexWindows(from: rateLimits)
            guard !windows.isEmpty else { continue }
            let plan = (rateLimits["plan_type"] as? String)
                ?? (rateLimits["planType"] as? String)
            let credits = codexCredits(from: rateLimits)
            let timestamp = (object["timestamp"] as? String).flatMap(parseISO8601)
            return AgentQuotaReport(
                agent: .codex,
                availability: .available,
                source: .localTranscript,
                planLabel: plan.map(formatPlanLabel),
                windows: windows,
                credits: credits,
                readAt: timestamp ?? now
            )
        }
        return nil
    }

    /// One-shot `codex app-server` query: starts, reads `account/rateLimits/read`
    /// and `account/read`, and shuts down immediately.
    static func readCodexViaCLI(
        executable: String,
        environment: [String: String],
        now: Date
    ) throws -> AgentQuotaReport {
        let session = AgentQuotaCodexSession(executablePath: executable, environment: environment)
        defer { session.shutdown() }
        try session.start()
        return try readCodex(session: session, now: now)
    }

    static func readCodex(session: AgentQuotaCodexSession, now: Date) throws -> AgentQuotaReport {
        let limits = try session.call(
            method: "account/rateLimits/read",
            params: ["excludeResetCreditDetails": true]
        )
        guard let limits = limits as? [String: Any] else {
            return .unavailable(.codex, "Codex returned no rate limits")
        }
        let account = (try? session.call(method: "account/read")) as? [String: Any]
        return codexReport(limits: limits, account: account, now: now)
    }

    enum ResetCreditOutcome: String, Equatable, Sendable {
        case reset
        case nothingToReset
        case noCredit
        case alreadyRedeemed
    }

    /// Redeems one Codex rate-limit reset card via `codex app-server`.
    /// Called strictly on explicit user confirmation.
    static func consumeCodexResetCredit(
        executable: String,
        environment: [String: String],
        idempotencyKey: String = UUID().uuidString
    ) throws -> ResetCreditOutcome {
        let session = AgentQuotaCodexSession(executablePath: executable, environment: environment)
        defer { session.shutdown() }
        try session.start()
        let result = try session.call(
            method: "account/rateLimitResetCredit/consume",
            params: ["idempotencyKey": idempotencyKey]
        )
        guard let object = result as? [String: Any],
              let raw = object["outcome"] as? String,
              let outcome = ResetCreditOutcome(rawValue: raw) else {
            throw AgentQuotaCLI.Failure(message: "Unexpected response from codex app-server")
        }
        return outcome
    }

    /// Pure mapping of `account/rateLimits/read` and `account/read` results.
    static func codexReport(
        limits: [String: Any],
        account: [String: Any]?,
        now: Date
    ) -> AgentQuotaReport {
        var windows: [AgentQuotaWindow] = []
        let primary = limits["rateLimits"] as? [String: Any]
        windows.append(contentsOf: codexWindows(from: primary))
        for entry in (limits["rateLimitsByLimitId"] as? [String: Any] ?? [:]).values {
            guard let entry = entry as? [String: Any] else { continue }
            let name = entry["limitName"] as? String ?? entry["limitId"] as? String
            guard let name, (primary?["limitId"] as? String) != (entry["limitId"] as? String) else { continue }
            windows.append(contentsOf: codexWindows(from: entry, group: name))
        }

        var plan = (primary?["planType"] as? String) ?? (primary?["plan_type"] as? String)
        var accountLabel: String?
        if let info = account?["account"] as? [String: Any] {
            accountLabel = info["email"] as? String
            plan = (info["planType"] as? String) ?? (info["plan_type"] as? String) ?? plan
        }

        let credits = codexCredits(from: primary)
        let resets = limits["rateLimitResetCredits"] as? [String: Any]
        let resetCount = resets?["availableCount"] as? Int

        guard !windows.isEmpty else {
            return .unavailable(.codex, "Codex reported no rate limits")
        }
        return AgentQuotaReport(
            agent: .codex,
            availability: .available,
            source: .cli,
            planLabel: plan.map(formatPlanLabel),
            accountLabel: accountLabel,
            windows: windows,
            credits: credits,
            resetCreditsCount: (resetCount ?? 0) > 0 ? resetCount : nil,
            readAt: now
        )
    }

    /// Supports both camelCase (`codex app-server`) and snake_case (local JSONL).
    static func codexWindows(from snapshot: [String: Any]?, group: String? = nil) -> [AgentQuotaWindow] {
        guard let snapshot else { return [] }
        return [("primary", snapshot["primary"]), ("secondary", snapshot["secondary"])]
            .compactMap { slot, value in
                guard let value = value as? [String: Any] else { return nil }
                let minutes = (value["windowDurationMins"] as? Int)
                    ?? (value["window_minutes"] as? Int)
                let used = doubleValue(value["usedPercent"])
                    ?? doubleValue(value["used_percent"])
                let resets = doubleValue(value["resetsAt"])
                    ?? doubleValue(value["resets_at"])
                guard used != nil || resets != nil else { return nil }
                let kind = windowKind(minutes: minutes)
                let scoped = group.map { "\($0) · " }
                return AgentQuotaWindow(
                    id: group.map { "\($0):\(slot)" } ?? slot,
                    label: (scoped ?? "") + windowLabel(kind: kind, minutes: minutes),
                    shortLabel: windowShortLabel(kind: kind, minutes: minutes),
                    kind: kind,
                    usedPercent: used,
                    resetsAt: resets.map { Date(timeIntervalSince1970: $0) },
                    group: group
                )
            }
    }

    private static func codexCredits(from primary: [String: Any]?) -> AgentQuotaCredits? {
        guard let credit = primary?["credits"] as? [String: Any],
              let balance = credit["balance"] as? String else {
            return nil
        }
        let numericBalance = Double(
            balance
                .replacingOccurrences(of: "$", with: "")
                .replacingOccurrences(of: ",", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        )
        if let numericBalance, numericBalance <= 0 {
            return nil
        }
        let hasCredits = (credit["has_credits"] as? Bool) ?? (credit["hasCredits"] as? Bool)
        if hasCredits == false, numericBalance == nil || (numericBalance ?? 0) <= 0 {
            return nil
        }
        return AgentQuotaCredits(label: "Credits", value: balance, detail: nil)
    }

    private static func formatPlanLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
    }

    static func windowKind(minutes: Int?) -> AgentQuotaWindow.Kind {
        switch minutes {
        case sessionWindowMinutes: .session
        case weeklyWindowMinutes: .weekly
        default: .other
        }
    }

    static func windowLabel(kind: AgentQuotaWindow.Kind, minutes: Int?) -> String {
        switch kind {
        case .session: "5-hour"
        case .weekly: "Weekly"
        case .other: minutes.map { "\($0 / 60)-hour" } ?? "Limit"
        }
    }

    static func windowShortLabel(kind: AgentQuotaWindow.Kind, minutes: Int?) -> String {
        switch kind {
        case .session: "5h"
        case .weekly: "wk"
        case .other: minutes.map { "\($0 / 60)h" } ?? ""
        }
    }

    // MARK: - Antigravity

    /// Runs `agy usage --json`. By default called only on explicit user click
    /// unless `agents.antigravityManualQuota` is disabled in Settings.
    static func readAntigravity(
        executable: String,
        environment: [String: String],
        now: Date
    ) throws -> AgentQuotaReport {
        let data = try AgentQuotaCLI.run(
            executable: executable,
            arguments: ["usage", "--json"],
            environment: environment,
            timeout: 25
        )
        return antigravityReport(
            from: data,
            accountEmail: localAntigravityAccountEmail(environment: environment),
            now: now
        )
    }

    /// Reads the currently signed-in Antigravity email from non-secret local
    /// CLI log or desktop app storage (never reads OAuth tokens).
    static func localAntigravityAccountEmail(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> String? {
        let cliDir = homeDirectory
            .appendingPathComponent(".gemini", isDirectory: true)
            .appendingPathComponent("antigravity-cli", isDirectory: true)
        if let email = antigravityEmailFromLogs(in: cliDir) {
            return email
        }
        let appStorageCandidates = [
            homeDirectory
                .appendingPathComponent("Library/Application Support/Antigravity/app_storage.json"),
            homeDirectory
                .appendingPathComponent(".config/Antigravity/app_storage.json"),
        ]
        for url in appStorageCandidates {
            if let email = antigravityEmailFromAppStorage(at: url) {
                return email
            }
        }
        return nil
    }

    static func antigravityEmailFromAppStorage(at url: URL) -> String? {
        guard let data = try? Data(contentsOf: url),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let email = root["agy.onboarding.lastLoginUsername"] as? String else {
            return nil
        }
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.contains("@") ? trimmed : nil
    }

    static func antigravityEmailFromLogs(in cliDirectory: URL) -> String? {
        var candidates: [URL] = [cliDirectory.appendingPathComponent("cli.log")]
        let logDir = cliDirectory.appendingPathComponent("log", isDirectory: true)
        if let entries = try? FileManager.default.contentsOfDirectory(
            at: logDir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) {
            let cliLogs = entries
                .filter { $0.lastPathComponent.hasPrefix("cli-") && $0.pathExtension == "log" }
                .sorted { lhs, rhs in
                    let lDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    let rDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    return lDate > rDate
                }
            candidates.append(contentsOf: cliLogs.prefix(5))
        }
        for url in candidates {
            guard let text = readPrefixString(at: url, maxBytes: 128 * 1024),
                  let email = parseAntigravityEmail(fromLogText: text) else {
                continue
            }
            return email
        }
        return nil
    }

    static func parseAntigravityEmail(fromLogText text: String) -> String? {
        for line in text.split(separator: "\n", omittingEmptySubsequences: true).reversed() {
            if let marker = line.range(of: "applyAuthResult: email=") {
                let tail = line[marker.upperBound...]
                let candidate = String(tail.prefix { $0 != "," && !$0.isWhitespace })
                if candidate.contains("@") { return candidate }
            }
            if let marker = line.range(of: "authenticated successfully as ") {
                let tail = line[marker.upperBound...]
                let candidate = String(tail.prefix { !$0.isWhitespace })
                if candidate.contains("@") { return candidate }
            }
        }
        return nil
    }

    private static func readPrefixString(at url: URL, maxBytes: Int) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: maxBytes), !data.isEmpty else { return nil }
        for trailing in 0...3 where data.count > trailing {
            if let text = String(bytes: data.dropLast(trailing), encoding: .utf8) {
                return text
            }
        }
        return nil
    }

    struct AntigravityBannerInfo: Equatable, Sendable {
        let email: String
        let planLabel: String
    }

    /// Parses the startup banner rendered by `agy` in a terminal viewport, e.g.:
    /// ```
    /// Antigravity CLI 1.5.24
    /// user@example.com (Google AI Ultra)
    /// ```
    /// Returns nil silently if the banner has scrolled away or uses an unknown format.
    static func parseAntigravityBanner(from text: String) -> AntigravityBannerInfo? {
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        var latest: AntigravityBannerInfo?
        for index in lines.indices where lines[index].hasPrefix("Antigravity CLI") {
            let searchEnd = min(lines.count, index + 4)
            for candidateIndex in (index + 1)..<searchEnd {
                let line = lines[candidateIndex]
                guard !line.isEmpty else { continue }
                if let parsed = parseBannerAccountLine(line) {
                    latest = parsed
                    break
                }
            }
        }
        return latest
    }

    private static func parseBannerAccountLine(_ line: String) -> AntigravityBannerInfo? {
        guard let openParen = line.firstIndex(of: "("),
              let closeParen = line.lastIndex(of: ")"),
              openParen < closeParen else {
            return nil
        }
        let email = line[..<openParen].trimmingCharacters(in: .whitespaces)
        guard email.contains("@"), !email.contains(where: \.isWhitespace) else {
            return nil
        }
        let rawPlan = line[line.index(after: openParen)..<closeParen]
            .trimmingCharacters(in: .whitespaces)
        guard !rawPlan.isEmpty else { return nil }
        return AntigravityBannerInfo(
            email: email,
            planLabel: formatAntigravityPlanLabel(rawPlan)
        )
    }

    static func formatAntigravityPlanLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        let stripped: String
        if trimmed.lowercased().hasPrefix("google ai ") {
            stripped = String(trimmed.dropFirst("google ai ".count))
                .trimmingCharacters(in: .whitespaces)
        } else {
            stripped = trimmed
        }
        return formatPlanLabel(stripped.isEmpty ? trimmed : stripped)
    }

    static func antigravityReport(
        from data: Data,
        accountEmail: String? = nil,
        now: Date
    ) -> AgentQuotaReport {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .unavailable(.antigravity, "agy returned no JSON")
        }
        guard (root["status"] as? String) == "SUCCESS" else {
            let reason = (root["error"] as? String) ?? (root["response"] as? String)
                ?? (root["status"] as? String) ?? "agy usage failed"
            return .unavailable(.antigravity, reason)
        }
        guard let command = root["command"] as? [String: Any],
              let payload = command["data"] as? [String: Any],
              let groups = payload["groups"] as? [[String: Any]] else {
            return .unavailable(.antigravity, "agy reported no quota")
        }

        let includeGroup = groups.count > 1
        var windows: [AgentQuotaWindow] = []
        for group in groups {
            let rawName = (group["name"] as? String) ?? ""
            let groupName = groupLabel(rawName)
            for bucket in (group["buckets"] as? [[String: Any]]) ?? [] {
                guard let id = bucket["id"] as? String else { continue }
                let window = (bucket["window"] as? String) ?? ""
                let disabled = (bucket["disabled"] as? Bool) == true
                let remaining = doubleValue(bucket["remaining_fraction"])
                guard !disabled, let remaining else {
                    windows.append(AgentQuotaWindow(
                        id: id,
                        label: groupName.isEmpty ? window : "\(groupName) · \(window)",
                        shortLabel: shortLabel(group: includeGroup ? groupName : "", window: window),
                        kind: kind(window: window),
                        usedPercent: nil,
                        group: groupName.isEmpty ? nil : groupName,
                        isEnabled: false
                    ))
                    continue
                }
                windows.append(AgentQuotaWindow(
                    id: id,
                    label: groupName.isEmpty ? window : "\(groupName) · \(window)",
                    shortLabel: shortLabel(group: includeGroup ? groupName : "", window: window),
                    kind: kind(window: window),
                    usedPercent: (1 - min(1, max(0, remaining))) * 100,
                    resetsAt: (bucket["reset_time"] as? String).flatMap(parseISO8601),
                    group: groupName.isEmpty ? nil : groupName
                ))
            }
        }
        guard !windows.isEmpty else {
            return .unavailable(.antigravity, "agy reported no quota")
        }
        let account = (payload["email"] as? String)
            ?? (payload["account"] as? String)
            ?? (root["email"] as? String)
            ?? accountEmail
        let rawPlan = (payload["tier"] as? String)
            ?? (payload["plan"] as? String)
            ?? (root["tier"] as? String)
            ?? (root["plan"] as? String)
        let normalizedAccount = account?.trimmingCharacters(in: .whitespacesAndNewlines)
        return AgentQuotaReport(
            agent: .antigravity,
            availability: .available,
            source: .cli,
            planLabel: rawPlan.map(formatPlanLabel),
            accountLabel: normalizedAccount?.isEmpty == false ? normalizedAccount : nil,
            windows: windows,
            readAt: now
        )
    }

    static func groupLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = trimmed.range(of: "models", options: [.caseInsensitive, .backwards]) else {
            return trimmed
        }
        return String(trimmed[trimmed.startIndex..<range.lowerBound])
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func kind(window: String) -> AgentQuotaWindow.Kind {
        switch window.trimmingCharacters(in: .whitespaces).lowercased() {
        case "5h": .session
        case "weekly": .weekly
        default: .other
        }
    }

    static func shortLabel(group: String, window: String) -> String {
        let period = switch window.trimmingCharacters(in: .whitespaces).lowercased() {
        case "weekly": "wk"
        case "monthly": "mo"
        default: window.trimmingCharacters(in: .whitespaces)
        }
        return group.isEmpty ? period : "\(group) \(period)"
    }

    // MARK: - Claude

    static func readClaude(
        cacheURL: URL,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        now: Date
    ) throws -> AgentQuotaReport {
        guard let data = try? Data(contentsOf: cacheURL) else {
            return .unavailable(.claude, "Claude status line has not reported yet")
        }
        return claudeReport(
            from: data,
            accountEmail: localClaudeAccountEmail(environment: environment),
            now: now
        )
    }

    static func localClaudeAccountEmail(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> String? {
        let candidates = [
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude.json"),
            AgentQuotaClaudeStatusLine.claudeConfigDirectory(environment: environment)
                .appendingPathComponent(".claude.json"),
        ]
        for url in candidates {
            guard let data = try? Data(contentsOf: url),
                  let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let account = root["oauthAccount"] as? [String: Any],
                  let email = account["emailAddress"] as? String else {
                continue
            }
            let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return nil
    }

    static func claudeReport(
        from data: Data,
        accountEmail: String? = nil,
        now: Date
    ) -> AgentQuotaReport {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .unavailable(.claude, "Claude status line cache is unreadable")
        }
        guard let limits = root["rate_limits"] as? [String: Any] else {
            return .unavailable(.claude, "This Claude plan does not report rate limits")
        }

        var windows: [AgentQuotaWindow] = []
        for (key, kind, label, short) in [
            ("five_hour", AgentQuotaWindow.Kind.session, "5-hour", "5h"),
            ("seven_day", .weekly, "Weekly", "wk"),
        ] {
            guard let value = limits[key] as? [String: Any] else { continue }
            let used = doubleValue(value["used_percentage"])
            let resets = value["resets_at"].flatMap(epochDate)
            windows.append(AgentQuotaWindow(
                id: key,
                label: label,
                shortLabel: short,
                kind: kind,
                usedPercent: used,
                resetsAt: resets
            ))
        }
        guard !windows.isEmpty else {
            return .unavailable(.claude, "Claude reported no rate limits")
        }

        let model = root["model"] as? [String: Any]
        let email = accountEmail?.trimmingCharacters(in: .whitespacesAndNewlines)
        let accountLabel = (email?.isEmpty == false ? email : nil)
            ?? (model?["display_name"] as? String)
        return AgentQuotaReport(
            agent: .claude,
            availability: .available,
            source: .statusLine,
            planLabel: subscriptionLabel(root),
            accountLabel: accountLabel,
            windows: windows,
            readAt: cacheWriteDate(root) ?? now
        )
    }

    static func subscriptionLabel(_ root: [String: Any]) -> String? {
        guard let type = root["subscription_type"] as? String, !type.isEmpty else { return nil }
        return type.prefix(1).uppercased() + type.dropFirst()
    }

    static func cacheWriteDate(_ root: [String: Any]) -> Date? {
        guard let written = root["recorded_at"] as? String else { return nil }
        return parseISO8601(written)
    }

    static func epochDate(_ value: Any) -> Date? {
        if let seconds = doubleValue(value) { return Date(timeIntervalSince1970: seconds) }
        if let text = value as? String { return parseISO8601(text) }
        return nil
    }

    static func parseISO8601(_ text: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }

    private static func doubleValue(_ raw: Any?) -> Double? {
        if let value = raw as? Double { return value }
        if let value = raw as? Int { return Double(value) }
        if let value = raw as? NSNumber { return value.doubleValue }
        return nil
    }
}
