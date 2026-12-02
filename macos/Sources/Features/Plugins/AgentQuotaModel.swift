import Foundation

/// One metered quota window a vendor reports for a subscription.
///
/// A window is always expressed as *used* percent so bars and tones share one
/// direction; vendors that report a remaining fraction are converted once in
/// their provider.
struct AgentQuotaWindow: Equatable, Sendable, Identifiable, Codable {
    enum Kind: String, Equatable, Sendable, Codable {
        case session
        case weekly
        case other
    }

    let id: String
    let label: String
    let shortLabel: String
    let kind: Kind
    /// Percent of the window already consumed, clamped to `0...100`. `nil` when
    /// the vendor reported no usable percentage (e.g. a disabled lane).
    let usedPercent: Double?
    let resetsAt: Date?
    /// Optional model group, e.g. Antigravity's "Gemini" vs "Claude and GPT".
    let group: String?
    let isEnabled: Bool

    init(
        id: String,
        label: String,
        shortLabel: String = "",
        kind: Kind = .other,
        usedPercent: Double?,
        resetsAt: Date? = nil,
        group: String? = nil,
        isEnabled: Bool = true
    ) {
        self.id = id
        self.label = label
        self.shortLabel = shortLabel
        self.kind = kind
        self.usedPercent = usedPercent.map { min(100, max(0, $0)) }
        self.resetsAt = resetsAt
        self.group = group
        self.isEnabled = isEnabled
    }

    var remainingPercent: Double? {
        usedPercent.map { max(0, min(100, 100 - $0)) }
    }

    /// Healthy below 70% used, warning at 70%..90%, danger past 90%.
    var tone: AgentQuotaTone {
        guard let usedPercent else { return .neutral }
        if usedPercent > 90 { return .danger }
        if usedPercent >= 70 { return .warning }
        return .healthy
    }
}

enum AgentQuotaTone: Equatable, Sendable {
    case healthy
    case warning
    case danger
    case neutral
}

/// A vendor balance with no known limit, e.g. Codex credits.
struct AgentQuotaCredits: Equatable, Sendable, Codable {
    let label: String
    let value: String
    let detail: String?
}

/// Everything OMG knows about one agent's subscription quota at one moment.
struct AgentQuotaReport: Equatable, Sendable, Identifiable, Codable {
    enum Availability: Equatable, Sendable, Codable {
        case available
        /// Waiting for an explicit user click (used by Antigravity so OMG never
        /// invokes `agy -p` automatically in the background).
        case awaitingManualTrigger
        /// Claude status line is not installed yet; the user can opt in.
        case claudeStatusLineNotEnabled
        case unavailable(String)

        var isAvailable: Bool { self == .available }
    }

    enum Source: String, Equatable, Sendable, Codable {
        case localTranscript
        case cli
        case statusLine
    }

    let agent: SupportedAgent
    var availability: Availability
    var source: Source?
    var planLabel: String?
    var accountLabel: String?
    var windows: [AgentQuotaWindow]
    var credits: AgentQuotaCredits?
    /// Number of available rate-limit reset credits (e.g. Codex reset cards).
    var resetCreditsCount: Int?
    var readAt: Date?

    var id: String { agent.rawValue }

    init(
        agent: SupportedAgent,
        availability: Availability = .available,
        source: Source? = nil,
        planLabel: String? = nil,
        accountLabel: String? = nil,
        windows: [AgentQuotaWindow] = [],
        credits: AgentQuotaCredits? = nil,
        resetCreditsCount: Int? = nil,
        readAt: Date? = nil
    ) {
        self.agent = agent
        self.availability = availability
        self.source = source
        self.planLabel = planLabel
        self.accountLabel = accountLabel
        self.windows = windows
        self.credits = credits
        self.resetCreditsCount = resetCreditsCount
        self.readAt = readAt
    }

    static func unavailable(_ agent: SupportedAgent, _ reason: String) -> Self {
        Self(agent: agent, availability: .unavailable(reason))
    }

    static func awaitingManualTrigger(_ agent: SupportedAgent) -> Self {
        Self(agent: agent, availability: .awaitingManualTrigger)
    }

    static func claudeStatusLineNotEnabled() -> Self {
        Self(agent: .claude, availability: .claudeStatusLineNotEnabled)
    }
}

enum AgentQuotaFormat {
    static func resetCountdown(to date: Date, now: Date) -> String? {
        let interval = date.timeIntervalSince(now)
        guard interval > 0 else { return nil }
        let minutes = Int(interval / 60)
        if minutes < 60 { return "\(max(1, minutes))m" }
        let hours = minutes / 60
        if hours < 24 {
            let remainder = minutes % 60
            return remainder == 0 ? "\(hours)h" : "\(hours)h\(remainder)m"
        }
        let days = hours / 24
        let remainder = hours % 24
        return remainder == 0 ? "\(days)d" : "\(days)d\(remainder)h"
    }

    static func percent(_ value: Double) -> String {
        "\(Int(value.rounded()))%"
    }
}
