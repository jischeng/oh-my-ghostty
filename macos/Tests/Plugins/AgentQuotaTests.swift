import Foundation
import Testing
@testable import Ghostty

struct AgentQuotaProviderTests {
    @Test func codexTranscriptUsesLatestNonEmptyRateLimits() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let jsonl = """
        {"timestamp":"2026-11-30T10:00:00.000Z","payload":{"rate_limits":{"plan_type":"pro","primary":{"used_percent":12.0,"window_minutes":300,"resets_at":1800003600},"secondary":{"used_percent":25.0,"window_minutes":10080,"resets_at":1800500000},"credits":{"has_credits":false,"balance":"0"}}}}
        {"timestamp":"2026-11-30T10:05:00.000Z","payload":{"rate_limits":{"plan_type":"pro","primary":null,"secondary":null}}}
        """
        let report = AgentQuotaProviders.codexTranscriptReport(from: Data(jsonl.utf8), now: now)
        #expect(report != nil)
        #expect(report?.availability == .available)
        #expect(report?.source == .localTranscript)
        #expect(report?.planLabel == "Pro")
        #expect(report?.credits == nil)
        #expect(report?.windows.count == 2)
        #expect(report?.windows.first?.label == "5-hour")
        #expect(report?.windows.first?.usedPercent == 12.0)
        #expect(report?.windows.last?.label == "Weekly")
        #expect(report?.windows.last?.usedPercent == 25.0)
    }

    @Test func codexCLIReportMapsCamelCaseAndAccount() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let limits: [String: Any] = [
            "rateLimits": [
                "limitId": "codex",
                "planType": "plus",
                "primary": [
                    "usedPercent": 40,
                    "windowDurationMins": 300,
                    "resetsAt": 1_800_003_600,
                ],
                "secondary": [
                    "usedPercent": 80,
                    "windowDurationMins": 10_080,
                    "resetsAt": 1_800_500_000,
                ],
                "credits": [
                    "hasCredits": true,
                    "balance": "$12.50",
                ],
            ],
            "rateLimitResetCredits": ["availableCount": 2],
        ]
        let account: [String: Any] = [
            "account": ["email": "dev@example.com", "planType": "Pro"],
        ]
        let report = AgentQuotaProviders.codexReport(limits: limits, account: account, now: now)
        #expect(report.availability == .available)
        #expect(report.source == .cli)
        #expect(report.planLabel == "Pro")
        #expect(report.accountLabel == "dev@example.com")
        #expect(report.credits?.value == "$12.50")
        #expect(report.resetCreditsCount == 2)
        #expect(report.windows.count == 2)
        #expect(report.windows[0].tone == .healthy)
        #expect(report.windows[1].tone == .warning)

        let zeroBalanceLimits: [String: Any] = [
            "rateLimits": [
                "primary": ["usedPercent": 0, "windowDurationMins": 10_080],
                "credits": ["hasCredits": true, "balance": "0E-10"],
            ],
        ]
        let zeroReport = AgentQuotaProviders.codexReport(limits: zeroBalanceLimits, account: nil, now: now)
        #expect(zeroReport.credits == nil)
    }

    @Test func antigravityReportConvertsRemainingFraction() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let payload = """
        {
          "status": "SUCCESS",
          "command": {
            "data": {
              "groups": [
                {
                  "name": "Gemini models",
                  "buckets": [
                    {
                      "id": "gemini-5h",
                      "window": "5h",
                      "remaining_fraction": 0.75,
                      "reset_time": "2026-12-02T15:00:00Z"
                    },
                    {
                      "id": "gemini-weekly",
                      "window": "weekly",
                      "disabled": true
                    }
                  ]
                }
              ]
            }
          }
        }
        """
        let report = AgentQuotaProviders.antigravityReport(
            from: Data(payload.utf8),
            accountEmail: "agy@example.com",
            now: now
        )
        #expect(report.availability == .available)
        #expect(report.source == .cli)
        #expect(report.accountLabel == "agy@example.com")
        #expect(report.windows.count == 2)
        #expect(report.windows[0].label == "Gemini · 5h")
        #expect(report.windows[0].usedPercent == 25.0)
        #expect(report.windows[0].remainingPercent == 75.0)
        #expect(report.windows[1].isEnabled == false)
        #expect(report.windows[1].usedPercent == nil)

        let logSample = """
        I1204 13:35:37.209620 1 server_oauth.go:221] applyAuthResult: email=first@example.com, authMethod=consumer
        I1204 13:36:01.000000 1 server_oauth.go:226] OAuth: authenticated successfully as latest@example.com
        """
        #expect(AgentQuotaProviders.parseAntigravityEmail(fromLogText: logSample) == "latest@example.com")

        let bannerSample = """
        Antigravity CLI 1.5.24
        cheng.s.j5439@gmail.com (Google AI Ultra)
        Gemini 4 Neon (Medium)
        ~/code/test/oh-my-ghostty
        """
        #expect(
            AgentQuotaProviders.parseAntigravityBanner(from: bannerSample)
                == .init(email: "cheng.s.j5439@gmail.com", planLabel: "Ultra")
        )
        #expect(AgentQuotaProviders.parseAntigravityBanner(from: "just normal shell output") == nil)
    }

    @Test func claudeReportParsesStatusLineSnapshot() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let payload = """
        {
          "subscription_type": "max",
          "model": { "display_name": "Claude Opus" },
          "recorded_at": "2026-12-02T12:00:00Z",
          "rate_limits": {
            "five_hour": { "used_percentage": 92.5, "resets_at": 1800003600 },
            "seven_day": { "used_percentage": 30, "resets_at": 1800500000 }
          }
        }
        """
        let report = AgentQuotaProviders.claudeReport(from: Data(payload.utf8), now: now)
        #expect(report.availability == .available)
        #expect(report.source == .statusLine)
        #expect(report.planLabel == "Max")
        #expect(report.accountLabel == "Claude Opus")
        #expect(report.windows.count == 2)
        #expect(report.windows[0].tone == .danger)
        #expect(report.windows[1].tone == .healthy)

        let withEmail = AgentQuotaProviders.claudeReport(
            from: Data(payload.utf8),
            accountEmail: "claude@example.com",
            now: now
        )
        #expect(withEmail.accountLabel == "claude@example.com")
        #expect(withEmail.planLabel == "Max")
    }
}

