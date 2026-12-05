import Foundation

extension AgentHistoryStore {
    private struct LocalSessionPathKey: Hashable, Sendable {
        let agent: SupportedAgent
        let conversationID: AgentConversationID
    }

    /// Bounded, thread-safe in-memory cache of verified local transcript paths.
    /// Shared between history scans, title-seed lookups, and the Info Inspector
    /// so switching tabs or opening the Inspector resolves known paths without
    /// rescanning the full session history.
    private final class LocalSessionPathCache: @unchecked Sendable {
        static let shared = LocalSessionPathCache()
        private static let maximumEntries = 4_096

        private let lock = NSLock()
        private var entries: [LocalSessionPathKey: String] = [:]

        func path(for key: LocalSessionPathKey) -> String? {
            lock.lock()
            defer { lock.unlock() }
            return entries[key]
        }

        func store(_ path: String, for key: LocalSessionPathKey) {
            lock.lock()
            defer { lock.unlock() }
            if entries[key] == nil, entries.count >= Self.maximumEntries {
                entries.removeAll(keepingCapacity: true)
            }
            entries[key] = path
        }

        func store(sessions: [AgentHistorySession]) {
            let localSessions = sessions.filter { $0.remoteHost == nil && !$0.sourcePath.isEmpty }
            guard !localSessions.isEmpty else { return }
            lock.lock()
            defer { lock.unlock() }
            if entries.count + localSessions.count > Self.maximumEntries {
                entries.removeAll(keepingCapacity: true)
            }
            for session in localSessions {
                let key = LocalSessionPathKey(agent: session.agent, conversationID: session.conversationID)
                entries[key] = session.sourcePath
            }
        }

        func invalidate(_ key: LocalSessionPathKey) {
            lock.lock()
            defer { lock.unlock() }
            entries.removeValue(forKey: key)
        }

        func clear() {
            lock.lock()
            defer { lock.unlock() }
            entries.removeAll()
        }
    }

    private static let maximumSessionPathHeaderBytes = 64 * 1_024

    /// Pure in-memory lookup suitable for synchronous MainActor reads (no disk I/O).
    nonisolated static func cachedLocalSessionPath(
        agent: SupportedAgent,
        conversationID: AgentConversationID
    ) -> String? {
        LocalSessionPathCache.shared.path(
            for: .init(agent: agent, conversationID: conversationID)
        )
    }

    nonisolated static func cacheLocalSessionPath(
        _ path: String,
        agent: SupportedAgent,
        conversationID: AgentConversationID
    ) {
        guard !path.isEmpty else { return }
        LocalSessionPathCache.shared.store(
            path,
            for: .init(agent: agent, conversationID: conversationID)
        )
    }

    nonisolated static func cacheLocalSessionPaths(_ sessions: [AgentHistorySession]) {
        LocalSessionPathCache.shared.store(sessions: sessions)
    }

    nonisolated static func invalidateCachedLocalSessionPath(
        agent: SupportedAgent,
        conversationID: AgentConversationID
    ) {
        LocalSessionPathCache.shared.invalidate(
            .init(agent: agent, conversationID: conversationID)
        )
    }

    nonisolated static func clearLocalSessionPathCache() {
        LocalSessionPathCache.shared.clear()
    }

    /// Resolves one local conversation's transcript file path without scanning
    /// or parsing the full Agent history or rewriting the shared disk cache.
    static func localSessionPath(
        agent: SupportedAgent,
        conversationID: AgentConversationID,
        rootURLs: [SupportedAgent: URL] = [:],
        recentAfter: Date = Date().addingTimeInterval(-AgentHistoryStore.titleSeedWindow),
        usesCache: Bool? = nil
    ) async -> String? {
        let shouldUseCache = usesCache ?? rootURLs.isEmpty
        let lookupTask = Task.detached(priority: .userInitiated) { () -> String? in
            resolveLocalSessionPathSync(
                agent: agent,
                conversationID: conversationID,
                rootURLs: rootURLs,
                recentAfter: recentAfter,
                usesCache: shouldUseCache
            )
        }
        return await withTaskCancellationHandler(
            operation: { await lookupTask.value },
            onCancel: { lookupTask.cancel() }
        )
    }

