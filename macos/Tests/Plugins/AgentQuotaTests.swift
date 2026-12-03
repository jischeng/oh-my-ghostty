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
        let report = AgentQuotaProviders.antigravityReport(from: Data(payload.utf8), now: now)
        #expect(report.availability == .available)
        #expect(report.source == .cli)
        #expect(report.windows.count == 2)
        #expect(report.windows[0].label == "Gemini · 5h")
        #expect(report.windows[0].usedPercent == 25.0)
        #expect(report.windows[0].remainingPercent == 75.0)
        #expect(report.windows[1].isEnabled == false)
        #expect(report.windows[1].usedPercent == nil)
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
    }
}

@MainActor
struct AgentQuotaStoreTests {
    actor CallRecorder {
        struct Call: Equatable {
            let agent: SupportedAgent
            let sessionPath: String?
            let manual: Bool
        }
        var calls: [Call] = []
        func record(_ agent: SupportedAgent, _ sessionPath: String?, _ manual: Bool) {
            calls.append(.init(agent: agent, sessionPath: sessionPath, manual: manual))
        }
    }

    @Test func antigravityRespectsManualSettingAndAutoRefreshCache() async {
        let recorder = CallRecorder()
        var currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        var manualOnly = true
        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, manual, now in
                await recorder.record(agent, sessionPath, manual)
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
        #expect(await recorder.calls == [.init(agent: .antigravity, sessionPath: nil, manual: true)])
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

    @Test func remoteAgentsAreSkippedAndCodexRespectsCache() async {
        let recorder = CallRecorder()
        let currentDate = Date(timeIntervalSince1970: 1_800_000_000)
        let store = AgentQuotaStore(
            fetcher: { agent, sessionPath, manual, now in
                await recorder.record(agent, sessionPath, manual)
                return AgentQuotaReport(
                    agent: agent,
                    availability: .available,
                    source: manual ? .cli : .localTranscript,
                    windows: [.init(id: "primary", label: "5-hour", kind: .session, usedPercent: 10)],
                    readAt: now
                )
            },
            now: { currentDate }
        )

        store.inspectIfNeeded(for: .codex, sessionPath: "/tmp/a.jsonl", remoteHost: "dev-box")
        store.refreshManually(for: .antigravity, sessionPath: nil, remoteHost: "dev-box")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await recorder.calls.isEmpty)

        store.inspectIfNeeded(for: .codex, sessionPath: "/tmp/a.jsonl", remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(50))
        store.inspectIfNeeded(for: .codex, sessionPath: "/tmp/a.jsonl", remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(30))
        #expect(await recorder.calls.count == 1)

        store.refreshManually(for: .codex, sessionPath: "/tmp/a.jsonl", remoteHost: nil)
        try? await Task.sleep(for: .milliseconds(50))
        let calls = await recorder.calls
        #expect(calls.count == 2)
        #expect(calls[0].manual == false)
        #expect(calls[1].manual == true)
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