@MainActor
struct AgentQuotaStoreTests {
    actor CallRecorder {
        struct Call: Equatable {
            let agent: SupportedAgent
            let sessionPath: String?
            let conversationID: String?
            let remoteHost: String?
            let manual: Bool
        }
        var calls: [Call] = []
        func record(
            _ agent: SupportedAgent,
            _ sessionPath: String?,
            _ conversationID: String?,
            _ remoteHost: String?,
            _ manual: Bool
        ) {
            calls.append(.init(
                agent: agent,
                sessionPath: sessionPath,
                conversationID: conversationID,
                remoteHost: remoteHost,
                manual: manual
            ))
        }
    }

    @Test func antigravityRespectsManualSettingAndAutoRefreshCache() async {
        let recorder = CallRecorder()
        var currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        var manualOnly = true
        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, conversationID, remoteHost, manual, now in
                await recorder.record(agent, sessionPath, conversationID, remoteHost, manual)
                return AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: .cli,
                    windows: [.init(id: "5h", label: "Gemini · 5h", kind: .session, usedPercent: 20)],
                    readAt: now
                )
            },
            now: { currentDate },
            antigravityManualOnly: { manualOnly }
        )

        store.inspectIfNeeded(for: .antigravity, sessionPath: nil, remoteHost: nil)
        #expect(store.report(for: .antigravity).availability == .awaitingManualTrigger)
        #expect(await recorder.calls.isEmpty)

        store.refreshManually(for: .antigravity, sessionPath: nil, remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await recorder.calls == [
            .init(agent: .antigravity, sessionPath: nil, conversationID: nil, remoteHost: nil, manual: true),
        ])
        #expect(store.report(for: .antigravity).availability == .available)
        #expect(!store.isStale(store.report(for: .antigravity)))

        // With manualOnly disabled, cache is still reused within 15 minutes and auto-refreshed after 15 minutes.
        manualOnly = false
        store.inspectIfNeeded(for: .antigravity, sessionPath: nil, remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await recorder.calls.count == 1)

        currentDate = currentDate.addingTimeInterval(15 * 60 + 1)
        #expect(store.isStale(store.report(for: .antigravity)))
        store.inspectIfNeeded(for: .antigravity, sessionPath: nil, remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await recorder.calls.count == 2)
        #expect(await recorder.calls.last?.manual == false)
    }

    @Test func localAndRemoteHostsHaveIndependentCachesAndDiskPersistence() async throws {
        let recorder = CallRecorder()
        var currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        let cacheURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-quota-cache-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: cacheURL) }

        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, conversationID, remoteHost, manual, now in
                await recorder.record(agent, sessionPath, conversationID, remoteHost, manual)
                let used = remoteHost == nil ? 10.0 : (remoteHost == "user@dev-box" ? 42.0 : 88.0)
                return AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: manual ? .cli : .localTranscript,
                    planLabel: remoteHost ?? "Local",
                    windows: [.init(id: "primary", label: "5-hour", kind: .session, usedPercent: used)],
                    readAt: now
                )
            },
            now: { currentDate },
            cacheURL: cacheURL
        )

        store.inspectIfNeeded(for: .codex, sessionPath: nil, conversationID: "conv-remote", remoteHost: "user@dev-box")
        store.inspectIfNeeded(for: .codex, sessionPath: "/tmp/a.jsonl", remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(60))

        #expect(store.report(for: .codex, remoteHost: nil).windows.first?.usedPercent == 10.0)
        #expect(store.report(for: .codex, remoteHost: "user@dev-box").windows.first?.usedPercent == 42.0)
        #expect(await recorder.calls.count == 2)

        // Second inspect for the same host hits cache; manual refresh forces a new read.
        store.inspectIfNeeded(for: .codex, sessionPath: nil, conversationID: "conv-remote", remoteHost: "user@dev-box")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await recorder.calls.count == 2)

        store.refreshManually(for: .codex, sessionPath: nil, conversationID: "conv-remote", remoteHost: "user@dev-box")
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await recorder.calls.count == 3)
        #expect(await recorder.calls.last == .init(
            agent: .codex,
            sessionPath: nil,
            conversationID: "conv-remote",
            remoteHost: "user@dev-box",
            manual: true
        ))

        // Remote Claude obeys remoteClaudeCacheInterval (60s), avoiding redundant SSH calls.
        store.inspectIfNeeded(for: .claude, sessionPath: nil, remoteHost: "user@dev-box")
        try? await Task.sleep(for: .milliseconds(50))
        store.inspectIfNeeded(for: .claude, sessionPath: nil, remoteHost: "user@dev-box")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await recorder.calls.filter { $0.agent == .claude }.count == 1)

        currentDate = currentDate.addingTimeInterval(61)
        store.inspectIfNeeded(for: .claude, sessionPath: nil, remoteHost: "user@dev-box")
        try? await Task.sleep(for: .milliseconds(50))
        #expect(await recorder.calls.filter { $0.agent == .claude }.count == 2)

        // Disk cache preserves both local and user@host remote entries.
        let reloaded = AgentQuotaStore(
            fetcher: { agent, _, _, _, _, _ in .unavailable(agent, "should not fetch") },
            now: { currentDate },
            cacheURL: cacheURL
        )
        #expect(reloaded.report(for: .codex, remoteHost: nil).windows.first?.usedPercent == 10.0)
        #expect(reloaded.report(for: .codex, remoteHost: "user@dev-box").windows.first?.usedPercent == 42.0)
    }

    @Test func sameAccountSharesCacheAcrossLocalAndSSHWhileDifferentAccountsStayIsolated() async {
        let recorder = CallRecorder()
        var currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        var usedByFetch = 0.0
        var workBoxAccount = "work@company.com"

        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, conversationID, remoteHost, manual, now in
                await recorder.record(agent, sessionPath, conversationID, remoteHost, manual)
                usedByFetch += 10.0
                let email: String = if remoteHost == "work-box" {
                    workBoxAccount
                } else {
                    "Shared@Example.com"
                }
                return AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: .cli,
                    planLabel: "Plus",
                    accountLabel: email,
                    windows: [.init(id: "primary", label: "5-hour", kind: .session, usedPercent: usedByFetch)],
                    readAt: now
                )
            },
            now: { currentDate }
        )

        // First discovery binds local, dev-box (same email), and work-box (different email).
        store.inspectIfNeeded(for: .codex, sessionPath: nil, remoteHost: nil)
        store.inspectIfNeeded(for: .codex, sessionPath: nil, remoteHost: "dev-box")
        store.inspectIfNeeded(for: .codex, sessionPath: nil, remoteHost: "work-box")
        try? await Task.sleep(for: .milliseconds(80))
        #expect(await recorder.calls.count == 3)

        // Advance past 15m cache, refresh only local Mac -> dev-box gets updated automatically,
        // and inspecting dev-box does NOT trigger another SSH fetch.
        currentDate = currentDate.addingTimeInterval(15 * 60 + 5)
        store.inspectIfNeeded(for: .codex, sessionPath: nil, remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(60))
        #expect(await recorder.calls.count == 4)

        let updatedLocal = store.report(for: .codex, remoteHost: nil)
        let syncedRemote = store.report(for: .codex, remoteHost: "dev-box")
        let isolatedWork = store.report(for: .codex, remoteHost: "work-box")
        #expect(syncedRemote.windows.first?.usedPercent == updatedLocal.windows.first?.usedPercent)
        #expect(isolatedWork.windows.first?.usedPercent != updatedLocal.windows.first?.usedPercent)

        store.inspectIfNeeded(for: .codex, sessionPath: nil, remoteHost: "dev-box")
        try? await Task.sleep(for: .milliseconds(40))
        #expect(await recorder.calls.count == 4)

        // Switching work-box to the shared account and manually refreshing merges it into the shared group.
        workBoxAccount = "shared@example.com"
        store.refreshManually(for: .codex, sessionPath: nil, remoteHost: "work-box")
        try? await Task.sleep(for: .milliseconds(60))
        #expect(await recorder.calls.count == 5)
        let latestPercent = store.report(for: .codex, remoteHost: "work-box").windows.first?.usedPercent
        #expect(store.report(for: .codex, remoteHost: nil).windows.first?.usedPercent == latestPercent)
        #expect(store.report(for: .codex, remoteHost: "dev-box").windows.first?.usedPercent == latestPercent)
    }

    @Test func remoteAntigravityManualFetchImmediatelySharesWithLocalMatchingAccount() async {
        let recorder = CallRecorder()
        let currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, conversationID, remoteHost, manual, now in
                await recorder.record(agent, sessionPath, conversationID, remoteHost, manual)
                return AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: .cli,
                    accountLabel: "user@example.com",
                    windows: [.init(id: "5h", label: "Gemini · 5h", kind: .session, usedPercent: 15)],
                    readAt: now
                )
            },
            now: { currentDate },
            antigravityManualOnly: { true },
            localAccountEmailResolver: { agent in
                agent == .antigravity ? "USER@example.com" : nil
            }
        )

        // User triggers manual check on SSH host first.
        store.refreshManually(for: .antigravity, sessionPath: nil, remoteHost: "cloud")
        try? await Task.sleep(for: .milliseconds(60))
        #expect(await recorder.calls.count == 1)

        // Local Mac immediately sees the shared report without requiring a second manual click.
        store.inspectIfNeeded(for: .antigravity, sessionPath: nil, remoteHost: nil)
        #expect(store.report(for: .antigravity, remoteHost: nil).availability == .available)
        #expect(store.report(for: .antigravity, remoteHost: nil).windows.first?.usedPercent == 15)
        #expect(await recorder.calls.count == 1)
    }

    @Test func observedAntigravityBannerPopulatesAndUpdatesPlanAcrossHosts() async {
        let currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        let store = AgentQuotaStore(
            fetcher: { agent, _, _, _, _, now in
                AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: .cli,
                    accountLabel: "user@example.com",
                    windows: [.init(id: "5h", label: "Gemini · 5h", kind: .session, usedPercent: 20)],
                    readAt: now
                )
            },
            now: { currentDate },
            antigravityManualOnly: { true },
            localAccountEmailResolver: { _ in nil }
        )

        // Local manual fetch returns quota without planLabel.
        store.refreshManually(for: .antigravity, sessionPath: nil, remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(50))
        #expect(store.report(for: .antigravity, remoteHost: nil).planLabel == nil)

        // New SSH Antigravity pane observes startup banner -> updates plan to Ultra and shares quota.
        store.applyObservedBanner(
            .init(email: "user@example.com", planLabel: "Ultra"),
            remoteHost: "cloud"
        )
        #expect(store.report(for: .antigravity, remoteHost: nil).planLabel == "Ultra")
        #expect(store.report(for: .antigravity, remoteHost: "cloud").planLabel == "Ultra")
        #expect(store.report(for: .antigravity, remoteHost: "cloud").windows.first?.usedPercent == 20)

        // Later session observes a downgraded tier -> overwrites stale Ultra label across hosts.
        store.applyObservedBanner(
            .init(email: "user@example.com", planLabel: "Pro"),
            remoteHost: nil
        )
        #expect(store.report(for: .antigravity, remoteHost: nil).planLabel == "Pro")
        #expect(store.report(for: .antigravity, remoteHost: "cloud").planLabel == "Pro")
    }
}