    nonisolated static func resolveLocalSessionPathSync(
        agent: SupportedAgent,
        conversationID: AgentConversationID,
        rootURLs: [SupportedAgent: URL] = [:],
        recentAfter: Date = Date().addingTimeInterval(-AgentHistoryStore.titleSeedWindow),
        usesCache: Bool? = nil
    ) -> String? {
        let shouldUseCache = usesCache ?? rootURLs.isEmpty
        if shouldUseCache,
           let cached = cachedLocalSessionPath(agent: agent, conversationID: conversationID) {
            if FileManager.default.fileExists(atPath: cached) {
                return cached
            }
            invalidateCachedLocalSessionPath(agent: agent, conversationID: conversationID)
        }

        let resolved = locateLocalSessionPath(
            agent: agent,
            conversationID: conversationID,
            rootURLs: rootURLs,
            recentAfter: recentAfter
        )
        if shouldUseCache, let resolved {
            cacheLocalSessionPath(resolved, agent: agent, conversationID: conversationID)
        }
        return resolved
    }

    nonisolated private static func locateLocalSessionPath(
        agent: SupportedAgent,
        conversationID: AgentConversationID,
        rootURLs: [SupportedAgent: URL],
        recentAfter: Date
    ) -> String? {
        if agent == .antigravity {
            let root = rootURLs[agent] ?? URL(fileURLWithPath:
                ("~/.gemini/antigravity-cli/conversations" as NSString).expandingTildeInPath)
            let resolution = resolveAntigravityRootConversation(
                conversationID: conversationID,
                rootURL: root
            )
            let trajectoryPath = root.appendingPathComponent(resolution.rootID.rawValue + ".db").path
            return FileManager.default.fileExists(atPath: trajectoryPath) ? trajectoryPath : nil
        }

        if usesDatabaseHistory(agent) {
            return databaseSession(
                agent: agent,
                conversationID: conversationID,
                rootURL: rootURLs[agent]
            )?.sourcePath
        }

        if let direct = locateDirectStoreSessionPath(
            agent: agent,
            conversationID: conversationID,
            rootURL: rootURLs[agent]
        ) {
            return direct
        }

        let stores = sources(for: agent, rootURL: rootURLs[agent])
        guard !stores.isEmpty else { return nil }

        if let named = locateNamedSessionPath(
            conversationID: conversationID,
            stores: stores
        ) {
            return named
        }

        return conversationSession(
            agent: agent,
            conversationID: conversationID,
            rootURLs: rootURLs,
            recentAfter: recentAfter
        ).session?.sourcePath
    }

    /// Direct O(buckets) probe for stores whose `entryPattern` has no wildcard
    /// (e.g. Claude/Qoder `{id}.jsonl`, Qwen `chats/{id}.jsonl`).
    nonisolated private static func locateDirectStoreSessionPath(
        agent: SupportedAgent,
        conversationID: AgentConversationID,
        rootURL: URL?
    ) -> String? {
        guard let store = agent.definition.resume.store,
              store.entryPattern.lowercased().contains(".jsonl") else {
            return nil
        }
        let target = store.entryPattern.replacingOccurrences(
            of: "{id}",
            with: conversationID.rawValue
        )
        guard !target.contains("*") else { return nil }

        let root = rootURL ?? URL(
            fileURLWithPath: (store.root as NSString).expandingTildeInPath
        )
        let keys: Set<URLResourceKey> = [
            .contentModificationDateKey, .creationDateKey, .isRegularFileKey, .isSymbolicLinkKey,
        ]
        var best: (path: String, modified: Date)?

        func consider(_ url: URL) {
            guard let values = try? url.resourceValues(forKeys: keys),
                  values.isRegularFile == true,
                  values.isSymbolicLink != true else {
                return
            }
            let modified = values.contentModificationDate ?? values.creationDate ?? .distantPast
            if best == nil || modified > best!.modified {
                best = (url.path, modified)
            }
        }

        consider(root.appendingPathComponent(target))

        if let buckets = try? FileManager.default.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) {
            for bucket in buckets {
                guard !Task.isCancelled else { break }
                guard (try? bucket.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true else {
                    continue
                }
                consider(bucket.appendingPathComponent(target))
            }
        }

        return best?.path
    }

