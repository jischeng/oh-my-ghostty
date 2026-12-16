import AppKit
import Foundation

enum SupportedAgent: String, CaseIterable, Codable, Identifiable, Sendable {
    case codex
    case claude
    case pi
    case qoder
    case qodercn
    case reasonix
    case omp
    case opencode
    case amp
    case antigravity
    case cline
    case copilot
    case crush
    case cursor
    case devin
    case droid
    case grok
    case hermes
    case kimi
    case qwen
    case trae

    var id: String { rawValue }
    var definition: AgentDefinition { AgentCatalog.shared.definition(for: self) }
    var displayName: String { definition.displayName }
    var assetName: String { definition.iconAsset }
    /// Tab-only monochrome silhouette. Falls back to `assetName` when the
    /// manifest declares no glyph, so every agent renders one uniform shape.
    var glyphAssetName: String { definition.iconGlyph ?? definition.iconAsset }
    var icon: PluginTabIcon { .init(kind: .bundledAsset, name: glyphAssetName) }

    func normalizedTitle(_ title: String) -> String {
        switch self {
        case .codex, .qoder, .qodercn, .reasonix, .opencode, .amp, .antigravity,
             .cline, .copilot, .crush, .cursor, .devin, .droid, .grok, .hermes,
             .kimi, .qwen, .trae:
            return title
        case .claude:
            guard title.contains("Claude Code") else { return title }
            let trimmed = title.drop(while: { character in
                character.isWhitespace || character == "✳" || character == "✻" ||
                    character == "✶" || character == "*"
            })
            return trimmed.isEmpty ? displayName : String(trimmed)
        case .pi, .omp:
            let prefixes = ["π - ", "Pi - ", "pi - ", "OMP - ", "omp - "]
            guard let prefix = prefixes.first(where: { title.hasPrefix($0) }) else {
                return title
            }
            let normalized = title.dropFirst(prefix.count)
                .trimmingCharacters(in: .whitespaces)
            return normalized.isEmpty ? displayName : normalized
        }
    }
}

struct AgentConversationID: Codable, Equatable, Hashable, Sendable {
    let rawValue: String

    init?(_ rawValue: String) {
        guard !rawValue.isEmpty,
              rawValue.utf8.count <= 128,
              rawValue.unicodeScalars.allSatisfy({ scalar in
                  let value = scalar.value
                  return (48...57).contains(value) ||
                      (65...90).contains(value) ||
                      (97...122).contains(value) ||
                      scalar == "." || scalar == "_" || scalar == "-"
              }) else { return nil }
        self.rawValue = rawValue
    }

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        guard let validated = Self(value) else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath,
                debugDescription: "Invalid agent conversation ID"
            ))
        }
        self = validated
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

enum AgentExecutionScope: String, Codable, Sendable {
    case local
    case remote
}

struct AgentResumeDescriptor: Codable, Equatable, Sendable {
    static let currentVersion = 1

    let version: Int
    let agent: SupportedAgent
    var conversationID: AgentConversationID?
    let scope: AgentExecutionScope
    var workingDirectory: String?
    var sshReplay: SSHReplayDescriptor?
    /// History-provided fallback, independent of a user's explicit tab name.
    var restoredTitle: String?

    init(
        agent: SupportedAgent,
        conversationID: AgentConversationID? = nil,
        scope: AgentExecutionScope,
        workingDirectory: String?,
        sshReplay: SSHReplayDescriptor? = nil,
        restoredTitle: String? = nil
    ) {
        self.version = Self.currentVersion
        self.agent = agent
        self.conversationID = conversationID
        self.scope = scope
        self.workingDirectory = workingDirectory
        self.sshReplay = sshReplay
        self.restoredTitle = restoredTitle
    }

    var isValid: Bool {
        version == Self.currentVersion &&
            (workingDirectory.map { !$0.contains("\0") && $0.utf8.count <= 4_096 } ?? true) &&
            (restoredTitle.map { !$0.contains("\0") && $0.utf8.count <= 4_096 } ?? true)
    }