struct AgentQuotaRemoteTests {
    @Test func codexRemoteParsesTranscriptAndCLIResponses() async {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let transcriptLine = #"{"timestamp":"2026-11-30T10:00:00.000Z","payload":{"rate_limits":{"plan_type":"pro","primary":{"used_percent":18.0,"window_minutes":300,"resets_at":1800003600}}}}"#
        let encoded = Data(transcriptLine.utf8).base64EncodedString()

        let transcriptReport = await AgentQuotaRemote.read(
            .codex,
            conversationID: "conv-1",
            remoteHost: "dev-box",
            manual: false,
            now: now,
            runner: { _ in #"{"mode":"transcript","data":"\#(encoded)"}"# }
        )
        #expect(transcriptReport.availability == .available)
        #expect(transcriptReport.source == .localTranscript)
        #expect(transcriptReport.planLabel == "Pro")
        #expect(transcriptReport.windows.first?.usedPercent == 18.0)

        let cliPayload = """
        {"mode":"cli","limits":{"rateLimits":{"planType":"plus","primary":{"usedPercent":35,"windowDurationMins":300,"resetsAt":1800003600}},"rateLimitResetCredits":{"availableCount":1}},"account":{"account":{"email":"remote@example.com","planType":"Team"}}}
        """
        let cliReport = await AgentQuotaRemote.read(
            .codex,
            conversationID: nil,
            remoteHost: "dev-box",
            manual: true,
            now: now,
            runner: { _ in cliPayload }
        )
        #expect(cliReport.availability == .available)
        #expect(cliReport.source == .cli)
        #expect(cliReport.planLabel == "Team")
        #expect(cliReport.accountLabel == "remote@example.com")
        #expect(cliReport.resetCreditsCount == 1)
    }

    @Test func claudeAndAntigravityRemoteParseStatesAndErrors() async throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        let notInstalled = await AgentQuotaRemote.read(
            .claude,
            conversationID: nil,
            remoteHost: "dev-box",
            manual: false,
            now: now,
            runner: { _ in #"{"state":"not_installed"}"# }
        )
        #expect(notInstalled.availability == .claudeStatusLineNotEnabled)

        let claudeJSON = #"{"subscription_type":"max","rate_limits":{"five_hour":{"used_percentage":25,"resets_at":1800003600}}}"#
        let encodedClaude = Data(claudeJSON.utf8).base64EncodedString()
        let claudeOK = await AgentQuotaRemote.read(
            .claude,
            conversationID: nil,
            remoteHost: "dev-box",
            manual: false,
            now: now,
            runner: { _ in #"{"state":"ok","data":"\#(encodedClaude)","account_email":"remote-claude@example.com"}"# }
        )
        #expect(claudeOK.availability == .available)
        #expect(claudeOK.planLabel == "Max")
        #expect(claudeOK.accountLabel == "remote-claude@example.com")
        #expect(claudeOK.windows.first?.usedPercent == 25.0)

        try await AgentQuotaRemote.installClaudeStatusLine(
            remoteHost: "dev-box",
            runner: { _ in #"{"ok":true}"# }
        )

        let agyMissing = await AgentQuotaRemote.read(
            .antigravity,
            conversationID: nil,
            remoteHost: "dev-box",
            manual: true,
            now: now,
            runner: { _ in #"{"omg_error":"agy is not installed"}"# }
        )
        #expect(agyMissing.availability == .unavailable("agy is not installed"))

        let agyUsageJSON = #"{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini models","buckets":[{"id":"g-5h","window":"5h","remaining_fraction":0.8}]}]}}}"#
        let encodedAgy = Data(agyUsageJSON.utf8).base64EncodedString()
        let agyOK = await AgentQuotaRemote.read(
            .antigravity,
            conversationID: nil,
            remoteHost: "dev-box",
            manual: true,
            now: now,
            runner: { _ in #"{"omg_agy_data":"\#(encodedAgy)","account_email":"remote-agy@example.com"}"# }
        )
        #expect(agyOK.availability == .available)
        #expect(agyOK.accountLabel == "remote-agy@example.com")
        #expect(agyOK.windows.first?.remainingPercent == 80.0)

        let outcome = try await AgentQuotaRemote.consumeCodexResetCredit(
            remoteHost: "dev-box",
            idempotencyKey: "k-1",
            runner: { _ in #"{"outcome":"reset"}"# }
        )
        #expect(outcome == .reset)
    }
}

struct AgentQuotaClaudeStatusLineTests {
    @Test func refusesToOverwriteForeignStatusLineAndSupportsCleanInstallUninstall() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-claude-quota-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let env = ["CLAUDE_CONFIG_DIR": tempDir.path]
        #expect(AgentQuotaClaudeStatusLine.currentState(environment: env) == .absent)

        let settingsFile = tempDir.appendingPathComponent("settings.json")
        try Data(#"{"theme":"dark","statusLine":{"type":"command","command":"custom-line"}}"#.utf8)
            .write(to: settingsFile)
        #expect(AgentQuotaClaudeStatusLine.currentState(environment: env) == .foreign("custom-line"))
        #expect(throws: Error.self) {
            try AgentQuotaClaudeStatusLine.install(environment: env)
        }

        // Remove foreign statusLine, install OMG's, verify backup + uninstall.
        try Data(#"{"theme":"dark"}"#.utf8).write(to: settingsFile)
        try AgentQuotaClaudeStatusLine.install(environment: env)
        #expect(AgentQuotaClaudeStatusLine.currentState(environment: env) == .installed)
        let backupFile = settingsFile.appendingPathExtension("omg-backup")
        #expect(FileManager.default.fileExists(atPath: backupFile.path))

        try AgentQuotaClaudeStatusLine.uninstall(environment: env)
        #expect(AgentQuotaClaudeStatusLine.currentState(environment: env) == .absent)
    }
}
