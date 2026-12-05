import Foundation
import Testing
@testable import Ghostty

@MainActor
struct LocalAgentSessionPathCacheTests {
    @Test func cachedPathFastPathAvoidsAsyncResolver() async throws {
        actor Resolver {
            var calls: [String] = []
            func resolve(_ agent: SupportedAgent, _ id: AgentConversationID) -> String? {
                calls.append("\(agent.rawValue):\(id.rawValue)")
                return "/tmp/async-fallback.jsonl"
            }
        }
        let resolver = Resolver()
        let id = try #require(AgentConversationID("cached-session-1"))
        let cachedPath = "/tmp/cached-session-1.jsonl"
        let provider = BuiltInInfoInspectorProvider(
            registry: InspectorRegistry(),
            persistenceURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),
            agentSessionCachedPath: { agent, conversationID in
                agent == .claude && conversationID == id ? cachedPath : nil
            },
            agentSessionPathValidator: { _ in true },
            agentSessionResolver: { await resolver.resolve($0, $1) }
        )
        defer { provider.shutdown() }

        let session = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "shell")
        let descriptor = AgentResumeDescriptor(
            agent: .claude,
            conversationID: id,
            scope: .local,
            workingDirectory: "/tmp"
        )

        let first = try #require(provider.agentInfo(descriptor: descriptor, session: session))
        #expect(first.sessionPath == cachedPath)
        #expect(first.actions == [
            .copyConversationID,
            .copySessionPath(cachedPath),
            .revealSession(cachedPath),
        ])

        // Repeated calls (e.g. switching tabs back) reuse cached state without async lookups.
        let second = try #require(provider.agentInfo(descriptor: descriptor, session: session))
        #expect(second.sessionPath == cachedPath)
        try await Task.sleep(for: .milliseconds(50))
        #expect(await resolver.calls.isEmpty)
    }

    @Test func staleCachedPathInvalidatesAndReResolvesToMovedFile() async throws {
        actor Resolver {
            var calls = 0
            func resolve(_ agent: SupportedAgent, _ id: AgentConversationID) -> String? {
                calls += 1
                return "/tmp/archived-\(id.rawValue).jsonl.zst"
            }
        }
        let resolver = Resolver()
        let id = try #require(AgentConversationID("archived-session-1"))
        let stalePath = "/tmp/live-archived-session-1.jsonl"
        let provider = BuiltInInfoInspectorProvider(
            registry: InspectorRegistry(),
            persistenceURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),
            agentSessionCachedPath: { agent, conversationID in
                agent == .codex && conversationID == id ? stalePath : nil
            },
            agentSessionPathValidator: { path in
                path != stalePath
            },
            agentSessionResolver: { await resolver.resolve($0, $1) }
        )
        defer { provider.shutdown() }

        let session = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "shell")
        let descriptor = AgentResumeDescriptor(
            agent: .codex,
            conversationID: id,
            scope: .local,
            workingDirectory: "/tmp"
        )

        // Immediate synchronous fast path returns the cached path without blocking.
        let initial = try #require(provider.agentInfo(descriptor: descriptor, session: session))
        #expect(initial.sessionPath == stalePath)

        // Background validation detects the stale file and re-resolves the moved path.
        try await waitUntil {
            provider.agentInfo(descriptor: descriptor, session: session)?.sessionPath
                == "/tmp/archived-archived-session-1.jsonl.zst"
        }
        let refreshed = try #require(provider.agentInfo(descriptor: descriptor, session: session))
        #expect(refreshed.sessionPath == "/tmp/archived-archived-session-1.jsonl.zst")
        #expect(await resolver.calls == 1)
    }

    @Test func explicitInvalidationForcesFreshResolution() async throws {
        actor Resolver {
            var calls = 0
            var path: String?
            func set(_ next: String?) { path = next }
            func resolve(_ agent: SupportedAgent, _ id: AgentConversationID) -> String? {
                calls += 1
                return path
            }
        }
        let resolver = Resolver()
        await resolver.set("/tmp/v1.jsonl")
        let id = try #require(AgentConversationID("invalidation-session-1"))
        let provider = BuiltInInfoInspectorProvider(
            registry: InspectorRegistry(),
            persistenceURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),
            agentSessionResolver: { await resolver.resolve($0, $1) }
        )
        defer { provider.shutdown() }

        let session = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "shell")
        let descriptor = AgentResumeDescriptor(
            agent: .pi,
            conversationID: id,
            scope: .local,
            workingDirectory: "/tmp"
        )

        _ = provider.agentInfo(descriptor: descriptor, session: session)
        try await waitUntil {
            provider.agentInfo(descriptor: descriptor, session: session)?.sessionPath == "/tmp/v1.jsonl"
        }
        #expect(await resolver.calls == 1)

        // Cached hit does not invoke resolver again.
        #expect(provider.agentInfo(descriptor: descriptor, session: session)?.sessionPath == "/tmp/v1.jsonl")
        #expect(await resolver.calls == 1)

        // Invalidating forces a fresh lookup.
        await resolver.set("/tmp/v2.jsonl")
        provider.invalidateAgentSessionPath(agent: .pi, conversationID: id)
        _ = provider.agentInfo(descriptor: descriptor, session: session)
        try await waitUntil {
            provider.agentInfo(descriptor: descriptor, session: session)?.sessionPath == "/tmp/v2.jsonl"
        }
        #expect(await resolver.calls == 2)
    }

    @Test func conversationChangeUsesDistinctCacheEntry() async throws {
        actor Resolver {
            var calls: [String] = []
            func resolve(_ agent: SupportedAgent, _ id: AgentConversationID) -> String? {
                calls.append(id.rawValue)
                return "/tmp/\(id.rawValue).jsonl"
            }
        }
        let resolver = Resolver()
        let firstID = try #require(AgentConversationID("tab-session-a"))
        let secondID = try #require(AgentConversationID("tab-session-b"))
        let provider = BuiltInInfoInspectorProvider(
            registry: InspectorRegistry(),
            persistenceURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),
            agentSessionResolver: { await resolver.resolve($0, $1) }
        )
        defer { provider.shutdown() }

        let session = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "shell")
        let firstDescriptor = AgentResumeDescriptor(
            agent: .claude, conversationID: firstID, scope: .local, workingDirectory: "/tmp"
        )
        let secondDescriptor = AgentResumeDescriptor(
            agent: .claude, conversationID: secondID, scope: .local, workingDirectory: "/tmp"
        )

        _ = provider.agentInfo(descriptor: firstDescriptor, session: session)
        try await waitUntil {
            provider.agentInfo(descriptor: firstDescriptor, session: session)?.sessionPath == "/tmp/tab-session-a.jsonl"
        }

        // Switching to a new conversation resolves independently instead of reusing the old path.
        let switching = try #require(provider.agentInfo(descriptor: secondDescriptor, session: session))
        #expect(switching.sessionPath == nil)
        try await waitUntil {
            provider.agentInfo(descriptor: secondDescriptor, session: session)?.sessionPath == "/tmp/tab-session-b.jsonl"
        }

        // Switching back to the first conversation is an immediate cache hit.
        let backToFirst = try #require(provider.agentInfo(descriptor: firstDescriptor, session: session))
        #expect(backToFirst.sessionPath == "/tmp/tab-session-a.jsonl")
        #expect(await resolver.calls == ["tab-session-a", "tab-session-b"])
    }

    @Test func directStoreLookupFindsClaudeTranscriptWithoutHeaderParsing() async throws {
        let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("omg-claude-direct-\(UUID().uuidString)")
        let bucket = root.appendingPathComponent("-Users-test-project")
        try FileManager.default.createDirectory(at: bucket, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let id = try #require(AgentConversationID("claude-direct-\(UUID().uuidString.prefix(8))"))
        let transcript = bucket.appendingPathComponent("\(id.rawValue).jsonl")
        try Data().write(to: transcript)

        let resolved = await AgentHistoryStore.localSessionPath(
            agent: .claude,
            conversationID: id,
            rootURLs: [.claude: root],
            usesCache: false
        )
        #expect(canonicalPath(resolved) == canonicalPath(transcript.path))
    }

    @Test func namedTranscriptLookupFindsCodexRollout() async throws {
        let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("omg-codex-named-\(UUID().uuidString)")
        let dayDir = root.appendingPathComponent("2026/12/05")
        try FileManager.default.createDirectory(at: dayDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let id = try #require(AgentConversationID("019c0000-0000-7000-8000-000000000001"))
        let decoy = dayDir.appendingPathComponent("rollout-2026-12-05T09-00-00-other.jsonl")
        try Data("{\"type\":\"session_meta\",\"payload\":{\"id\":\"other\"}}\n".utf8).write(to: decoy)

        let target = dayDir.appendingPathComponent("rollout-2026-12-05T10-00-00-\(id.rawValue).jsonl")
        try Data("{\"type\":\"session_meta\",\"payload\":{\"id\":\"\(id.rawValue)\"}}\n".utf8).write(to: target)

        let resolved = await AgentHistoryStore.localSessionPath(
            agent: .codex,
            conversationID: id,
            rootURLs: [.codex: root],
            usesCache: false
        )
        #expect(canonicalPath(resolved) == canonicalPath(target.path))
    }

    @Test func sharedPathCacheInvalidatesWhenCachedFileDisappears() async throws {
        let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("omg-cache-invalidate-\(UUID().uuidString)")
        let bucketA = root.appendingPathComponent("project-a")
        let bucketB = root.appendingPathComponent("project-b")
        try FileManager.default.createDirectory(at: bucketA, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: bucketB, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let id = try #require(AgentConversationID("cache-inv-\(UUID().uuidString.prefix(8))"))
        defer { AgentHistoryStore.invalidateCachedLocalSessionPath(agent: .claude, conversationID: id) }

        let oldFile = bucketA.appendingPathComponent("\(id.rawValue).jsonl")
        try Data().write(to: oldFile)
        AgentHistoryStore.cacheLocalSessionPath(oldFile.path, agent: .claude, conversationID: id)

        // Cached file exists: immediate hit.
        let hit = await AgentHistoryStore.localSessionPath(
            agent: .claude,
            conversationID: id,
            rootURLs: [.claude: root],
            usesCache: true
        )
        #expect(canonicalPath(hit) == canonicalPath(oldFile.path))

        // Remove the old file and create the new one: cache invalidates and refreshes.
        try FileManager.default.removeItem(at: oldFile)
        let newFile = bucketB.appendingPathComponent("\(id.rawValue).jsonl")
        try Data().write(to: newFile)

        let refreshed = await AgentHistoryStore.localSessionPath(
            agent: .claude,
            conversationID: id,
            rootURLs: [.claude: root],
            usesCache: true
        )
        #expect(canonicalPath(refreshed) == canonicalPath(newFile.path))
        #expect(
            canonicalPath(AgentHistoryStore.cachedLocalSessionPath(agent: .claude, conversationID: id))
                == canonicalPath(newFile.path)
        )
    }

    private func canonicalPath(_ path: String?) -> String? {
        path.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path }
    }

    private func waitUntil(
        timeout: Duration = .seconds(2),
        condition: @MainActor () -> Bool
    ) async throws {
        let deadline = ContinuousClock.now + timeout
        while !condition() {
            guard ContinuousClock.now < deadline else {
                Issue.record("Timed out waiting for condition")
                return
            }
            try await Task.sleep(for: .milliseconds(20))
        }
    }
}