    func restorationCommand(
        executablePath: String,
        verifyLocalStore: Bool = true
    ) -> String? {
        guard isValid else { return nil }
        switch scope {
        case .local:
            return localCommand(verifyStore: verifyLocalStore)
        case .remote:
            guard let sshReplay else { return nil }
            let resumableConversation = agent.definition.resume.resumeArguments.isEmpty
                ? nil
                : conversationID
            // When the conversation ID is gone (agent exited back to a remote
            // shell), reconnect SSH without restarting the agent so the pane
            // restores to the remote shell instead of a local one.
            return sshReplay.command(
                executablePath: executablePath,
                remoteWorkingDirectory: workingDirectory,
                remoteAgent: resumableConversation != nil ? agent : nil,
                conversationID: resumableConversation
            )
        }
    }

    private func localCommand(verifyStore: Bool) -> String? {
        guard scope == .local else { return nil }
        let definition = agent.definition
        var argv = [definition.command]
        let hasStoreProbe = definition.resume.store != nil ||
            definition.resume.discover != nil ||
            definition.resume.commandDiscovery != nil
        if let conversationID,
           !verifyStore || !hasStoreProbe || definition.resume.discover != nil ||
           definition.resume.commandDiscovery != nil ||
           AgentConversationStore.contains(
               agent: agent,
               conversationID: conversationID
           ) {
            argv.append(contentsOf: definition.resume.resumeArguments.map {
                $0.replacingOccurrences(of: "{id}", with: conversationID.rawValue)
            })
        }
        guard argv.allSatisfy({ !$0.isEmpty && !$0.contains("\0") }) else {
            return nil
        }
        let invocation = argv.map(Self.shellQuote).joined(separator: " ")
        // Ghostty executes surface commands through /bin/sh, whose PATH does
        // not include shell-managed tools (Homebrew, mise, npm, etc.). Run the
        // allowlisted Agent invocation inside the user's login+interactive
        // shell so its normal PATH is available. When the Agent exits, the
        // outer /bin/sh replaces itself with a login shell so the pane remains
        // usable instead of showing a child-exited message.
        let shell = "\"${SHELL:-/bin/zsh}\""
        return "\(shell) -l -i -c \(Self.shellQuote(invocation)); " +
            "exec \(shell) -l"
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

struct AgentDefinition: Codable, Equatable, Sendable {
    struct ProcessSpec: Codable, Equatable, Sendable {
        let executables: [String]
        let runtimeMarkers: [String]
    }

    struct ResumeSpec: Codable, Equatable, Sendable {
        struct Store: Codable, Equatable, Sendable {
            let root: String
            let entryPattern: String
        }

        struct CommandDiscovery: Codable, Equatable, Sendable {
            let executable: String
            let arguments: [String]
            let listKey: String
            let idKey: String
            let createdAtKey: String
        }

        struct Discovery: Codable, Equatable, Sendable {
            enum Format: String, Codable, Sendable {
                case json
                case jsonl
            }

            let root: String
            /// Extra stores holding the same record format, such as Codex's
            /// compressed `archived_sessions` directory.
            let additionalRoots: [String]?
            let format: Format
            let idKeyPath: String
            let cwdKeyPath: String
        }

        let createArguments: [String]?
        let resumeArguments: [String]
        /// The Agent's own fork invocation, with `{id}` for the source
        /// conversation. nil when the CLI has no verified native fork.
        let forkArguments: [String]?
        let store: Store?
        let discover: Discovery?
        let commandDiscovery: CommandDiscovery?
        let seed: String?
    }

    struct HookSpec: Codable, Equatable, Sendable {
        enum Kind: String, Codable, Sendable {
            case none
            case json
            case plugin
            case toml
            case scripts
            /// Marker-delimited YAML block holding shell commands, used by Agents
            /// whose lifecycle hooks live in a YAML config but offer no programmatic
            /// API (Hermes `hooks:`).
            case yaml
        }

        enum Dialect: String, CaseIterable, Codable, Sendable {
            case amp
            case antigravity
            case cline
            case copilot
            case cursor
            case flat
            case kimi
            case nested
            case opencode
            case pi
        }

        struct Event: Codable, Equatable, Sendable {
            let name: String
            let state: TabActivityState?
            let matcher: String?
        }

        let kind: Kind
        let dialect: Dialect?
        let path: String
        let conversationField: String?
        let transcriptField: String?
        let toolField: String?
        let promptTitleField: String?
        let events: [Event]
    }

    struct StatusSpec: Codable, Equatable, Sendable {
        let working: [String]?
        let attention: [String]?
    }

    struct NativeStatusCapabilities: Codable, Equatable, Sendable {
        let osc7501: Bool
        let osc7501Blocked: Bool
        let osc7501TracksBackground: Bool
        let tap: Bool

        init(
            osc7501: Bool = false,
            osc7501Blocked: Bool = false,
            osc7501TracksBackground: Bool = false,
            tap: Bool = false
        ) {
            self.osc7501 = osc7501
            self.osc7501Blocked = osc7501Blocked
            self.osc7501TracksBackground = osc7501TracksBackground
            self.tap = tap
        }

        private enum CodingKeys: String, CodingKey {
            case osc7501
            case osc7501Blocked
            case osc7501TracksBackground
            case tap
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.osc7501 = try container.decodeIfPresent(Bool.self, forKey: .osc7501) ?? false
            self.osc7501Blocked = try container.decodeIfPresent(Bool.self, forKey: .osc7501Blocked) ?? false
            self.osc7501TracksBackground = try container.decodeIfPresent(
                Bool.self,
                forKey: .osc7501TracksBackground
            ) ?? false
            self.tap = try container.decodeIfPresent(Bool.self, forKey: .tap) ?? false
        }
    }

    let id: String
    let displayName: String
    let command: String
    /// The agent's identity mark, rendered by Settings and the Inspector. Must be a
    /// monochrome template so those surfaces follow the system foreground colour.
    let iconAsset: String
    /// Optional additional silhouette for tab presentation, where the host tints
    /// the alpha channel by activity state. Raster brand art with an opaque
    /// background tints into a solid block, so an agent that needs a different tab
    /// shape declares a transparent glyph here; otherwise tabs reuse `iconAsset`.
    let iconGlyph: String?
    let opticalScale: Double?
    let process: ProcessSpec
    let resume: ResumeSpec
    let hook: HookSpec
    let nativeStatus: NativeStatusCapabilities?
    let status: StatusSpec?
    let titleStatus: StatusSpec?

    var supportsNativeOSC7501Blocked: Bool {
        nativeStatus?.osc7501Blocked == true
    }

    var nativeOSC7501TracksBackground: Bool {
        nativeStatus?.osc7501TracksBackground == true
    }

    var iconScale: CGFloat {
        CGFloat(min(max(opticalScale ?? 0.86, 0.7), 1.1))
    }

    var expandedHookURL: URL {
        URL(fileURLWithPath: (hook.path as NSString).expandingTildeInPath)
    }

    static func fallback(_ agent: SupportedAgent) -> AgentDefinition {
        AgentDefinition(
            id: agent.rawValue,
            displayName: agent.rawValue.capitalized,
            command: agent.rawValue,
            iconAsset: "AgentOpenAI",
            iconGlyph: nil,
            opticalScale: 0.86,
            process: .init(executables: [agent.rawValue], runtimeMarkers: []),
            resume: .init(
                createArguments: nil,
                resumeArguments: [],
                forkArguments: nil,
                store: nil,
                discover: nil,
                commandDiscovery: nil,
                seed: nil
            ),
            hook: .init(
                kind: .none,
                dialect: nil,
                path: "",
                conversationField: nil,
                transcriptField: nil,
                toolField: nil,
                promptTitleField: nil,
                events: []
            ),
            nativeStatus: agent == .antigravity
                ? .init(
                    osc7501: true,
                    osc7501Blocked: true,
                    osc7501TracksBackground: true,
                    tap: false
                )
                : nil,
            status: nil,
            titleStatus: nil
        )
    }
}

enum AgentTitleStatusReconciler {
    /// Claude Code animates its title between the idle and the working glyph
    /// while a turn runs, so in Tier 3 (title-only fallback without OSC 7501 or
    /// Hook ownership) the idle form must persist before clearing `working`.
    static let idleConfirmationDelay: TimeInterval = 2

    static func nextState(
        status: AgentDefinition.StatusSpec?,
        title: String,
        current: TabActivityState?,
        typedHookOwnsContext: Bool,
        hookSupportsAttention: Bool = true
    ) -> TabActivityState? {
        guard let status else { return nil }
        if typedHookOwnsContext {
            // Strict authority tiering: Tier 3 title heuristics are hard-disabled
            // whenever a typed Tier 2 Hook / omgd context owns the pane.
            _ = hookSupportsAttention
            return nil
        }
        let detected = AgentScreenStatusDetector.detect(status: status, text: title)
        if let detected, detected != .idle {
            return current == detected ? nil : detected
        }
        guard detected == .idle else { return nil }
        return (current == .working || current == .needsAttention) ? .idle : nil
    }
}

/// Tracks Tier 3 terminal-title idle persistence when neither OSC 7501 nor a
/// typed Hook context owns the pane. Never uses blind stall timeouts.
struct AgentTitleIdleWatcher: Equatable, Sendable {
    private(set) var detected: TabActivityState?
    private(set) var idleSince: Date?

    mutating func observe(
        title: String,
        status: AgentDefinition.StatusSpec?,
        now: Date
    ) {
        let detected = AgentScreenStatusDetector.detect(status: status, text: title)
        if detected == .idle {
            // Only a continuous explicit idle title counts; any working or
            // attention glyph restarts the confirmation window.
            if self.detected != .idle { idleSince = now }
        } else {
            idleSince = nil
        }
        self.detected = detected
    }

    /// True once an explicit idle title (from a manifest that defines `working`
    /// patterns) persists continuously for `delay`. A stalled working spinner
    /// never confirms idle.
    func confirmsIdle(now: Date, delay: TimeInterval) -> Bool {
        guard detected == .idle, let idleSince else { return false }
        return now.timeIntervalSince(idleSince) >= delay
    }

    mutating func reset() {
        detected = nil
        idleSince = nil
    }
}

enum AgentScreenStatusDetector {
    static func detect(
        definition: AgentDefinition,
        screen: String
    ) -> TabActivityState? {
        detect(status: definition.status, text: screen)
    }

    static func detect(
        status: AgentDefinition.StatusSpec?,
        text: String
    ) -> TabActivityState? {
        guard let status else { return nil }
        if status.attention?.contains(where: {
            text.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil
        }) == true { return .needsAttention }
        if status.working?.contains(where: {
            text.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil
        }) == true { return .working }
        guard status.working?.isEmpty == false else { return nil }
        return .idle
    }
}

final class AgentCatalog: @unchecked Sendable {
    static let shared = AgentCatalog()

    private let definitions: [SupportedAgent: AgentDefinition]

    init(bundle: Bundle = .main) {
        let assetNames: [SupportedAgent: String] = [
            .codex: "AgentCodexManifest",
            .claude: "AgentClaudeManifest",
            .pi: "AgentPiManifest",
            .qoder: "AgentQoderManifest",
            .qodercn: "AgentQoderCNManifest",
            .reasonix: "AgentReasonixManifest",
            .omp: "AgentOMPManifest",
            .opencode: "AgentOpenCodeManifest",
            .amp: "AgentAmpManifest",
            .antigravity: "AgentAntigravityManifest",
            .cline: "AgentClineManifest",
            .copilot: "AgentCopilotManifest",
            .crush: "AgentCrushManifest",
            .cursor: "AgentCursorManifest",
            .devin: "AgentDevinManifest",
            .droid: "AgentDroidManifest",
            .grok: "AgentGrokManifest",
            .hermes: "AgentHermesManifest",
            .kimi: "AgentKimiManifest",
            .qwen: "AgentQwenManifest",
            .trae: "AgentTraeManifest",
        ]
        definitions = Dictionary(uniqueKeysWithValues: SupportedAgent.allCases.map { agent in
            guard let assetName = assetNames[agent],
                  let data = NSDataAsset(name: assetName, bundle: bundle)?.data,
                  let definition = try? JSONDecoder().decode(AgentDefinition.self, from: data),
                  definition.id == agent.rawValue else {
                return (agent, .fallback(agent))
            }
            return (agent, definition)
        })
    }

    func definition(for agent: SupportedAgent) -> AgentDefinition {
        definitions[agent] ?? .fallback(agent)
    }
}