    private struct NamedPathCandidate {
        let rank: Int
        let modified: Date
        let source: Source
        let url: URL
        let filenameID: AgentConversationID?
    }

    /// Targeted scan for stores whose filename or relative path carries the
    /// conversation ID (e.g. Codex `rollout-...-<id>.jsonl`, Pi `*_<id>.jsonl`),
    /// avoiding `resourceValues` on unrelated files and avoiding full title/preview parsing.
    nonisolated private static func locateNamedSessionPath(
        conversationID: AgentConversationID,
        stores: [Source]
    ) -> String? {
        let needle = conversationID.rawValue
        let keys: Set<URLResourceKey> = [
            .contentModificationDateKey, .creationDateKey, .isRegularFileKey, .isSymbolicLinkKey,
        ]
        var named: [NamedPathCandidate] = []
        var inspectedFiles = 0

        sourceLoop: for source in stores {
            guard let enumerator = FileManager.default.enumerator(
                at: source.root,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) else { continue }
            let rootPath = source.root.path
            for case let url as URL in enumerator {
                guard !Task.isCancelled else { break sourceLoop }
                inspectedFiles += 1
                guard inspectedFiles <= maximumFiles else { break sourceLoop }
                guard isTranscript(url) else { continue }

                let rank: Int
                if url.lastPathComponent.contains(needle) {
                    rank = 2
                } else {
                    let path = url.path
                    guard path.hasPrefix(rootPath),
                          path.dropFirst(rootPath.count).contains(needle) else {
                        continue
                    }
                    rank = 1
                }

                guard let values = try? url.resourceValues(forKeys: keys),
                      values.isRegularFile == true,
                      values.isSymbolicLink != true else { continue }
                let modified = values.contentModificationDate ?? values.creationDate ?? .distantPast
                let filenameID = source.entryPattern.flatMap { pattern in
                    id(from: relativePath(of: url, under: source.root), pattern: pattern)
                        .flatMap(AgentConversationID.init)
                }
                named.append(.init(
                    rank: rank,
                    modified: modified,
                    source: source,
                    url: url,
                    filenameID: filenameID
                ))
            }
        }

        guard !named.isEmpty else { return nil }
        named.sort { lhs, rhs in
            if lhs.rank != rhs.rank { return lhs.rank > rhs.rank }
            return lhs.modified > rhs.modified
        }

        for candidate in named.prefix(maximumConversationCandidates) {
            guard !Task.isCancelled else { break }
            let metadataID = fastConversationID(at: candidate.url, idKeyPath: candidate.source.idKeyPath)
            if let filenameID = candidate.filenameID,
               let metadataID,
               filenameID != metadataID {
                continue
            }
            if (metadataID ?? candidate.filenameID) == conversationID {
                return candidate.url.path
            }
        }
        return nil
    }

    /// Reads only the opening header chunk (no tail seek, no prompt/title parsing)
    /// and stops at the first record that yields a conversation ID.
    nonisolated private static func fastConversationID(
        at url: URL,
        idKeyPath: String?
    ) -> AgentConversationID? {
        let data: Data
        if url.lastPathComponent.lowercased().hasSuffix(".zst") {
            data = decompressedHeader(at: url, maximumBytes: maximumSessionPathHeaderBytes)
        } else {
            guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? handle.close() }
            data = (try? handle.read(upToCount: maximumSessionPathHeaderBytes)) ?? Data()
        }
        guard !data.isEmpty else { return nil }

        for line in data.split(separator: 0x0A, omittingEmptySubsequences: true) {
            guard let record = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else {
                continue
            }
            if let idKeyPath {
                if let id = stringValue(at: idKeyPath, in: record).flatMap(AgentConversationID.init) {
                    return id
                }
            } else {
                if let value = record["sessionId"] as? String,
                   let id = AgentConversationID(value) {
                    return id
                }
                if record["type"] as? String == "session",
                   let value = record["id"] as? String,
                   let id = AgentConversationID(value) {
                    return id
                }
            }
        }
        return nil
    }
}
