import AppKit
import Foundation
import JavaScriptCore
import SQLite3
import Testing
@testable import Ghostty

struct AgentStatusPluginTests {
    private let sessionID = UUID(uuidString: "00000000-0000-0000-0000-000000000003")!

    @Test func mapsTypedContextSignalsForEverySupportedAgent() throws {
        for agent in SupportedAgent.allCases {
            var reducer = AgentContextSignalReducer()
            let idleUpdate = reducer.consume(signal(
                agent: agent,
                state: "idle"
            ))
            let idle = try #require(idleUpdate)
            guard case .set(let idleActivity) = idle else {
                Issue.record("Expected idle activity for \(agent.rawValue)")
                continue
            }
            #expect(idleActivity.source == agent.rawValue)
            #expect(idleActivity.state == .idle)
            #expect(idleActivity.icon == agent.icon)
            #expect(idleActivity.icon?.kind == .bundledAsset)
            #expect(idleActivity.icon?.name == agent.glyphAssetName)

            let waitingUpdate = reducer.consume(signal(
                agent: agent,
                state: "needsAttention",
                attention: .permission
            ))
            let waiting = try #require(waitingUpdate)
            guard case .set(let waitingActivity) = waiting else {
                Issue.record("Expected waiting activity for \(agent.rawValue)")
                continue
            }
            #expect(waitingActivity.state == .needsAttention)
            #expect(waitingActivity.attentionKind == .permission)

            let endUpdate = reducer.consume(.init(
                action: .end,
                id: "omg-agent-\(agent.rawValue)",
                metadata: "type=app;omg_agent=\(agent.rawValue)"
            ))
            guard case .set(let interrupted) = endUpdate else {
                Issue.record("Expected interruption error for \(agent.rawValue)")
                continue
            }
            #expect(interrupted.state == .error)
            #expect(reducer.acknowledgeTerminalState() == .clear)
        }
    }

    @Test func mapsBackgroundPhaseOnlyForWorkingActivity() throws {
        var reducer = AgentContextSignalReducer()
        guard case .set(let background) = reducer.consume(.init(
            action: .start,
            id: "omg-agent-pi-41",
            metadata: "type=app;omg_agent=pi;omg_scope=local;" +
                "omg_state=working;omg_phase=background"
        )) else {
            Issue.record("Expected background working activity")
            return
        }
        #expect(background.state == .working)
        #expect(background.phase == .background)

        guard case .set(let done) = reducer.consume(.init(
            action: .start,
            id: "omg-agent-pi-41",
            metadata: "type=app;omg_agent=pi;omg_scope=local;" +
                "omg_state=done;omg_phase=background"
        )) else {
            Issue.record("Expected done activity")
            return
        }
        #expect(done.state == .done)
        #expect(done.phase == nil)
    }

    @Test func boundsTrackedAgentContextsAndEvictsOldest() {
        var reducer = AgentContextSignalReducer()
        let overflow = 5
        for instance in 1...(AgentContextSignalReducer.maximumTrackedContexts + overflow) {
            _ = reducer.consume(signal(
                agent: .pi,
                state: "idle",
                instance: instance
            ))
        }

        #expect(
            reducer.trackedContextCount ==
                AgentContextSignalReducer.maximumTrackedContexts
        )
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-1",
            metadata: "type=app;omg_agent=pi"
        )) == nil)
        #expect(
            reducer.trackedContextCount ==
                AgentContextSignalReducer.maximumTrackedContexts
        )

        _ = reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-\(AgentContextSignalReducer.maximumTrackedContexts + overflow)",
            metadata: "type=app;omg_agent=pi"
        ))
        #expect(
            reducer.trackedContextCount ==
                AgentContextSignalReducer.maximumTrackedContexts - 1
        )
    }

    @Test func bundledAgentCatalogDefinesHooksAndResume() {
        let expected: [SupportedAgent: (String, String, Int)] = [
            .codex: ("codex", "AgentOpenAI", 9),
            .claude: ("claude", "AgentClaude", 13),
            .pi: ("pi", "AgentPi", 7),
            .qoder: ("qodercli", "AgentQoder", 7),
            .qodercn: ("qoderclicn", "AgentQoder", 7),
            .reasonix: ("reasonix", "AgentReasonixGlyph", 8),
            .omp: ("omp", "AgentOMP", 4),
            .opencode: ("opencode", "AgentOpenCode", 4),
            .amp: ("amp", "AgentAmp", 2),
            .antigravity: ("agy", "AgentAntigravity", 3),
            .cline: ("cline", "AgentCline", 7),
            .copilot: ("copilot", "AgentCopilot", 5),
            .crush: ("crush", "AgentCrushGlyph", 0),
            .cursor: ("cursor-agent", "AgentCursor", 5),
            .devin: ("devin", "AgentDevin", 5),
            .droid: ("droid", "AgentDroidGlyph", 5),
            .grok: ("grok", "AgentGrok", 5),
            .hermes: ("hermes", "AgentHermesGlyph", 4),
            .kimi: ("kimi", "AgentKimi", 3),
            .qwen: ("qwen", "AgentQwen", 5),
            .trae: ("trae-cli", "AgentTrae", 5),
        ]
        for agent in SupportedAgent.allCases {
            let definition = agent.definition
            let value = expected[agent]
            #expect(definition.id == agent.rawValue)
            #expect(definition.command == value?.0)
            #expect(definition.iconAsset == value?.1)
            #expect(definition.hook.events.count == value?.2)
        }
        let bundledDialects = Set(SupportedAgent.allCases.compactMap {
            $0.definition.hook.dialect
        })
        #expect(bundledDialects == Set(AgentDefinition.HookSpec.Dialect.allCases))
        #expect(SupportedAgent.codex.definition.resume.discover != nil)
        #expect(SupportedAgent.claude.definition.resume.store != nil)
        #expect(SupportedAgent.pi.definition.resume.seed == "pi-session-file")
        #expect(SupportedAgent.codex.definition.hook.conversationField == "session_id")
        #expect(SupportedAgent.claude.definition.hook.transcriptField == "transcript_path")
    }

    /// Every Agent identity asset must be a monochrome template so Settings and the
    /// Inspector follow the system foreground colour, exactly like tab glyphs. A
    /// raster brand image on an opaque background rendered as a fixed colour block
    /// and was the only agent-to-agent inconsistency in those surfaces.
    @Test @MainActor func identityAssetsAreTintedTemplates() throws {
        for agent in SupportedAgent.allCases {
            let definition = agent.definition
            #expect(definition.iconAsset.isEmpty == false)
            let image = try #require(
                NSImage(named: definition.iconAsset),
                "Missing identity asset \(definition.iconAsset) for \(agent.rawValue)"
            )
            #expect(
                image.isTemplate,
                "\(definition.iconAsset) must be a template so it follows the system appearance"
            )
            #expect(renderedPixelCount(image) > 100)
            if let glyph = definition.iconGlyph {
                #expect(glyph != definition.iconAsset)
            }
        }
    }

    @Test func restoredTitleMetadataIsOptionalAndSurvivesRoundTrip() throws {
        let legacy = Data(#"{"version":1,"agent":"codex","scope":"local","workingDirectory":"/tmp"}"#.utf8)
        var descriptor = try JSONDecoder().decode(AgentResumeDescriptor.self, from: legacy)
        #expect(descriptor.isValid)
        #expect(descriptor.restoredTitle == nil)
        descriptor.restoredTitle = "History title"
        let data = try JSONEncoder().encode(descriptor)
        #expect(try JSONDecoder().decode(AgentResumeDescriptor.self, from: data) == descriptor)
        descriptor.restoredTitle = "invalid\0title"
        #expect(!descriptor.isValid)
    }

    @Test func buildsOnlyAllowlistedAgentResumeCommands() throws {
        let conversation = try #require(AgentConversationID("019f-test_session"))
        let codex = AgentResumeDescriptor(
            agent: .codex,
            conversationID: conversation,
            scope: .local,
            workingDirectory: "/tmp/project"
        )
        let command = try #require(codex.restorationCommand(
            executablePath: "/Applications/OMG.app/Contents/MacOS/omg",
            verifyLocalStore: false
        ))
        for token in ["codex", "resume", "019f-test_session"] {
            #expect(command.contains(token))
        }
        #expect(command.contains("\"${SHELL:-/bin/zsh}\" -l -i -c"))
        #expect(command.contains("exec \"${SHELL:-/bin/zsh}\" -l"))
        let remote = AgentResumeDescriptor(
            agent: .pi,
            conversationID: conversation,
            scope: .remote,
            workingDirectory: "/home/user/project",
            sshReplay: .init(
                version: 1,
                ssh: "/usr/bin/ssh",
                forwardEnv: true,
                terminfo: true,
                cache: true,
                args: ["cloud"]
            )
        )
        let remoteCommand = try #require(remote.restorationCommand(
            executablePath: "/Applications/OMG.app/Contents/MacOS/omg"
        ))
        #expect(remoteCommand.contains("--remote-agent=pi"))
        #expect(remoteCommand.contains("--remote-agent-session=019f-test_session"))
        #expect(remoteCommand.contains("--remote-working-directory=/home/user/project"))

        let remoteWithoutConversation = AgentResumeDescriptor(
            agent: .pi,
            conversationID: nil,
            scope: .remote,
            workingDirectory: "/home/user/project",
            sshReplay: .init(
                version: 1,
                ssh: "/usr/bin/ssh",
                forwardEnv: true,
                terminfo: true,
                cache: true,
                args: ["cloud"]
            )
        )
        let reconnectCommand = try #require(remoteWithoutConversation.restorationCommand(
            executablePath: "/Applications/OMG.app/Contents/MacOS/omg"
        ))
        #expect(reconnectCommand.contains("'+ssh'"))
        #expect(reconnectCommand.contains("'--'"))
        #expect(!reconnectCommand.contains("--remote-agent"))
        #expect(!reconnectCommand.contains("--remote-agent-session"))
        let encoded = try JSONEncoder().encode(remote)
        #expect(try JSONDecoder().decode(
            AgentResumeDescriptor.self,
            from: encoded
        ) == remote)
        let expectedResumeTokens: [SupportedAgent: [String]] = [
            .claude: ["claude", "--resume", "019f-test_session"],
            .qoder: ["qodercli", "--resume", "019f-test_session"],
            .qodercn: ["qoderclicn", "--resume", "019f-test_session"],
            .reasonix: ["reasonix", "--resume", "019f-test_session"],
            .omp: ["omp", "--resume=019f-test_session"],
            .opencode: ["opencode", "--session", "019f-test_session"],
            .grok: ["grok", "--resume", "019f-test_session"],
            .devin: ["devin", "--resume", "019f-test_session"],
            .qwen: ["qwen", "--resume", "019f-test_session"],
            .trae: ["trae-cli", "--resume", "019f-test_session"],
        ]
        for (agent, tokens) in expectedResumeTokens {
            let descriptor = AgentResumeDescriptor(
                agent: agent,
                conversationID: conversation,
                scope: .local,
                workingDirectory: "/tmp/project"
            )
            let command = try #require(descriptor.restorationCommand(
                executablePath: "/Applications/OMG.app/Contents/MacOS/omg",
                verifyLocalStore: false
            ))
            for token in tokens {
                #expect(command.contains(token))
            }
        }
        #expect(AgentConversationID("bad session") == nil)
        #expect(AgentConversationID("../escape") == nil)
    }

    @Test func localRestoreLoadsAgentFromLoginShellPATH() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-agent-restore-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true
        )
        let shell = root.appendingPathComponent("test-shell")
        let pi = root.appendingPathComponent("pi")
        let output = root.appendingPathComponent("pi-args.txt")
        try """
        #!/bin/sh
        PATH="$OMG_TEST_BIN:$PATH"
        export PATH
        command_string=
        while [ "$#" -gt 0 ]; do
          if [ "$1" = "-c" ]; then
            shift
            command_string=$1
            break
          fi
          shift
        done
        if [ -n "$command_string" ]; then
          exec /bin/sh -c "$command_string"
        fi
        exit 0
        """.write(to: shell, atomically: true, encoding: .utf8)
        try """
        #!/bin/sh
        printf '%s\\n' "$*" > "$OMG_TEST_OUTPUT"
        exit 0
        """.write(to: pi, atomically: true, encoding: .utf8)
        for url in [shell, pi] {
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o700],
                ofItemAtPath: url.path
            )
        }

        let conversation = try #require(AgentConversationID("019f-path-test"))
        let descriptor = AgentResumeDescriptor(
            agent: .pi,
            conversationID: conversation,
            scope: .local,
            workingDirectory: root.path
        )
        let command = try #require(descriptor.restorationCommand(
            executablePath: "/Applications/OMG.app/Contents/MacOS/omg",
            verifyLocalStore: false
        ))
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", command]
        process.environment = [
            "SHELL": shell.path,
            "PATH": "/usr/bin:/bin",
            "OMG_TEST_BIN": root.path,
            "OMG_TEST_OUTPUT": output.path,
        ]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #expect(try String(contentsOf: output, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines) ==
            "--session-id 019f-path-test")
    }

    @Test func extractsValidatedConversationIdentityFromContextSignal() throws {
        let update = AgentContextSignalReducer.sessionSignal(from: .init(
            action: .start,
            id: "omg-agent-codex-42",
            metadata: "type=app;omg_agent=codex;omg_scope=local;" +
                "omg_state=working;omg_conversation=019f-test_session"
        ))
        let signal = try #require(update)
        #expect(signal.agent == .codex)
        #expect(signal.scope == .local)
        #expect(signal.conversationID?.rawValue == "019f-test_session")
        #expect(signal.workingDirectory == nil)
    }

    @Test func extractsSessionWorkingDirectoryFromContextSignal() throws {
        // Mirrors how the Pi extension encodes the value with
        // encodeURIComponent ("/" becomes %2F, spaces become %20).
        let signal = try #require(AgentContextSignalReducer.sessionSignal(from: .init(
            action: .start,
            id: "omg-agent-pi-42",
            metadata: "type=app;omg_agent=pi;omg_scope=remote;" +
                "omg_state=working;omg_conversation=019f-test_session;" +
                "omg_cwd=%2Fhome%2Fuser%2Fcode%2Fsome%20project"
        )))
        #expect(signal.conversationID?.rawValue == "019f-test_session")
        #expect(signal.workingDirectory == "/home/user/code/some project")
    }

    @Test func rejectsInvalidSessionWorkingDirectoryFromContextSignal() throws {
        for rawCwd in [
            "relative/path",
            "",
            "/nul\u{0}byte",
            "/" + String(repeating: "a", count: 4_097),
        ] {
            let signal = try #require(AgentContextSignalReducer.sessionSignal(from: .init(
                action: .start,
                id: "omg-agent-pi-42",
                metadata: "type=app;omg_agent=pi;omg_scope=local;" +
                    "omg_state=working;omg_conversation=019f-test_session;" +
                    "omg_cwd=\(rawCwd)"
            )))
            #expect(signal.workingDirectory == nil)
        }
    }

    @Test func discoversExactConversationFromBoundedSessionStore() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let codexFile = root.appendingPathComponent("2026/08/25/rollout.jsonl")
        try FileManager.default.createDirectory(
            at: codexFile.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let record: [String: Any] = [
            "type": "session_meta",
            "payload": ["id": "019f-codex", "cwd": "/tmp/project"],
        ]
        var data = try JSONSerialization.data(withJSONObject: record)
        data.append(0x0A)
        try data.write(to: codexFile)
        #expect(AgentConversationStore.discover(
            agent: .codex,
            workingDirectory: "/tmp/project",
            launchedAfter: Date().addingTimeInterval(-1),
            rootURL: root
        )?.rawValue == "019f-codex")
        let knownID = try #require(AgentConversationID("019f-codex"))
        #expect(AgentConversationStore.contains(
            agent: .codex,
            conversationID: knownID,
            rootURL: root
        ))

        let second = root.appendingPathComponent("2026/08/25/second.jsonl")
        let secondRecord: [String: Any] = [
            "type": "session_meta",
            "payload": ["id": "019f-other", "cwd": "/tmp/project"],
        ]
        var secondData = try JSONSerialization.data(withJSONObject: secondRecord)
        secondData.append(0x0A)
        try secondData.write(to: second)
        #expect(AgentConversationStore.discover(
            agent: .codex,
            workingDirectory: "/tmp/project",
            launchedAfter: Date().addingTimeInterval(-1),
            rootURL: root
        ) == nil)
    }

    @Test func appliesManifestScreenStatusRules() {
        let definition = SupportedAgent.crush.definition
        #expect(AgentScreenStatusDetector.detect(
            definition: definition,
            screen: "Permission Required: Allow for Session"
        ) == .needsAttention)
        #expect(AgentScreenStatusDetector.detect(
            definition: definition,
            screen: "Thinking..."
        ) == .working)
        #expect(AgentScreenStatusDetector.detect(
            definition: definition,
            screen: "Ready"
        ) == .idle)
        #expect(AgentScreenStatusDetector.detect(
            status: SupportedAgent.grok.definition.titleStatus,
            text: "Action Required"
        ) == .needsAttention)
        #expect(AgentScreenStatusDetector.detect(
            status: SupportedAgent.grok.definition.titleStatus,
            text: "grok ~/project"
        ) == nil)
        #expect(AgentScreenStatusDetector.detect(
            status: SupportedAgent.qwen.definition.titleStatus,
            text: "◐ Thinking"
        ) == .working)
    }

    @Test func clearsOnlyTitleDerivedWorkingWhenTitleSettles() {
        let codexStatus = SupportedAgent.codex.definition.titleStatus
        #expect(AgentTitleStatusReconciler.nextState(
            status: codexStatus,
            title: "Codex ⠋ active",
            current: .idle,
            typedHookOwnsContext: false
        ) == .working)
        #expect(AgentTitleStatusReconciler.nextState(
            status: codexStatus,
            title: "Codex",
            current: .working,
            typedHookOwnsContext: false
        ) == .idle)
        #expect(AgentTitleStatusReconciler.nextState(
            status: codexStatus,
            title: "Codex",
            current: .working,
            typedHookOwnsContext: true
        ) == nil)
        // Strict authority tiering: Tier 3 title heuristics are hard-disabled whenever
        // a typed Tier 2 Hook owns the pane, even if `hookSupportsAttention` is false.
        #expect(AgentTitleStatusReconciler.nextState(
            status: SupportedAgent.grok.definition.titleStatus,
            title: "Action Required",
            current: .working,
            typedHookOwnsContext: true,
            hookSupportsAttention: false
        ) == nil)
        for nonWorking in [TabActivityState.idle, .done, .error, nil] {
            #expect(AgentTitleStatusReconciler.nextState(
                status: SupportedAgent.grok.definition.titleStatus,
                title: "Action Required",
                current: nonWorking,
                typedHookOwnsContext: true,
                hookSupportsAttention: false
            ) == nil)
        }
        #expect(AgentTitleStatusReconciler.nextState(
            status: SupportedAgent.grok.definition.titleStatus,
            title: "Action Required",
            current: .working,
            typedHookOwnsContext: true,
            hookSupportsAttention: true
        ) == nil)
        #expect(AgentTitleStatusReconciler.nextState(
            status: SupportedAgent.grok.definition.titleStatus,
            title: "grok ~/project",
            current: .working,
            typedHookOwnsContext: false,
            hookSupportsAttention: false
        ) == nil)
        #expect(AgentTitleStatusReconciler.nextState(
            status: SupportedAgent.crush.definition.titleStatus,
            title: "Ready",
            current: .working,
            typedHookOwnsContext: false
        ) == nil)
    }

    @Test func titleIdleWatcherClearsStaleWorkingOnlyWhenTitleSettles() throws {
        let claudeStatus = SupportedAgent.claude.definition.titleStatus
        let start = Date(timeIntervalSince1970: 1_780_000_000)
        var watcher = AgentTitleIdleWatcher()

        // No title channel at all: the watcher must never claim idle.
        watcher.observe(title: "Ready", status: nil, now: start)
        #expect(!watcher.confirmsIdle(
            now: start.addingTimeInterval(60),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))

        // Claude Code shows a spinner glyph while a turn runs.
        watcher.observe(title: "◐ Claude Code", status: claudeStatus, now: start)
        #expect(watcher.detected == .working)
        #expect(!watcher.confirmsIdle(
            now: start.addingTimeInterval(1),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))

        // The idle glyph must persist before a Tier 3 working state is cleared.
        watcher.observe(title: "✳ Claude Code", status: claudeStatus, now: start.addingTimeInterval(1))
        #expect(watcher.detected == .idle)
        #expect(!watcher.confirmsIdle(
            now: start.addingTimeInterval(2),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))
        #expect(watcher.confirmsIdle(
            now: start.addingTimeInterval(4),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))

        // While the animation keeps running, the busy state must hold even
        // though the idle glyph shows up in between.
        var animated = AgentTitleIdleWatcher()
        for step in 0..<20 {
            animated.observe(
                title: step.isMultiple(of: 2) ? "✳ Claude Code" : "◐ Claude Code",
                status: claudeStatus,
                now: start.addingTimeInterval(Double(step) * 0.1)
            )
        }
        #expect(!animated.confirmsIdle(
            now: start.addingTimeInterval(1.9),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))
        // Ending on a working frame must NEVER blind-timeout to idle even after long thinking.
        #expect(!animated.confirmsIdle(
            now: start.addingTimeInterval(23),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))
        animated.observe(title: "✳ Claude Code", status: claudeStatus, now: start.addingTimeInterval(24))
        #expect(animated.confirmsIdle(
            now: start.addingTimeInterval(27),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))

        // A static working glyph (such as a non-animated working marker during extended thinking)
        // must never confirm idle without an explicit settled idle title.
        var stalled = AgentTitleIdleWatcher()
        stalled.observe(title: "◐ Claude Code", status: claudeStatus, now: start)
        #expect(!stalled.confirmsIdle(
            now: start.addingTimeInterval(19),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))
        #expect(!stalled.confirmsIdle(
            now: start.addingTimeInterval(3_600),
            delay: AgentTitleStatusReconciler.idleConfirmationDelay
        ))
    }

    @Test func detectsLocalAgentForegroundCommandsWithoutFalseArguments() {
        for agent in SupportedAgent.allCases {
            let command = agent.definition.command
            #expect(LocalAgentProcessDetector.detect(
                in: "/Users/test/.local/bin/\(command)\n"
            ) == agent)
        }
        #expect(LocalAgentProcessDetector.detect(
            in: "/Users/test/.local/bin/codex --model gpt-5\n"
        ) == .codex)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/bin/login -flp test claude\n/usr/local/bin/claude\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/local/bin/node /opt/pi-coding-agent/dist/cli.js\n"
        ) == .pi)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/local/bin/node /opt/claude-code/cli.js\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/Users/test/.local/share/claude/versions/2.1.331 --dangerously-skip-permissions --resume s1\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/opt/claude-code/versions/v2.1.331\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "claude --dangerously-skip-permissions\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "-claude --resume s1\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/bin/login -flp test /Users/test/.local/share/claude/versions/2.1.331\n"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/bin/cat /Users/test/.local/share/claude/versions/2.1.331\n"
        ) == nil)
        #expect(LocalAgentProcessDetector.detect(
            in: "/Users/test/.local/bin/qodercli\n"
        ) == .qoder)
        #expect(LocalAgentProcessDetector.detect(
            in: "/home/test/.local/bin/qoderclicn\n"
        ) == .qodercn)
        #expect(LocalAgentProcessDetector.detect(
            in: "/home/test/.qoder-cn/entry/qodercn\n"
        ) == .qodercn)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/local/bin/reasonix\n"
        ) == .reasonix)
        #expect(LocalAgentProcessDetector.detect(
            in: "/Users/test/.local/bin/omp\n"
        ) == .omp)
        #expect(LocalAgentProcessDetector.detect(
            in: "/Users/test/.opencode/bin/opencode\n"
        ) == .opencode)
        #expect(LocalAgentProcessDetector.detect(
            in: "/bin/cat pi\n"
        ) == nil)
    }

    /// Tab icons tint the glyph's alpha channel by activity state, so every agent
    /// must resolve to a template silhouette. Full-colour brand art on an opaque
    /// background would tint into a solid accent block, so an agent that needs one
    /// declares a separate `iconGlyph`; agents whose identity asset is already a
    /// template reuse it for tabs.
    @Test @MainActor func tabGlyphsResolveToTintedTemplates() throws {
        for agent in SupportedAgent.allCases {
            let name = agent.glyphAssetName
            let image = try #require(
                NSImage(named: name),
                "Missing tab glyph \(name) for \(agent.rawValue)"
            )
            #expect(image.isTemplate, "\(name) must be a template to tint by state")
            #expect(renderedPixelCount(image) > 100)

            if let glyph = agent.definition.iconGlyph {
                #expect(glyph == name)
            }
        }
    }

    @Test @MainActor func bundledAgentAssetsRenderVisiblePixels() throws {
        for agent in SupportedAgent.allCases {
            let image = try #require(NSImage(named: agent.assetName))
            #expect(renderedPixelCount(image) > 100)
        }
    }

    @Test func distinguishesQuestionFromPermissionAttention() throws {
        var reducer = AgentContextSignalReducer()
        guard case .set(let question) = reducer.consume(signal(
            agent: .pi,
            state: "needsAttention",
            attention: .question
        )) else {
            Issue.record("Expected question activity")
            return
        }
        #expect(question.attentionKind == .question)
    }

    @Test func normalizesAgentOwnedTerminalTitleDecoration() {
        #expect(SupportedAgent.claude.normalizedTitle("✳ Claude Code") == "Claude Code")
        #expect(SupportedAgent.codex.normalizedTitle("~/code") == "~/code")
        #expect(SupportedAgent.pi.normalizedTitle("π - project") == "project")
        #expect(SupportedAgent.pi.normalizedTitle("project") == "project")
    }

    @Test func staleAgentEndDoesNotClearNewAgent() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(agent: .codex, state: "working"))
        _ = reducer.consume(signal(agent: .claude, state: "working"))
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-codex",
            metadata: "type=app;omg_agent=codex"
        )) == nil)
        guard case .set(let done) = reducer.consume(signal(
            agent: .claude,
            state: "done"
        )) else {
            Issue.record("Expected Claude to remain active")
            return
        }
        #expect(done.source == "claude")
        #expect(done.state == .done)
    }

    @Test func newlyDetectedAgentSupersedesTerminatedPreviousAgent() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "working",
            instance: 100,
            liveness: "pgid"
        ))
        guard case .set(let interrupted) = reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-100",
            metadata: "type=app;omg_agent=pi;omg_scope=local"
        )) else {
            Issue.record("Expected terminated Pi activity")
            return
        }
        #expect(interrupted.state == .error)
        #expect(reducer.currentContextID == "omg-agent-pi-100")

        let nextID = "omg-agent-antigravity-200"
        #expect(reducer.currentContextID != nextID)
        guard case .set(let detected) = reducer.consume(signal(
            agent: .antigravity,
            state: "idle",
            instance: 200,
            liveness: "pgid"
        )) else {
            Issue.record("Expected Antigravity to replace terminated Pi")
            return
        }
        #expect(detected.source == "antigravity")
        #expect(detected.state == .idle)
        #expect(reducer.currentContextID == nextID)
    }

    @Test func staleSameAgentEndDoesNotClearNewInstance() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .codex,
            state: "working",
            instance: 100
        ))
        _ = reducer.consume(signal(
            agent: .codex,
            state: "working",
            instance: 200
        ))
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-codex-100",
            metadata: "type=app;omg_agent=codex;omg_scope=local"
        )) == nil)
        #expect(reducer.reconcileLocalForegroundProcess(200) == nil)
    }

    @Test func explicitProcessGroupLivenessUsesForegroundIdentity() {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "working",
            instance: 299,
            liveness: "pgid"
        ))
        #expect(reducer.validationIdentity == .processGroup(299))
        #expect(reducer.reconcileLocalForegroundProcess(299) == nil)
    }

    @Test func livePiPIDSurvivesForegroundProcessGroupChanges() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "working",
            instance: 300
        ))
        #expect(reducer.validationIdentity == .process(300))
        #expect(reducer.requiresForegroundValidation)
        #expect(reducer.reconcileLocalForegroundProcess(301) == nil)
        #expect(reducer.reconcileLocalForegroundProcess(
            999,
            livenessIsAlive: true,
            now: Date().addingTimeInterval(10)
        ) == nil)
        guard case .set(let error) = reducer.reconcileLocalForegroundProcess(
            999,
            livenessIsAlive: false,
            now: Date().addingTimeInterval(10)
        ) else {
            Issue.record("Expected an interruption error")
            return
        }
        #expect(error.state == .error)
        #expect(error.message == "Agent process exited unexpectedly.")
        #expect(!reducer.requiresForegroundValidation)
        #expect(reducer.acknowledgeTerminalState() == .clear)
    }

    @Test func normalShutdownClearsIdentityWithoutCompletion() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "done",
            instance: 301
        ))
        _ = reducer.consume(signal(
            agent: .pi,
            state: "idle",
            instance: 301
        ))
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-301",
            metadata: "type=app;omg_agent=pi;omg_scope=local"
        )) == .clear)
    }

    @Test func unexpectedHookEndReportsErrorUntilAcknowledged() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "working",
            instance: 302,
            scope: "remote"
        ))
        guard case .set(let error) = reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-302",
            metadata: "type=app;omg_agent=pi;omg_scope=remote"
        )) else {
            Issue.record("Expected remote interruption error")
            return
        }
        #expect(error.state == .error)
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-302",
            metadata: "type=app;omg_agent=pi;omg_scope=remote"
        )) == nil)
        #expect(reducer.acknowledgeTerminalState() == .clear)
    }

    @Test func completedAgentEndClearsIdentity() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .pi,
            state: "done",
            instance: 303
        ))
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-303",
            metadata: "type=app;omg_agent=pi;omg_scope=local"
        )) == .clear)
        #expect(reducer.trackedContextCount == 0)
        #expect(!reducer.requiresForegroundValidation)
        #expect(reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi-303",
            metadata: "type=app;omg_agent=pi;omg_scope=local"
        )) == nil)
        #expect(reducer.acknowledgeTerminalState() == nil)
    }

    @Test func acknowledgingCompletionRestoresIdleIdentity() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(agent: .codex, state: "done"))
        guard case .set(let activity) = reducer.acknowledgeTerminalState() else {
            Issue.record("Expected completion acknowledgement")
            return
        }
        #expect(activity.state == .idle)
        #expect(activity.icon == SupportedAgent.codex.icon)
        #expect(activity.progress == nil)
        #expect(reducer.acknowledgeTerminalState() == nil)
    }

    @Test(arguments: ["cwd=%2Ftmp", "cwdhex=2f746d70"])
    func remotePromptClearsOrphanedAgent(directory: String) throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .claude,
            state: "working",
            instance: 400,
            scope: "remote"
        ))
        let update = reducer.consumeRemotePrompt(.init(
            action: .start,
            id: "omg-ssh-remote-test",
            metadata: "type=remote;targethost=cloud;\(directory)"
        ))
        #expect(update == .clear)
        #expect(!reducer.hasRemoteActivity)
    }

    @Test func SSHDisconnectClearsRemoteAgentAndRestoresLocalContext() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(
            agent: .codex,
            state: "idle",
            instance: 399,
            scope: "local"
        ))
        _ = reducer.consume(signal(
            agent: .pi,
            state: "working",
            instance: 400,
            scope: "remote"
        ))
        #expect(reducer.hasRemoteActivity)
        guard case .set(let restored) = reducer.clearRemoteActivities() else {
            Issue.record("Expected local Agent context after SSH disconnect")
            return
        }
        #expect(restored.source == SupportedAgent.codex.rawValue)
        #expect(restored.state == .idle)
        #expect(!reducer.hasRemoteActivity)
    }

    @Test func nestedAgentInterruptionRestoresPreviousAfterAcknowledgement() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(agent: .codex, state: "idle"))
        _ = reducer.consume(signal(agent: .pi, state: "working"))
        let update = reducer.consume(.init(
            action: .end,
            id: "omg-agent-pi",
            metadata: "type=app;omg_agent=pi"
        ))
        guard case .set(let interrupted) = update else {
            Issue.record("Expected nested interruption error")
            return
        }
        #expect(interrupted.source == "pi")
        #expect(interrupted.state == .error)
        guard case .set(let restored) = reducer.acknowledgeTerminalState() else {
            Issue.record("Expected parent agent activity after acknowledgement")
            return
        }
        #expect(restored.source == "codex")
        #expect(restored.state == .idle)
    }

    @Test func backgroundAttentionOutranksFocusedWorkingActivity() throws {
        var reducer = AgentContextSignalReducer()
        guard case .set(let working) = reducer.consume(signal(
            agent: .codex,
            state: "working"
        )), case .set(let attention) = reducer.consume(signal(
            agent: .claude,
            state: "needsAttention"
        )) else {
            Issue.record("Expected normalized activities")
            return
        }
        let preferred = AgentActivitySelection.preferred([
            .init(activity: working, isFocused: true),
            .init(activity: attention, isFocused: false),
        ])
        #expect(preferred == attention)
        guard case .set(let claudeWorking) = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude",
            metadata: "type=app;omg_agent=claude;omg_state=working;omg_event=attention_resolved"
        )) else {
            Issue.record("Expected focused activity")
            return
        }
        let focusedTie = AgentActivitySelection.preferred([
            .init(activity: working, isFocused: false),
            .init(activity: claudeWorking, isFocused: true),
        ])
        #expect(focusedTie == claudeWorking)

        // Canonical priority lattice:
        // needsAttention (5) > working(fg) (4) > working(bg) (3) > error (2) > done (1) > idle (0).
        let workingBg = TabActivity(
            source: "claude",
            state: .working,
            phase: .background,
            label: "Claude Code",
            message: nil,
            detail: nil,
            progress: nil,
            icon: nil
        )
        let error = TabActivity(
            source: "codex",
            state: .error,
            label: "Codex",
            message: nil,
            detail: nil,
            progress: nil,
            icon: nil
        )
        let done = TabActivity(
            source: "codex",
            state: .done,
            label: "Codex",
            message: nil,
            detail: nil,
            progress: nil,
            icon: nil
        )
        let idle = TabActivity(
            source: "codex",
            state: .idle,
            label: "Codex",
            message: nil,
            detail: nil,
            progress: nil,
            icon: nil
        )
        #expect(AgentActivitySelection.preferred([
            .init(activity: error, isFocused: true),
            .init(activity: workingBg, isFocused: false),
        ]) == workingBg)
        #expect(AgentActivitySelection.preferred([
            .init(activity: workingBg, isFocused: true),
            .init(activity: working, isFocused: false),
        ]) == working)
        #expect(AgentActivitySelection.preferred([
            .init(activity: done, isFocused: true),
            .init(activity: error, isFocused: false),
        ]) == error)
        #expect(AgentActivitySelection.preferred([
            .init(activity: idle, isFocused: true),
            .init(activity: done, isFocused: false),
        ]) == done)
    }

    @Test func hookInstallerPreservesExistingCodexAndClaudeHooks() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let codexHooks = home.appendingPathComponent(".codex/hooks.json")
        let claudeSettings = home.appendingPathComponent(".claude/settings.json")
        try FileManager.default.createDirectory(
            at: codexHooks.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try FileManager.default.createDirectory(
            at: claudeSettings.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let existing: [String: Any] = [
            "hooks": [
                "SessionStart": [
                    [
                        "_otty": true,
                        "hooks": [["type": "command", "command": "otty state"]],
                    ],
                    [
                        "matcher": "legacy-shared-entry",
                        "hooks": [
                            [
                                "type": "command",
                                "command": ": _omg_agent_status; old hook",
                            ],
                            ["type": "command", "command": "keep shared hook"],
                        ],
                    ],
                ],
                "Stop": [[
                    "matcher": "other-stop",
                    "hooks": [[
                        "type": "command",
                        "command": "preserve stop command verbatim",
                    ]],
                ]],
                "Notification": [[
                    "matcher": "other-notification",
                    "hooks": [[
                        "type": "command",
                        "command": "preserve notification command verbatim",
                    ]],
                ]],
            ],
            "preserved": true,
        ]
        let data = try JSONSerialization.data(withJSONObject: existing)
        try data.write(to: codexHooks)
        try data.write(to: claudeSettings)
        try "[features]\nhooks=true\nother = true\n".write(
            to: home.appendingPathComponent(".codex/config.toml"),
            atomically: true,
            encoding: .utf8
        )

        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.codex)
        try installer.install(.claude)
        #expect(installer.isInstalled(.codex))
        #expect(installer.isInstalled(.claude))
        #expect(FileManager.default.fileExists(
            atPath: codexHooks.appendingPathExtension("omg-backup").path
        ))
        #expect(FileManager.default.fileExists(
            atPath: claudeSettings.appendingPathExtension("omg-backup").path
        ))
        #expect(FileManager.default.fileExists(
            atPath: codexHooks.appendingPathExtension("omg.bak").path
        ))
        #expect(FileManager.default.fileExists(
            atPath: claudeSettings.appendingPathExtension("omg.bak").path
        ))

        for url in [codexHooks, claudeSettings] {
            let root = try #require(
                JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
            )
            #expect(root["preserved"] as? Bool == true)
            let hooks = try #require(root["hooks"] as? [String: Any])
            let starts = try #require(hooks["SessionStart"] as? [[String: Any]])
            #expect(starts.contains { $0["_otty"] as? Bool == true })
            let sharedEntry = try #require(starts.first {
                $0["matcher"] as? String == "legacy-shared-entry"
            })
            let sharedCommands = try #require(
                sharedEntry["hooks"] as? [[String: Any]]
            )
            #expect(sharedCommands.count == 1)
            #expect(sharedCommands[0]["command"] as? String == "keep shared hook")
            let omgEntry = try #require(starts.first { entry in
                entry[AgentHookInstaller.marker] as? Int ==
                    AgentHookInstaller.hookVersion
            })
            let commands = try #require(omgEntry["hooks"] as? [[String: Any]])
            let command = try #require(commands.first?["command"] as? String)
            #expect(command.contains("omg_state=idle"))
            #expect(command.contains("ps -o tty= -p \"$PPID\""))
            #expect(command.contains("ps -o pgid= -p \"$PPID\""))
            #expect(command.contains("omg-agent-\(url == codexHooks ? "codex" : "claude")-%s"))
            #expect(command.contains("omg_scope=%s"))
            #expect(command.contains("omg_liveness=pgid"))
            #expect(command.contains("omg_conversation=%s"))
            #expect(command.contains("session_id"))
            #expect(command.contains("> \"/dev/$omg_tty\""))
            try assertUnrelatedHooksPreserved(at: url)
        }
        let config = try String(
            contentsOf: home.appendingPathComponent(".codex/config.toml"),
            encoding: .utf8
        )
        #expect(config.contains("hooks = true"))
        #expect(!config.contains("hooks=true"))
        #expect(config.components(separatedBy: "hooks").count == 2)
        #expect(config.contains("other = true"))

        try installer.uninstall(.codex)
        #expect(!installer.isInstalled(.codex))
        let restored = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: codexHooks)) as? [String: Any]
        )
        let restoredHooks = try #require(restored["hooks"] as? [String: Any])
        let restoredStarts = try #require(
            restoredHooks["SessionStart"] as? [[String: Any]]
        )
        #expect(restoredStarts.count == 2)
        #expect(restoredStarts.contains { $0["_otty"] as? Bool == true })
        let preservedShared = try #require(restoredStarts.first {
            $0["matcher"] as? String == "legacy-shared-entry"
        })
        let preservedCommands = try #require(
            preservedShared["hooks"] as? [[String: Any]]
        )
        #expect(preservedCommands.count == 1)
        #expect(preservedCommands[0]["command"] as? String == "keep shared hook")
        try assertUnrelatedHooksPreserved(at: codexHooks)

        try installer.uninstall(.claude)
        #expect(!installer.isInstalled(.claude))
        try assertUnrelatedHooksPreserved(at: claudeSettings)
    }

    @Test func detectorOnlyAgentsHaveInstallUpdateAndRemoveLifecycle() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let detectors = SupportedAgent.allCases.filter {
            AgentHookInstaller.supportsDetector(for: $0)
        }
        // Hermes has a vendor shell-hook adapter now, so only Crush is detector-only.
        #expect(Set(detectors) == [.crush])

        for agent in detectors {
            #expect(installer.installationState(agent) == .missing)
            try installer.install(agent)
            #expect(installer.installationState(agent) == .current)

            let url = home
                .appendingPathComponent(".config/oh-my-ghostty/agent-detectors")
                .appendingPathComponent("\(agent.rawValue).json")
            let attributes = try FileManager.default.attributesOfItem(
                atPath: url.path
            )
            #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
            let marker = try #require(
                JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
            )
            #expect(marker["owner"] as? String == AgentHookInstaller.marker)
            #expect(marker["agent"] as? String == agent.rawValue)
            #expect(marker["version"] as? Int == AgentHookInstaller.detectorMarkerVersion)

            var stale = marker
            stale["version"] = 0
            try JSONSerialization.data(withJSONObject: stale).write(
                to: url,
                options: .atomic
            )
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o600],
                ofItemAtPath: url.path
            )
            #expect(installer.installationState(agent) == .updateAvailable)

            try installer.install(agent)
            #expect(installer.installationState(agent) == .current)
            try installer.uninstall(agent)
            #expect(installer.installationState(agent) == .missing)
            #expect(!FileManager.default.fileExists(atPath: url.path))
        }
    }

    @Test func detectorReconciliationInstallsEveryRunAndRespectsRemoval() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let detectors = SupportedAgent.allCases.filter {
            AgentHookInstaller.supportsDetector(for: $0)
        }

        // A detector-only Agent bundled after any previous release must still be
        // adopted; the old global sentinel short-circuited this.
        try installer.migrateImplicitDetectorsIfNeeded()
        for agent in detectors {
            #expect(installer.installationState(agent) == .current)
        }

        // Reconciliation is idempotent.
        try installer.migrateImplicitDetectorsIfNeeded()
        for agent in detectors {
            #expect(installer.installationState(agent) == .current)
        }

        // An explicit Remove survives later reconciliation.
        let removed = try #require(detectors.first)
        try installer.uninstall(removed)
        #expect(installer.installationState(removed) == .missing)
        #expect(installer.isDetectorRemovedByUser(removed))
        try installer.migrateImplicitDetectorsIfNeeded()
        #expect(installer.installationState(removed) == .missing)

        // An explicit Install clears the removal record.
        try installer.install(removed)
        #expect(installer.installationState(removed) == .current)
        #expect(!installer.isDetectorRemovedByUser(removed))
        try installer.migrateImplicitDetectorsIfNeeded()
        #expect(installer.installationState(removed) == .current)

        // Detector-only reconciliation never touches vendor Hook agents.
        #expect(installer.installationState(.antigravity) == .missing)
    }

    @Test func detectorReconciliationRefreshesStaleMarkers() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let agent = try #require(
            SupportedAgent.allCases.first { AgentHookInstaller.supportsDetector(for: $0) }
        )
        try installer.install(agent)
        let url = home
            .appendingPathComponent(".config/oh-my-ghostty/agent-detectors")
            .appendingPathComponent("\(agent.rawValue).json")
        var stale = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        )
        stale["version"] = 0
        try JSONSerialization.data(withJSONObject: stale).write(to: url, options: .atomic)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
        #expect(installer.installationState(agent) == .updateAvailable)

        try installer.migrateImplicitDetectorsIfNeeded()
        #expect(installer.installationState(agent) == .current)
    }

    @Test func hermesYAMLHookInstallsUpdatesAndRemoves() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let url = home.appendingPathComponent(".hermes/config.yaml")
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        // Unrelated top-level YAML must survive byte-for-byte.
        try "model: claude-sonnet-4\ntelemetry: false\n".write(
            to: url,
            atomically: true,
            encoding: .utf8
        )

        #expect(installer.installationState(.hermes) == .missing)
        try installer.install(.hermes)
        #expect(installer.installationState(.hermes) == .current)

        let installed = try String(contentsOf: url, encoding: .utf8)
        #expect(installed.contains("model: claude-sonnet-4"))
        #expect(installed.contains("telemetry: false"))
        #expect(installed.contains("# >>> OMG agent-status hooks"))
        #expect(installed.contains("hooks_auto_accept: true"))
        // Exactly one top-level `hooks:` key must be emitted, never one per event.
        let hooksKeys = installed.split(separator: "\n").filter { $0 == "hooks:" }.count
        #expect(hooksKeys == 1)
        for event in ["on_session_start", "pre_llm_call", "post_llm_call", "on_session_finalize"] {
            #expect(installed.contains("\(event):"))
        }
        // Hermes hooks run from a headless daemon, so each event delegates to the
        // helper script instead of writing OSC from the hook process.
        let hookLine = try #require(
            installed.split(separator: "\n").first { $0.contains("-hook.sh") }
        )
        #expect(hookLine.contains("agent-status/hermes-hook.sh"))
        let script = home.appendingPathComponent(
            ".config/oh-my-ghostty/agent-status/hermes-hook.sh"
        )
        #expect(FileManager.default.fileExists(atPath: script.path))
        let scriptText = try String(contentsOf: script, encoding: .utf8)
        #expect(scriptText.contains("_omg_agent_status"))
        #expect(scriptText.contains("session_id"))
        let attributes = try FileManager.default.attributesOfItem(atPath: script.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700)

        // A stale helper script reports an update, and reinstalling is idempotent.
        try scriptText.replacingOccurrences(
            of: "_omg_agent_status v\(AgentHookInstaller.hookVersion)",
            with: "_omg_agent_status v1"
        ).write(to: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o700],
            ofItemAtPath: script.path
        )
        #expect(installer.installationState(.hermes) == .updateAvailable)
        try installer.install(.hermes)
        #expect(installer.installationState(.hermes) == .current)
        let reinstalled = try String(contentsOf: url, encoding: .utf8)
        let blocks = reinstalled.components(separatedBy: "# >>> OMG agent-status hooks").count - 1
        #expect(blocks == 1)

        try installer.uninstall(.hermes)
        #expect(installer.installationState(.hermes) == .missing)
        #expect(!FileManager.default.fileExists(atPath: script.path))
        let removed = try String(contentsOf: url, encoding: .utf8)
        #expect(!removed.contains("# >>> OMG agent-status hooks"))
        #expect(removed.contains("model: claude-sonnet-4"))
        #expect(removed.contains("telemetry: false"))
    }

    @Test func hermesYAMLHookRefusesForeignConfig() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let url = home.appendingPathComponent(".hermes/config.yaml")
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        // A user-owned top-level `hooks:` cannot be merged without rewriting their
        // YAML, so installation must fail closed instead of duplicating the key.
        try "hooks:\n  pre_llm_call:\n    - command: echo hi\n".write(
            to: url,
            atomically: true,
            encoding: .utf8
        )
        #expect(throws: AgentHookInstallerError.self) {
            try installer.install(.hermes)
        }
        let untouched = try String(contentsOf: url, encoding: .utf8)
        #expect(untouched.contains("command: echo hi"))
        #expect(!untouched.contains("# >>> OMG agent-status hooks"))
    }

    @Test func detectorReconciliationLeavesUnownedMarkersUntouched() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        let agent = try #require(
            SupportedAgent.allCases.first { AgentHookInstaller.supportsDetector(for: $0) }
        )
        let directory = home
            .appendingPathComponent(".config/oh-my-ghostty/agent-detectors")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true
        )
        let url = directory.appendingPathComponent("\(agent.rawValue).json")
        try #"{"owner":"someone-else","version":1,"agent":"\(agent.rawValue)"}"#.write(
            to: url,
            atomically: true,
            encoding: .utf8
        )
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
        let before = try Data(contentsOf: url)

        try installer.migrateImplicitDetectorsIfNeeded()
        #expect(try Data(contentsOf: url) == before)
    }

    @Test func detectorRemovalPreservesUnownedOrNonFileContent() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.crush)
        let url = home
            .appendingPathComponent(".config/oh-my-ghostty/agent-detectors")
            .appendingPathComponent("crush.json")
        try #"{"owner":"someone-else","version":1,"agent":"crush"}"#.write(
            to: url,
            atomically: true,
            encoding: .utf8
        )
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: url.path
        )
        #expect(throws: AgentHookInstallerError.self) {
            try installer.uninstall(.crush)
        }
        #expect(FileManager.default.fileExists(atPath: url.path))

        try FileManager.default.removeItem(at: url)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        #expect(throws: AgentHookInstallerError.self) {
            try installer.uninstall(.crush)
        }
        var isDirectory: ObjCBool = false
        #expect(FileManager.default.fileExists(
            atPath: url.path,
            isDirectory: &isDirectory
        ))
        #expect(isDirectory.boolValue)
    }

    @Test func hookCommandFallsBackToControllingTTY() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.codex)
        let root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf:
                home.appendingPathComponent(".codex/hooks.json")
            )) as? [String: Any]
        )
        let hooks = try #require(root["hooks"] as? [String: Any])
        let starts = try #require(hooks["SessionStart"] as? [[String: Any]])
        let omg = try #require(starts.first {
            $0[AgentHookInstaller.marker] as? Int == AgentHookInstaller.hookVersion
        })
        let commands = try #require(omg["hooks"] as? [[String: Any]])
        let command = try #require(commands.first?["command"] as? String)
        #expect(command.contains(
            "case \"$omg_tty\" in ''|*[!A-Za-z0-9/._-]*) omg_tty=tty;; esac"
        ))
        #expect(command.contains("> \"/dev/$omg_tty\""))
    }

    @Test func installedCodexHookReportsConversationToRuntimeWithoutUsingShellInput() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.codex)
        let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: home.appendingPathComponent(".codex/hooks.json"))) as? [String: Any])
        let hooks = try #require(root["hooks"] as? [String: Any])
        let starts = try #require(hooks["SessionStart"] as? [[String: Any]])
        let owned = try #require(starts.first { $0[AgentHookInstaller.marker] != nil })
        let commands = try #require(owned["hooks"] as? [[String: Any]])
        let command = try #require(commands.first?["command"] as? String)
        let helper = home.appendingPathComponent("runtime helper")
        let capture = home.appendingPathComponent("arguments")
        try "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$OMG_TEST_REPORT\"\n".write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", command]
        process.currentDirectoryURL = home
        process.environment = ["PATH": "/opt/homebrew/bin:/usr/bin:/bin", "OMG_RUNTIME_BIN": helper.path, "OMG_TEST_REPORT": capture.path]
        let input = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        try input.fileHandleForWriting.write(contentsOf: Data("{\"session_id\":\"test-conversation\"}".utf8))
        try input.fileHandleForWriting.close()
        process.waitUntilExit()
        let arguments = try String(contentsOf: capture, encoding: .utf8).split(separator: "\n").map(String.init)
        #expect(arguments.prefix(2) == ["report", "codex"])
        #expect(arguments[3] == "test-conversation")
        #expect(URL(fileURLWithPath: arguments[4]).resolvingSymlinksInPath() == home.resolvingSymlinksInPath())
    }

    @Test func oldOwnerVersionRequiresHookCommandUpgrade() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.codex)
        let url = home.appendingPathComponent(".codex/hooks.json")
        var root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        )
        var hooks = try #require(root["hooks"] as? [String: Any])
        for key in hooks.keys {
            var entries = try #require(hooks[key] as? [[String: Any]])
            for index in entries.indices
            where entries[index][AgentHookInstaller.marker] as? Int ==
                AgentHookInstaller.hookVersion {
                entries[index][AgentHookInstaller.marker] = 4
                var commands = try #require(
                    entries[index]["hooks"] as? [[String: Any]]
                )
                for commandIndex in commands.indices {
                    let command = try #require(
                        commands[commandIndex]["command"] as? String
                    )
                    commands[commandIndex]["command"] = command.replacingOccurrences(
                        of: "_omg_agent_status_v5",
                        with: "_omg_agent_status_v4"
                    )
                }
                entries[index]["hooks"] = commands
            }
            hooks[key] = entries
        }
        root["hooks"] = hooks
        try JSONSerialization.data(withJSONObject: root).write(to: url)
        #expect(installer.installationState(.codex) == .updateAvailable)
    }

    @Test func refusesMalformedHooksWithoutOverwriting() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let hooksURL = home.appendingPathComponent(".claude/settings.json")
        try FileManager.default.createDirectory(
            at: hooksURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let original = #"{"hooks":{"SessionStart":"do not replace"}}"#
        try original.write(to: hooksURL, atomically: true, encoding: .utf8)

        #expect(throws: AgentHookInstallerError.self) {
            try AgentHookInstaller(homeURL: home).install(.claude)
        }
        #expect(try String(contentsOf: hooksURL, encoding: .utf8) == original)
    }

    @Test func validatesCodexHooksBeforeChangingFeatureFlag() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let codexDirectory = home.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(
            at: codexDirectory,
            withIntermediateDirectories: true
        )
        let configURL = codexDirectory.appendingPathComponent("config.toml")
        let hooksURL = codexDirectory.appendingPathComponent("hooks.json")
        let originalConfig = "[features]\nhooks = false\n"
        try originalConfig.write(
            to: configURL,
            atomically: true,
            encoding: .utf8
        )
        try #"{"hooks":{"SessionStart":"invalid"}}"#.write(
            to: hooksURL,
            atomically: true,
            encoding: .utf8
        )

        #expect(throws: AgentHookInstallerError.self) {
            try AgentHookInstaller(homeURL: home).install(.codex)
        }
        #expect(try String(contentsOf: configURL, encoding: .utf8) == originalConfig)
    }

    @Test func refusesDuplicateCodexHooksSettingBeforeWritingHooks() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let codexDirectory = home.appendingPathComponent(".codex")
        try FileManager.default.createDirectory(
            at: codexDirectory,
            withIntermediateDirectories: true
        )
        try "[features]\nhooks=true\nhooks = false\n".write(
            to: codexDirectory.appendingPathComponent("config.toml"),
            atomically: true,
            encoding: .utf8
        )

        #expect(throws: AgentHookInstallerError.self) {
            try AgentHookInstaller(homeURL: home).install(.codex)
        }
        #expect(!FileManager.default.fileExists(
            atPath: codexDirectory.appendingPathComponent("hooks.json").path
        ))
    }

    @Test func exportedRemoteInstallerProducesCurrentHooks() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        let home = root.appendingPathComponent("home")
        let scriptURL = root.appendingPathComponent("omg-agent-hooks.py")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(
            at: home,
            withIntermediateDirectories: true
        )
        try AgentHookInstaller.remoteInstallerScript().write(
            to: scriptURL,
            atomically: true,
            encoding: .utf8
        )
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        process.arguments = [scriptURL.path]
        process.environment = [
            "HOME": home.path,
            "PATH": "/usr/bin:/bin",
        ]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = output
        try process.run()
        process.waitUntilExit()
        let message = String(
            data: output.fileHandleForReading.readDataToEndOfFile(),
            encoding: .utf8
        ) ?? ""
        #expect(process.terminationStatus == 0, Comment(rawValue: message))

        let installer = AgentHookInstaller(homeURL: home)
        for agent in SupportedAgent.allCases {
            let expected: AgentHookInstallationState =
                agent.definition.hook.kind == .none ? .missing : .current
            #expect(installer.installationState(agent) == expected)
        }
        for path in [".cursor/hooks.json", ".copilot/hooks/omg.json"] {
            let root = try #require(
                JSONSerialization.jsonObject(with: Data(contentsOf:
                    home.appendingPathComponent(path)
                )) as? [String: Any]
            )
            #expect(root["version"] as? Int == 1)
        }
        let reasonix = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf:
                home.appendingPathComponent(".reasonix/settings.json")
            )) as? [String: Any]
        )
        let reasonixHooks = try #require(reasonix["hooks"] as? [String: Any])
        let reasonixStart = try #require(
            reasonixHooks["SessionStart"] as? [[String: Any]]
        )
        #expect(reasonixStart.first?["command"] is String)
        #expect(reasonixStart.first?["hooks"] == nil)

        let remotePi = home.appendingPathComponent(
            ".pi/agent/extensions/omg-agent-status.ts"
        )
        let remoteMode = try #require(
            FileManager.default.attributesOfItem(atPath: remotePi.path)[
                .posixPermissions
            ] as? NSNumber
        )
        #expect(remoteMode.intValue == 0o600)
    }

    @Test func installsAuditablePiExtension() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.pi)
        #expect(installer.isInstalled(.pi))
        let source = try String(
            contentsOf: home.appendingPathComponent(
                ".pi/agent/extensions/omg-agent-status.ts"
            ),
            encoding: .utf8
        )
        #expect(source.contains("marker: \(AgentHookInstaller.marker)"))
        #expect(source.contains("omg-agent-pi-${process.pid}"))
        #expect(source.contains("omg_liveness=pid"))
        #expect(source.contains("process.env.SSH_CONNECTION"))
        #expect(source.contains("sessionManager?.getSessionId"))
        #expect(source.contains("omg_conversation="))
        #expect(source.contains("sessionManager?.getCwd"))
        #expect(source.contains("omg_cwd="))
        #expect(source.contains("agent_settled"))
        #expect(source.contains("if (!context.isIdle()) return"))
        #expect(source.contains("subagent:async-started"))
        #expect(source.contains("subagent:async-complete"))
        #expect(source.contains("pi-background-tasks:terminal:v1"))
        #expect(source.contains("omg_phase=${phase}"))
        #expect(source.contains("Session shutdown is lifecycle cleanup, not task completion"))
        #expect(source.contains("report(\"idle\", false, context);\n    report(undefined, true, context);"))
        #expect(source.contains("ask_user_question"))
        let mode = try #require(
            FileManager.default.attributesOfItem(atPath: home.appendingPathComponent(
                ".pi/agent/extensions/omg-agent-status.ts"
            ).path)[.posixPermissions] as? NSNumber
        )
        #expect(mode.intValue == 0o600)
        try installer.uninstall(.pi)
        #expect(!installer.isInstalled(.pi))
    }

    @Test func antigravityHookWalksSetpgidShellParentAndClearsInvalidSDKROOT() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.antigravity)
        #expect(installer.isInstalled(.antigravity))
        #expect(!installer.isHookRemovedByUser(.antigravity))

        let configURL = home.appendingPathComponent(".gemini/config/hooks.json")
        let root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
        )
        let hooks = try #require(root["omg-agent-status"] as? [String: Any])
        let stopEntries = try #require(hooks["Stop"] as? [[String: Any]])
        let stopCommand = try #require(stopEntries.first?["command"] as? String)

        // Simulate `agy`'s exact Go hook runner: a foreground TUI process group on a PTY
        // spawning `/bin/sh -c <hook>` with `Setpgid: true` and a broken `SDKROOT`.
        let runner = Process()
        runner.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        runner.arguments = [
            "-c",
            """
            import fcntl, json, os, pty, subprocess, sys, termios
            master, slave = pty.openpty()
            holder_code = '''
            import fcntl, json, os, subprocess, sys, termios
            os.setsid()
            slave = int(sys.argv[1])
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            agy_pgid = os.getpgrp()
            env = dict(os.environ, SDKROOT="/nonexistent/sdkroot", DEVELOPER_DIR="/nonexistent/devdir")
            env.pop("SSH_CONNECTION", None)
            env.pop("OMG_RUNTIME_REMOTE", None)
            env.pop("OMG_RUNTIME_BIN", None)
            proc = subprocess.Popen(
                ["/bin/sh", "-c", sys.argv[2]],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                preexec_fn=lambda: os.setpgid(0, 0),
            )
            out, err = proc.communicate(b'{"conversationId":"conv-agy-local","fullyIdle":true}', timeout=5)
            print(json.dumps({
                "rc": proc.returncode,
                "agy_pgid": agy_pgid,
                "stdout": out.decode("utf-8", "replace").strip(),
                "stderr": err.decode("utf-8", "replace").strip(),
            }), flush=True)
            '''
            holder = subprocess.Popen(
                [sys.executable, "-c", holder_code, str(slave), sys.argv[1]],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                pass_fds=(slave,),
            )
            line = holder.stdout.readline().decode("utf-8", "replace").strip()
            holder_err = holder.stderr.read()
            os.set_blocking(master, False)
            try:
                pty_seq = os.read(master, 65536).decode("utf-8", "replace")
            except BlockingIOError:
                pty_seq = ""
            os.close(master)
            os.close(slave)
            assert holder.wait(timeout=5) == 0, holder_err
            payload = json.loads(line)
            payload["pty"] = pty_seq
            print(json.dumps(payload))
            """,
            stopCommand,
        ]
        let outPipe = Pipe()
        runner.environment = [
            "HOME": home.path,
            "PATH": "/usr/bin:/bin",
        ]
        runner.standardOutput = outPipe
        runner.standardError = Pipe()
        try runner.run()
        runner.waitUntilExit()
        #expect(runner.terminationStatus == 0)

        let rawOutput = (String(
            data: outPipe.fileHandleForReading.readDataToEndOfFile(),
            encoding: .utf8
        ) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = try #require(
            JSONSerialization.jsonObject(with: Data(rawOutput.utf8)) as? [String: Any]
        )
        #expect(payload["rc"] as? Int == 0)
        #expect(payload["stderr"] as? String == "")
        let agyPGID = try #require(payload["agy_pgid"] as? Int)
        let ptyOutput = try #require(payload["pty"] as? String)
        #expect(ptyOutput.contains("omg-agent-antigravity-\(agyPGID);"))
        #expect(ptyOutput.contains("omg_liveness=pgid;omg_state=done"))
        #expect(ptyOutput.contains("omg_conversation=conv-agy-local"))

        try installer.uninstall(.antigravity)
        #expect(installer.isHookRemovedByUser(.antigravity))
        try installer.install(.antigravity)
        #expect(!installer.isHookRemovedByUser(.antigravity))
    }

    @MainActor
    private func renderedPixelCount(_ image: NSImage) -> Int {
        let size = 32
        guard let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: size,
            pixelsHigh: size,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
            return 0
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        NSColor.clear.setFill()
        NSRect(x: 0, y: 0, width: size, height: size).fill()
        image.draw(in: NSRect(x: 2, y: 2, width: size - 4, height: size - 4))
        NSGraphicsContext.restoreGraphicsState()
        var count = 0
        for y in 0..<size {
            for x in 0..<size where (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.1 {
                count += 1
            }
        }
        return count
    }

    @Test func rewritingExistingUserConfigsWritesPrivate0600OmgBakBackupsAcrossAgents() throws {
        struct BackupTarget {
            let agent: SupportedAgent
            let relPath: String
            let initialContent: String
        }
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-agent-bak-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }

        let targets: [BackupTarget] = [
            .init(agent: .claude, relPath: ".claude/settings.json", initialContent: "{\"theme\":\"dark\"}\n"),
            .init(agent: .qwen, relPath: ".qwen/settings.json", initialContent: "{\"model\":\"qwen-coder\"}\n"),
            .init(agent: .antigravity, relPath: ".gemini/config/hooks.json", initialContent: "{}\n"),
            .init(agent: .cursor, relPath: ".cursor/hooks.json", initialContent: "{\"hooks\":{}}\n"),
            .init(agent: .codex, relPath: ".codex/hooks.json", initialContent: "{\"hooks\":{}}\n"),
            .init(agent: .hermes, relPath: ".hermes/config.yaml", initialContent: "model: sonnet\n"),
            .init(agent: .kimi, relPath: ".kimi-code/config.toml", initialContent: "model = \"k2\"\n"),
        ]

        for target in targets {
            let url = home.appendingPathComponent(target.relPath)
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data(target.initialContent.utf8).write(to: url)
            try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: url.path)
        }
        let codexConfig = home.appendingPathComponent(".codex/config.toml")
        try Data("[features]\nother = true\n".utf8).write(to: codexConfig)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: codexConfig.path)

        let installer = AgentHookInstaller(homeURL: home)
        for target in targets {
            try installer.install(target.agent)
        }

        for target in targets {
            let bakURL = home.appendingPathComponent(target.relPath).appendingPathExtension("omg.bak")
            #expect(FileManager.default.fileExists(atPath: bakURL.path), "Missing .omg.bak for \(target.relPath)")
            let content = try String(contentsOf: bakURL, encoding: .utf8)
            #expect(content == target.initialContent)
            let perms = try (FileManager.default.attributesOfItem(atPath: bakURL.path)[.posixPermissions] as? NSNumber)?.intValue
            #expect((perms ?? 0) & 0o777 == 0o600)

            let snapshotURL = home.appendingPathComponent(target.relPath + ".omg-backup")
            #expect(FileManager.default.fileExists(atPath: snapshotURL.path), "Missing .omg-backup for \(target.relPath)")
            let snapshotPerms = try (FileManager.default.attributesOfItem(atPath: snapshotURL.path)[.posixPermissions] as? NSNumber)?.intValue
            #expect((snapshotPerms ?? 0) & 0o777 == 0o600)
        }

        let codexConfigBak = codexConfig.appendingPathExtension("omg.bak")
        #expect(try String(contentsOf: codexConfigBak, encoding: .utf8) == "[features]\nother = true\n")
        let codexPerms = try (FileManager.default.attributesOfItem(atPath: codexConfigBak.path)[.posixPermissions] as? NSNumber)?.intValue
        #expect((codexPerms ?? 0) & 0o777 == 0o600)
        let codexSnapshot = home.appendingPathComponent(".codex/config.toml.omg-backup")
        let codexSnapshotPerms = try (FileManager.default.attributesOfItem(atPath: codexSnapshot.path)[.posixPermissions] as? NSNumber)?.intValue
        #expect((codexSnapshotPerms ?? 0) & 0o777 == 0o600)

        let audit = installer.backupAudit()
        #expect(audit.backupCount == (targets.count + 1) * 2)
        #expect(audit.insecureBackupCount == 0)
    }

    @Test func privateFileWriterAndHookInstallerRejectDanglingSymlinksAndAuditOmgBackupFiles() throws {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("omg-symlink-guard-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }

        let missingTarget = home.appendingPathComponent("nonexistent/outside-secret.json")
        let danglingFile = home.appendingPathComponent("dangling-settings.json")
        try FileManager.default.createSymbolicLink(at: danglingFile, withDestinationURL: missingTarget)
        #expect(throws: OMGPrivateFileWriter.WriteError.self) {
            try OMGPrivateFileWriter.writeAtomically(Data("{}".utf8), to: danglingFile)
        }
        #expect(!FileManager.default.fileExists(atPath: missingTarget.path))

        let danglingDir = home.appendingPathComponent("dangling-dir")
        try FileManager.default.createSymbolicLink(
            at: danglingDir,
            withDestinationURL: home.appendingPathComponent("missing-dir")
        )
        #expect(throws: OMGPrivateFileWriter.WriteError.self) {
            try OMGPrivateFileWriter.writeAtomically(
                Data("{}".utf8),
                to: danglingDir.appendingPathComponent("secret.json")
            )
        }

        // Dangling symlink on agent hook config or `.omg-backup` must be rejected by installer.
        let claudeDir = home.appendingPathComponent(".claude", isDirectory: true)
        try FileManager.default.createDirectory(at: claudeDir, withIntermediateDirectories: true)
        let claudeSettings = claudeDir.appendingPathComponent("settings.json")
        try FileManager.default.createSymbolicLink(at: claudeSettings, withDestinationURL: missingTarget)
        let installer = AgentHookInstaller(homeURL: home)
        #expect(throws: (any Error).self) {
            try installer.install(.claude)
        }

        try FileManager.default.removeItem(at: claudeSettings)
        try Data("{\"theme\":\"dark\"}\n".utf8).write(to: claudeSettings)
        let claudeOmgBackup = home.appendingPathComponent(".claude/settings.json.omg-backup")
        try FileManager.default.createSymbolicLink(at: claudeOmgBackup, withDestinationURL: missingTarget)
        #expect(throws: (any Error).self) {
            try installer.install(.claude)
        }
        try FileManager.default.removeItem(at: claudeOmgBackup)

        // Dangling symlink on Hermes YAML config or executable hook script is rejected, and backupAudit checks hermes-hook.sh backups.
        let hermesConfigDir = home.appendingPathComponent(".hermes", isDirectory: true)
        try FileManager.default.createDirectory(at: hermesConfigDir, withIntermediateDirectories: true)
        let hermesConfig = hermesConfigDir.appendingPathComponent("config.yaml")
        try FileManager.default.createSymbolicLink(at: hermesConfig, withDestinationURL: missingTarget)
        #expect(throws: (any Error).self) {
            try installer.install(.hermes)
        }
        try FileManager.default.removeItem(at: hermesConfig)

        let hermesHookDir = home.appendingPathComponent(".config/oh-my-ghostty/agent-status", isDirectory: true)
        try FileManager.default.createDirectory(at: hermesHookDir, withIntermediateDirectories: true)
        let hermesScript = hermesHookDir.appendingPathComponent("hermes-hook.sh")
        try FileManager.default.createSymbolicLink(at: hermesScript, withDestinationURL: missingTarget)
        #expect(throws: (any Error).self) {
            try installer.install(.hermes)
        }
        try FileManager.default.removeItem(at: hermesScript)
        try installer.install(.hermes)
        let scriptMode = try (FileManager.default.attributesOfItem(atPath: hermesScript.path)[.posixPermissions] as? NSNumber)?.intValue
        #expect((scriptMode ?? 0) & 0o777 == 0o700)

        let hermesScriptBackup = home.appendingPathComponent(".config/oh-my-ghostty/agent-status/hermes-hook.sh.omg-backup")
        try Data("#!/bin/sh\n".utf8).write(to: hermesScriptBackup)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: hermesScriptBackup.path)
        let audit = installer.backupAudit()
        #expect(audit.backupCount >= 1)
        #expect(audit.insecureBackupCount == 1)
    }

    @Test func reducerPreservesAttentionOverSiblingWorkingAndClearsPriorCompletionOnNewTurn() throws {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(signal(agent: .claude, state: "working", instance: 100))
        guard case .set(let childAttention) = reducer.consume(signal(
            agent: .claude,
            state: "needsAttention",
            instance: 101,
            attention: .permission
        )) else {
            Issue.record("Expected child permission attention")
            return
        }
        #expect(childAttention.state == .needsAttention)
        #expect(childAttention.attentionKind == .permission)

        // A non-prompt working heartbeat from the parent context must not bury active attention,
        // and a background working signal on the same context is also ignored while waiting.
        guard case .set(let stillWaiting) = reducer.consume(signal(
            agent: .claude,
            state: "working",
            instance: 100
        )) else {
            Issue.record("Expected reducer activity")
            return
        }
        #expect(stillWaiting.state == .needsAttention)
        #expect(reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-101",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_state=working;omg_phase=background"
        )) == nil)

        // Starting an explicit new prompt turn (`omg_event=prompt`) clears stale attention/completion.
        guard case .set(let nextTurn) = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-100",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_state=working;omg_event=prompt"
        )) else {
            Issue.record("Expected new turn working state")
            return
        }
        #expect(nextTurn.state == .working)

        // Prior-turn `done` on an earlier context is downgraded to `idle` when a new working turn begins.
        _ = reducer.consume(signal(agent: .claude, state: "done", instance: 100))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-codex-200",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_state=working;omg_event=prompt"
        ))
        _ = reducer.consume(signal(agent: .codex, state: "idle", instance: 200))
        #expect(reducer.currentActivity?.state == .idle)
    }

    @Test func openCodeExtensionHandlesResumedSessionsChildPromptsServeModeAndCleanExit() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.opencode)
        let pluginURL = home.appendingPathComponent(".config/opencode/plugin/omg-agent-status.js")
        var jsSource = try String(contentsOf: pluginURL, encoding: .utf8)
        jsSource = jsSource
            .replacingOccurrences(of: #"import \{[^}]+\} from "node:[^"]+";"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "export const OmgAgentStatus =", with: "globalThis.OmgAgentStatus =")

        let ctx = try #require(JSContext())
        let harness = """
        globalThis.__reports = [];
        globalThis.__ttyOpens = 0;
        globalThis.__exitHandlers = [];
        globalThis.process = {
          pid: 4242,
          env: { OMG_RUNTIME_BIN: "/mock/omgd" },
          cwd: () => "/work/repo",
          once: (ev, fn) => { if (ev === "exit") globalThis.__exitHandlers.push(fn); }
        };
        globalThis.spawnSync = (_bin, args) => {
          if (!globalThis.process.env.OMG_RUNTIME_BIN) return { status: 1 };
          globalThis.__reports.push(args);
          return { status: 0 };
        };
        globalThis.openSync = () => {
          globalThis.__ttyOpens += 1;
          const err = new Error("ENXIO: no such device or address, open '/dev/tty'");
          throw err;
        };
        globalThis.writeSync = () => {};
        globalThis.closeSync = () => {};
        """
        ctx.evaluateScript(harness)
        ctx.evaluateScript(jsSource)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))

        ctx.evaluateScript("""
        globalThis.__resolved = "";
        (async () => {
          const plugin = await globalThis.OmgAgentStatus();
          // 1. Cold initial idle on a resumed session (`opencode -c`) must emit `idle`, NEVER false `done`.
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-resumed", status: { type: "idle" } } } });
          // 2. Busy activity on that resumed session auto-registers it and emits `working` + `--event prompt`.
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-resumed", status: { type: "busy" } } } });
          // 3. Child subagent (`parentID != nil`) busy/idle is ignored, while child permission/question prompts surface on root!
          await plugin.event({ event: { type: "session.created", properties: { info: { id: "ses-child", parentID: "ses-resumed" } } } });
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-child", status: { type: "idle" } } } });
          await plugin.event({ event: { type: "permission.asked", properties: { sessionID: "ses-child" } } });
          await plugin.event({ event: { type: "permission.replied", properties: { sessionID: "ses-child" } } });
          await plugin.event({ event: { type: "question.asked", properties: { sessionID: "ses-child" } } });
          await plugin.event({ event: { type: "question.replied", properties: { sessionID: "ses-child" } } });
          // 4. Root session finishing busy work emits `done`, and subsequent idle emits `idle`.
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-resumed", status: { type: "idle" } } } });
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-resumed", status: { type: "idle" } } } });
          // 5. Headless `opencode serve` without OMG_RUNTIME_BIN or `/dev/tty` catches ENXIO cleanly.
          delete globalThis.process.env.OMG_RUNTIME_BIN;
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "ses-resumed", status: { type: "busy" } } } });
          globalThis.process.env.OMG_RUNTIME_BIN = "/mock/omgd";
          for (const fn of globalThis.__exitHandlers) fn();
          globalThis.__resolved = JSON.stringify({ reports: globalThis.__reports, ttyOpens: globalThis.__ttyOpens });
        })();
        """)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))
        let jsonString = try #require(ctx.evaluateScript("globalThis.__resolved")?.toString())
        let parsed = try #require(JSONSerialization.jsonObject(with: Data(jsonString.utf8)) as? [String: Any])
        let reports = try #require(parsed["reports"] as? [[String]])
        // `/dev/tty` was opened ONLY once (step 5 when OMG_RUNTIME_BIN was unset); steps 1-4 used socket-first reporting.
        #expect(parsed["ttyOpens"] as? Int == 1)
        let states = reports.map { $0[2] }
        #expect(states == [
            "idle",
            "working",
            "needsAttention",
            "working",
            "needsAttention",
            "working",
            "done",
            "idle",
            "idle",
            "end",
        ])
        #expect(reports[1].contains("--event") && reports[1].contains("prompt"))
        #expect(reports[2].suffix(2) == ["--attention", "permission"] && reports[2][3] == "ses-resumed")
        #expect(reports[4].suffix(2) == ["--attention", "question"] && reports[4][3] == "ses-resumed")
    }

    @Test func piExtensionPreservesQuestionAttentionAcrossSiblingToolsAndReconcilesOrphanedSubagents() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.pi)
        let pluginURL = home.appendingPathComponent(".pi/agent/extensions/omg-agent-status.ts")
        var jsSource = try String(contentsOf: pluginURL, encoding: .utf8)
        let replacements: [(String, String)] = [
            (#"import \{[^}]+\} from "node:[^"]+";"#, ""),
            ("export default function (pi: any)", "globalThis.OmgPiPlugin = function (pi)"),
            ("state?: string", "state"),
            ("context?: any", "context"),
            ("attention?: string", "attention"),
            ("phase?: string", "phase"),
            ("eventKind?: string", "eventKind"),
            (": number | undefined", ""),
            ("<string>", ""),
            ("(onReply?: () => void)", "(onReply)"),
            (": any", ""),
        ]
        for (pattern, replacement) in replacements {
            if pattern.hasPrefix("import") {
                jsSource = jsSource.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
            } else {
                jsSource = jsSource.replacingOccurrences(of: pattern, with: replacement)
            }
        }

        let ctx = try #require(JSContext())
        ctx.evaluateScript("""
        globalThis.__reports = [];
        globalThis.__timers = [];
        globalThis.process = {
          pid: 5150,
          env: { OMG_RUNTIME_BIN: "/mock/omgd" },
          cwd: () => "/work/pi"
        };
        globalThis.setTimeout = (fn, _ms) => {
          const handle = { fn, cancelled: false, unref: () => {} };
          globalThis.__timers.push(handle);
          return handle;
        };
        globalThis.clearTimeout = (handle) => { if (handle) handle.cancelled = true; };
        globalThis.spawnSync = (_bin, args) => {
          globalThis.__reports.push(args);
          return { status: 0 };
        };
        globalThis.openSync = () => 1;
        globalThis.writeSync = () => {};
        globalThis.closeSync = () => {};
        """)
        ctx.evaluateScript(jsSource)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))

        ctx.evaluateScript("""
        globalThis.__piResolved = "";
        (async () => {
          const handlers = new Map();
          const bus = new Map();
          const pi = {
            on: (name, fn) => handlers.set(name, fn),
            events: {
              on: (name, fn) => {
                if (!bus.has(name)) bus.set(name, new Set());
                bus.get(name).add(fn);
                return () => bus.get(name)?.delete(fn);
              },
              emit: (name, payload) => {
                for (const fn of Array.from(bus.get(name) ?? [])) fn(payload);
              }
            }
          };
          globalThis.OmgPiPlugin(pi);
          let idle = false;
          const context = {
            isIdle: () => idle,
            sessionManager: { getSessionId: () => "pi-conv-1", getCwd: () => "/work/pi" }
          };
          await handlers.get("agent_start")({}, context);
          // Ask-user question starts concurrently with a sibling bash tool:
          await handlers.get("tool_execution_start")({ toolName: "ask_user_question", toolCallId: "q-1" }, context);
          await handlers.get("tool_execution_start")({ toolName: "bash", toolCallId: "b-1" }, context);
          // Sibling bash finishing MUST NOT overwrite `needsAttention`!
          await handlers.get("tool_execution_end")({ toolName: "bash", toolCallId: "b-1" }, context);
          const countBeforeQuestionEnds = globalThis.__reports.length;
          await handlers.get("tool_execution_end")({ toolName: "ask_user_question", toolCallId: "q-1" }, context);

          // Orphaned subagent run with no RPC responder reconciles on settle timer instead of hanging forever:
          pi.events.emit("subagent:async-started", { id: "orphan-sub-1" });
          idle = true;
          await handlers.get("agent_settled")({}, context);
          const beforeTimerStates = globalThis.__reports.map((r) => r[2]);
          for (const t of globalThis.__timers) {
            if (!t.cancelled) t.fn();
          }

          // Aborted turn clears orphaned background/subagent counts immediately:
          idle = false;
          await handlers.get("agent_start")({}, context);
          pi.events.emit("subagent:async-started", { id: "orphan-sub-2" });
          idle = true;
          await handlers.get("agent_settled")({ aborted: true }, context);

          globalThis.__piResolved = JSON.stringify({
            countBeforeQuestionEnds,
            beforeTimerStates,
            finalStates: globalThis.__reports.map((r) => r[2]),
            reports: globalThis.__reports
          });
        })();
        """)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))
        let jsonString = try #require(ctx.evaluateScript("globalThis.__piResolved")?.toString())
        let parsed = try #require(JSONSerialization.jsonObject(with: Data(jsonString.utf8)) as? [String: Any])
        // Only `agent_start` ("working") and `ask_user_question` ("needsAttention") emitted before `q-1` finished!
        #expect(parsed["countBeforeQuestionEnds"] as? Int == 2)
        #expect(parsed["beforeTimerStates"] as? [String] == ["working", "needsAttention", "working", "working"])
        #expect(parsed["finalStates"] as? [String] == [
            "working",
            "needsAttention",
            "working",
            "working",
            "done",
            "working",
            "done",
        ])
    }

    @Test func hookReportersSanitizeInvalidAndLeadingDashConversationIDsAndClearSDKROOT() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.codex)
        try installer.install(.opencode)
        try installer.install(.pi)

        let codexRoot = try #require(
            JSONSerialization.jsonObject(
                with: Data(contentsOf: home.appendingPathComponent(".codex/hooks.json"))
            ) as? [String: Any]
        )
        let codexHooks = try #require(codexRoot["hooks"] as? [String: Any])
        let starts = try #require(codexHooks["SessionStart"] as? [[String: Any]])
        let owned = try #require(starts.first { $0[AgentHookInstaller.marker] != nil })
        let commands = try #require(owned["hooks"] as? [[String: Any]])
        let command = try #require(commands.first?["command"] as? String)
        #expect(command.contains("env -u SDKROOT -u DEVELOPER_DIR python3"))

        let helper = home.appendingPathComponent("omgd-strict-mock")
        let strictMock = """
        #!/usr/bin/env python3
        import json, re, sys
        args = sys.argv[1:]
        conv = args[3]
        if conv != "-" and (conv.startswith("-") or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", conv)):
            sys.exit(1)
        open(sys.argv[0] + ".out", "w").write(json.dumps(args))
        sys.exit(0)
        """
        try strictMock.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        for badID in ["-leading-dash", "ns:conv", "dir/conv", "~tilde"] {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/sh")
            proc.arguments = ["-c", command]
            proc.currentDirectoryURL = home
            proc.environment = [
                "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
                "OMG_RUNTIME_BIN": helper.path,
                "SDKROOT": "/nonexistent/sdkroot",
                "DEVELOPER_DIR": "/nonexistent/devdir",
            ]
            let stdin = Pipe()
            proc.standardInput = stdin
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            try proc.run()
            let payload = try JSONSerialization.data(withJSONObject: ["session_id": badID])
            try stdin.fileHandleForWriting.write(contentsOf: payload)
            try stdin.fileHandleForWriting.close()
            proc.waitUntilExit()
            #expect(proc.terminationStatus == 0)
            let recorded = try JSONDecoder().decode(
                [String].self,
                from: Data(contentsOf: URL(fileURLWithPath: helper.path + ".out"))
            )
            #expect(recorded.prefix(4) == ["report", "codex", "idle", "-"])
        }

        // Verify TTY OSC 3008 fallback still preserves URL-encoded `omg_conversation` when `OMG_RUNTIME_BIN` is absent.
        let ptyCheck = Process()
        ptyCheck.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        ptyCheck.arguments = [
            "-c",
            """
            import fcntl, os, pty, subprocess, sys, termios
            master, slave = pty.openpty()
            holder = '''
            import fcntl, os, signal, subprocess, sys, termios
            signal.signal(signal.SIGHUP, signal.SIG_IGN)
            os.setsid()
            slave = int(sys.argv[1])
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            env = dict(os.environ, SDKROOT="/nonexistent/sdkroot", DEVELOPER_DIR="/nonexistent/devdir")
            env.pop("OMG_RUNTIME_BIN", None)
            p = subprocess.Popen(["/bin/sh", "-c", sys.argv[2]], stdin=subprocess.PIPE, env=env)
            p.communicate(b'{"session_id":"ns:conv/1~a"}', timeout=5)
            print("ok", flush=True)
            '''
            sub = subprocess.Popen(
                [sys.executable, "-c", holder, str(slave), sys.argv[1]],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                pass_fds=(slave,),
            )
            assert sub.stdout.readline().strip() == b"ok"
            os.set_blocking(master, False)
            data = os.read(master, 65536).decode("utf-8", "replace")
            # macOS can defer the session leader's reap until the PTY is closed.
            os.close(master)
            os.close(slave)
            assert sub.wait(timeout=5) == 0
            sys.stdout.write(data)
            """,
            command,
        ]
        let ptyOut = Pipe()
        let ptyErr = Pipe()
        ptyCheck.environment = [
            "HOME": home.path,
            "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
        ]
        ptyCheck.standardOutput = ptyOut
        ptyCheck.standardError = ptyErr
        try ptyCheck.run()
        let oscFallback = String(data: ptyOut.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let ptyErrText = String(data: ptyErr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        ptyCheck.waitUntilExit()
        #expect(ptyCheck.terminationStatus == 0, Comment(rawValue: ptyErrText))
        #expect(oscFallback.contains("omg_conversation=ns%3Aconv%2F1~a"))

        // Verify OpenCode and Pi JS plugins also coerce leading `-` and non-slug conversation IDs to `"-"`.
        let openCodeSource = try String(
            contentsOf: home.appendingPathComponent(".config/opencode/plugin/omg-agent-status.js"),
            encoding: .utf8
        )
        #expect(openCodeSource.contains("/^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/"))
        let piSource = try String(
            contentsOf: home.appendingPathComponent(".pi/agent/extensions/omg-agent-status.ts"),
            encoding: .utf8
        )
        #expect(piSource.contains("/^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/"))
    }

    @Test func activeProcessGroupContextSurvivesForegroundChildShiftInLocalPolling() {
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-codex-100",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=working"
        ))

        // Foreground PGID shifted to child tool 200 while session leader PGID 100 is still alive:
        // local 1Hz polling must NOT clobber `working` with synthesized `idle`.
        #expect(reducer.hasActiveLocalContext(
            for: .codex,
            processGroupID: 200,
            isProcessAlive: { _ in false },
            isProcessGroupAlive: { $0 == 100 }
        ))

        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-codex-100",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=needsAttention;omg_attention=permission"
        ))
        #expect(reducer.hasActiveLocalContext(
            for: .codex,
            processGroupID: 200,
            isProcessAlive: { _ in false },
            isProcessGroupAlive: { $0 == 100 }
        ))

        // Once PGID 100 exits or settles to `done`, a newly detected PGID 200 may supersede it.
        #expect(!reducer.hasActiveLocalContext(
            for: .codex,
            processGroupID: 200,
            isProcessAlive: { _ in false },
            isProcessGroupAlive: { _ in false }
        ))
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-codex-100",
            metadata: "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state=done"
        ))
        #expect(!reducer.hasActiveLocalContext(
            for: .codex,
            processGroupID: 200,
            isProcessAlive: { _ in false },
            isProcessGroupAlive: { $0 == 100 }
        ))
    }

    @Test func reducerKeysByContextAndReducesRootAndChildSubWork() throws {
        var reducer = AgentContextSignalReducer()
        let rootID = "omg-agent-claude-500"

        // Root foreground turn starts.
        guard case .set(let rootWorking) = reducer.consume(.init(
            action: .start,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=prompt"
        )) else {
            Issue.record("Expected root working")
            return
        }
        #expect(rootWorking.state == .working && rootWorking.phase == nil)

        // Child subagent starts in background — root foreground working (4) still outranks bg (3).
        guard case .set(let stillFg) = reducer.consume(.init(
            action: .start,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-1;omg_phase=background"
        )) else {
            Issue.record("Expected foreground working while root is active")
            return
        }
        #expect(stillFg.state == .working && stillFg.phase == nil)

        // Root finishes (`done`), while child `sub-1` is still running -> background working (3 > 1).
        guard case .set(let bgWorking) = reducer.consume(.init(
            action: .start,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=done"
        )) else {
            Issue.record("Expected background working while child is active")
            return
        }
        #expect(bgWorking.state == .working && bgWorking.phase == .background)

        // Child requests permission -> bubbles up to `needsAttention` (5).
        guard case .set(let childAttention) = reducer.consume(.init(
            action: .start,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=needsAttention;omg_attention=permission;omg_context=sub-1"
        )) else {
            Issue.record("Expected child needsAttention")
            return
        }
        #expect(childAttention.state == .needsAttention && childAttention.attentionKind == .permission)

        // Unqualified sibling `working` on same child cannot clobber `needsAttention`.
        #expect(reducer.consume(.init(
            action: .start,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-1"
        )) == nil)

        // Child completes via `end` with `omg_context=sub-1` -> cleanly removes child (NOT an error)
        // and surfaces root `done`!
        guard case .set(let allDone) = reducer.consume(.init(
            action: .end,
            id: rootID,
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_context=sub-1"
        )) else {
            Issue.record("Expected root done after last child ends")
            return
        }
        #expect(allDone.state == .done)

        // Typed Tier 2 shadows Tier 3 (`omg_tier=fallback`) for the same agent.
        guard case .set(let shadowed) = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-501",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_state=needsAttention;omg_tier=fallback"
        )) else {
            Issue.record("Expected typed record to shadow fallback")
            return
        }
        #expect(shadowed.state == .done)
    }

    @Test func reducerUnlocksAttentionWithAttentionResolvedEvent() throws {
        var reducer = AgentContextSignalReducer()
        let id = "omg-agent-pi-600"
        _ = reducer.consume(.init(
            action: .start,
            id: id,
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=needsAttention;omg_attention=question"
        ))
        // Unqualified `working` (e.g. sibling PostToolUse) must not clobber `needsAttention`.
        #expect(reducer.consume(.init(
            action: .start,
            id: id,
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=working"
        )) == nil)
        #expect(reducer.currentActivity?.state == .needsAttention)

        // Explicit `omg_event=attention_resolved` unlocks `needsAttention -> working`.
        guard case .set(let unlocked) = reducer.consume(.init(
            action: .start,
            id: id,
            metadata: "type=app;omg_agent=pi;omg_scope=local;omg_liveness=pid;omg_state=working;omg_event=attention_resolved"
        )) else {
            Issue.record("Expected attention_resolved to unlock working")
            return
        }
        #expect(unlocked.state == .working)
    }

    @Test func manifestsDeclareAntigravityNativeBlockedAndHermesWorkingPostLLMCall() {
        #expect(SupportedAgent.antigravity.definition.supportsNativeOSC7501Blocked)
        #expect(!SupportedAgent.codex.definition.supportsNativeOSC7501Blocked)
        let hermesPost = SupportedAgent.hermes.definition.hook.events.first {
            $0.name == "post_llm_call"
        }
        #expect(hermesPost?.state == .working)
        let claudeEvents = Set(SupportedAgent.claude.definition.hook.events.map(\.name))
        #expect(claudeEvents.contains("SubagentStart"))
        #expect(claudeEvents.contains("SubagentStop"))
    }

    @Test func antigravityStopHookMapsTerminalStepTypeToDoneNotNeedsAttention() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.antigravity)
        let root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf:
                home.appendingPathComponent(".gemini/config/hooks.json")
            )) as? [String: Any]
        )
        let hooks = try #require(root["omg-agent-status"] as? [String: Any])
        let stops = try #require(hooks["Stop"] as? [[String: Any]])
        let command = try #require(stops.first?["command"] as? String)
        let helper = home.appendingPathComponent("mock-omgd")
        let capture = home.appendingPathComponent("args")
        try "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$OMG_TEST_REPORT\"\n"
            .write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", command]
        process.currentDirectoryURL = home
        process.environment = [
            "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
            "OMG_RUNTIME_BIN": helper.path,
            "OMG_TEST_REPORT": capture.path,
        ]
        let input = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        try input.fileHandleForWriting.write(contentsOf: Data(
            "{\"conversationId\":\"conv-term\",\"terminationReason\":\"TERMINAL_STEP_TYPE\"}".utf8
        ))
        try input.fileHandleForWriting.close()
        process.waitUntilExit()
        let args = try String(contentsOf: capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(args.prefix(4) == ["report", "antigravity", "done", "conv-term"])
        #expect(!args.contains("--attention"))
    }

    @Test func claudeAndCodexHooksScopeSubagentsAndIgnoreReentrantStop() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let installer = AgentHookInstaller(homeURL: home)
        try installer.install(.claude)
        try installer.install(.codex)
        let helper = home.appendingPathComponent("mock-omgd")
        try "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$OMG_TEST_REPORT\"\n"
            .write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        func hookCmd(at relativePath: String, event: String) throws -> String {
            let root = try #require(
                JSONSerialization.jsonObject(with: Data(contentsOf:
                    home.appendingPathComponent(relativePath)
                )) as? [String: Any]
            )
            let hooks = try #require(root["hooks"] as? [String: Any])
            let entries = try #require(hooks[event] as? [[String: Any]])
            let owned = try #require(entries.first { $0[AgentHookInstaller.marker] != nil })
            let commands = try #require(owned["hooks"] as? [[String: Any]])
            return try #require(commands.first?["command"] as? String)
        }

        func runHook(_ command: String, stdin: String) throws -> [String]? {
            let capture = home.appendingPathComponent("capture-\(UUID().uuidString)")
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-c", command]
            process.currentDirectoryURL = home
            process.environment = [
                "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
                "OMG_RUNTIME_BIN": helper.path,
                "OMG_TEST_REPORT": capture.path,
            ]
            let input = Pipe()
            process.standardInput = input
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try process.run()
            try input.fileHandleForWriting.write(contentsOf: Data(stdin.utf8))
            try input.fileHandleForWriting.close()
            process.waitUntilExit()
            guard FileManager.default.fileExists(atPath: capture.path) else { return nil }
            return try String(contentsOf: capture, encoding: .utf8)
                .split(separator: "\n").map(String.init)
        }

        // Claude SubagentStart -> working --id sub-1 --phase background
        let subStart = try runHook(
            hookCmd(at: ".claude/settings.json", event: "SubagentStart"),
            stdin: "{\"session_id\":\"s1\",\"agent_id\":\"sub-1\"}"
        )
        #expect(subStart?.prefix(4) == ["report", "claude", "working", "s1"])
        #expect(subStart?.contains("--id") == true && subStart?.contains("sub-1") == true)
        #expect(subStart?.contains("--phase") == true && subStart?.contains("background") == true)

        // Claude SubagentStop -> end --id sub-1
        let subStop = try runHook(
            hookCmd(at: ".claude/settings.json", event: "SubagentStop"),
            stdin: "{\"session_id\":\"s1\",\"agent_id\":\"sub-1\"}"
        )
        #expect(subStop?.prefix(4) == ["report", "claude", "end", "s1"])
        #expect(subStop?.contains("--id") == true && subStop?.contains("sub-1") == true)

        // Claude Stop with stop_hook_active == true -> ignored (no report emitted)
        let reentrantStop = try runHook(
            hookCmd(at: ".claude/settings.json", event: "Stop"),
            stdin: "{\"session_id\":\"s1\",\"stop_hook_active\":true}"
        )
        #expect(reentrantStop == nil)

        // Codex PreToolUse with parent_tool_use_id -> working --id tool-9 --phase background
        let codexSub = try runHook(
            hookCmd(at: ".codex/hooks.json", event: "PreToolUse"),
            stdin: "{\"session_id\":\"c1\",\"parent_tool_use_id\":\"tool-9\"}"
        )
        #expect(codexSub?.prefix(4) == ["report", "codex", "working", "c1"])
        #expect(codexSub?.contains("--id") == true && codexSub?.contains("tool-9") == true)
        #expect(codexSub?.contains("--phase") == true && codexSub?.contains("background") == true)
    }

    @Test func openCodeExtensionTracksBusyChildrenAndEmitsAttentionResolved() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.opencode)
        let pluginURL = home.appendingPathComponent(".config/opencode/plugin/omg-agent-status.js")
        var jsSource = try String(contentsOf: pluginURL, encoding: .utf8)
        jsSource = jsSource
            .replacingOccurrences(of: #"import \{[^}]+\} from "node:[^"]+";"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "export const OmgAgentStatus =", with: "globalThis.OmgAgentStatus =")

        let ctx = try #require(JSContext())
        ctx.evaluateScript("""
        globalThis.__reports = [];
        globalThis.process = {
          pid: 5151,
          env: { OMG_RUNTIME_BIN: "/mock/omgd" },
          cwd: () => "/work/repo",
          once: () => {}
        };
        globalThis.spawnSync = (_bin, args) => { globalThis.__reports.push(args); return { status: 0 }; };
        globalThis.openSync = () => 1;
        globalThis.writeSync = () => {};
        globalThis.closeSync = () => {};
        """)
        ctx.evaluateScript(jsSource)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))

        ctx.evaluateScript("""
        globalThis.__out = "";
        (async () => {
          const plugin = await globalThis.OmgAgentStatus();
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "root-1", status: { type: "busy" } } } });
          await plugin.event({ event: { type: "session.created", properties: { info: { id: "child-1", parentID: "root-1" } } } });
          await plugin.event({ event: { type: "session.status", properties: { sessionID: "child-1", status: { type: "busy" } } } });
          await plugin.event({ event: { type: "permission.asked", properties: { sessionID: "child-1" } } });
          await plugin.event({ event: { type: "permission.replied", properties: { sessionID: "child-1" } } });
          // Root goes idle while child-1 is still busy -> working --phase background (NOT done!)
          await plugin.event({ event: { type: "session.idle", properties: { sessionID: "root-1" } } });
          // Last child finishes -> done!
          await plugin.event({ event: { type: "session.idle", properties: { sessionID: "child-1" } } });
          globalThis.__out = JSON.stringify(globalThis.__reports);
        })();
        """)
        #expect(ctx.exception == nil, Comment(rawValue: ctx.exception?.toString() ?? ""))
        let jsonString = try #require(ctx.evaluateScript("globalThis.__out")?.toString())
        let reports = try #require(JSONSerialization.jsonObject(with: Data(jsonString.utf8)) as? [[String]])
        #expect(reports.map { $0[2] } == ["working", "needsAttention", "working", "working", "done"])
        #expect(reports[2].contains("--event") && reports[2].contains("attention_resolved"))
        #expect(reports[3].contains("--phase") && reports[3].contains("background"))
    }

    @Test func ompExtensionEmitsAttentionResolvedOnToolResult() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.omp)
        let pluginURL = home.appendingPathComponent(".omp/agent/extensions/omg-agent-status.ts")
        let tsSource = try String(contentsOf: pluginURL, encoding: .utf8)
        #expect(tsSource.contains("omp.on(\"tool_result\""))
        #expect(tsSource.contains("\"attention_resolved\""))
        try AgentHookInstaller(homeURL: home).install(.pi)
        let piURL = home.appendingPathComponent(".pi/agent/extensions/omg-agent-status.ts")
        let piSource = try String(contentsOf: piURL, encoding: .utf8)
        #expect(piSource.contains("hadWaiting ? \"attention_resolved\" : undefined"))
    }

    @Test func claudeHooksV15PassOwnerPIDHandleStopFailureAskUserQuestionSubagentStopAndUpgradeFromV14() async throws {
        let currentVersion = AgentHookInstaller.hookVersion
        #expect(currentVersion == 21)
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        let claudeURL = home.appendingPathComponent(".claude/settings.json")
        try FileManager.default.createDirectory(
            at: claudeURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )

        // Seed a realistic `_omg_agent_status_v14` configuration alongside user hooks.
        let legacyV14: [String: Any] = [
            "theme": "dark",
            "hooks": [
                "PreToolUse": [
                    ["matcher": "CustomTool", "hooks": [["type": "command", "command": "echo keep-user-pretool"]]],
                    ["_omg_agent_status": 14, "hooks": [["type": "command", "command": ": _omg_agent_status; : _omg_agent_status_v14; true"]]],
                ],
                "SessionStart": [
                    ["_omg_agent_status": 13, "hooks": [["type": "command", "command": ": _omg_agent_status; : _omg_agent_status_v13; true"]]],
                ],
            ],
        ]
        try JSONSerialization.data(withJSONObject: legacyV14, options: [.prettyPrinted]).write(to: claudeURL)

        let installer = AgentHookInstaller(homeURL: home)
        #expect(installer.installationState(.claude) == .updateAvailable)

        // Verify AgentIntegrationManager automatic stale-hook repair upgrades `_v13`/`_v14` -> current hookVersion.
        let suiteName = "omg.test.claude.v\(currentVersion).\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let manager = await MainActor.run {
            AgentIntegrationManager(
                defaults: defaults,
                homeURL: home,
                connectionTargets: { [] },
                integrationRevision: "test/hooks-\(currentVersion)"
            )
        }
        await manager.refresh(target: "local", automatic: true, hooksOnly: true)
        #expect(installer.installationState(.claude) == .current)

        let root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: claudeURL)) as? [String: Any]
        )
        let hooks = try #require(root["hooks"] as? [String: Any])
        let preToolEntries = try #require(hooks["PreToolUse"] as? [[String: Any]])
        // Preserves user hook + installs BOTH current PreToolUse entries (working + AskUserQuestion|ExitPlanMode).
        #expect(preToolEntries.contains { $0["matcher"] as? String == "CustomTool" })
        let omgPreTool = preToolEntries.filter { $0[AgentHookInstaller.marker] as? Int == currentVersion }
        #expect(omgPreTool.count == 2)
        #expect(omgPreTool.contains { $0["matcher"] == nil })
        #expect(omgPreTool.contains { $0["matcher"] as? String == "AskUserQuestion|ExitPlanMode" })
        #expect(hooks["StopFailure"] != nil)

        func hookCommand(event: String, matcher: String? = nil) throws -> String {
            let entries = try #require(hooks[event] as? [[String: Any]])
            let owned = try #require(entries.first {
                $0[AgentHookInstaller.marker] as? Int == currentVersion &&
                    ($0["matcher"] as? String) == matcher
            })
            let commands = try #require(owned["hooks"] as? [[String: Any]])
            let cmd = try #require(commands.first?["command"] as? String)
            #expect(cmd.contains("_omg_agent_status_v\(currentVersion)"))
            return cmd
        }

        let helper = home.appendingPathComponent("mock-omgd")
        try "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$OMG_TEST_REPORT\"\n"
            .write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        // Spawn via a Python parent that calls `start_new_session=True` (`setsid()`) and nested `/bin/sh`,
        // matching Claude Code's `detached: true` hook execution. Verify `--pid` resolves the Python owner PID!
        func runDetachedHook(_ command: String, stdin: String) throws -> (ownerPID: String, args: [String]?) {
            let capture = home.appendingPathComponent("capture-\(UUID().uuidString)")
            let runner = """
            import os, shlex, subprocess, sys
            cmd = sys.argv[1]
            payload = sys.argv[2]
            subprocess.run(
                ["/bin/sh", "-c", "/bin/sh -c " + shlex.quote(cmd)],
                input=payload, text=True, start_new_session=True
            )
            print(os.getpid(), end="")
            """
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            proc.arguments = ["-c", runner, command, stdin]
            proc.currentDirectoryURL = home
            proc.environment = [
                "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
                "OMG_RUNTIME_BIN": helper.path,
                "OMG_TEST_REPORT": capture.path,
            ]
            let out = Pipe()
            proc.standardOutput = out
            proc.standardError = FileHandle.nullDevice
            try proc.run()
            let ownerOut = try out.fileHandleForReading.readToEnd() ?? Data()
            proc.waitUntilExit()
            let ownerPID = String(data: ownerOut, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard FileManager.default.fileExists(atPath: capture.path) else {
                return (ownerPID, nil)
            }
            let args = try String(contentsOf: capture, encoding: .utf8)
                .split(separator: "\n").map(String.init)
            return (ownerPID, args)
        }

        // 1. UserPromptSubmit resolves ancestor `--pid` across detached `setsid()` + nested `/bin/sh`.
        let promptRun = try runDetachedHook(
            hookCommand(event: "UserPromptSubmit"),
            stdin: "{\"session_id\":\"s-claude\"}"
        )
        let promptArgs = try #require(promptRun.args)
        #expect(promptArgs.prefix(4) == ["report", "claude", "working", "s-claude"])
        if let pidFlagIndex = promptArgs.firstIndex(of: "--pid") {
            #expect(promptArgs[pidFlagIndex + 1] == promptRun.ownerPID)
        } else {
            Issue.record("Expected --pid flag in Claude hook report args: \(promptArgs)")
        }

        // 2. StopFailure -> `error` for parent turn; subagent StopFailure -> scoped `end --id`.
        let stopFailure = try runDetachedHook(
            hookCommand(event: "StopFailure"),
            stdin: "{\"session_id\":\"s-claude\"}"
        )
        #expect(stopFailure.args?.prefix(4) == ["report", "claude", "error", "s-claude"])
        let subStopFailure = try runDetachedHook(
            hookCommand(event: "StopFailure"),
            stdin: "{\"session_id\":\"s-claude\",\"agent_id\":\"sub-err\"}"
        )
        #expect(subStopFailure.args?.prefix(4) == ["report", "claude", "end", "s-claude"])
        #expect(subStopFailure.args?.contains("sub-err") == true)

        // 3. PreToolUse `AskUserQuestion|ExitPlanMode` -> `needsAttention` (`--attention question`),
        //    while general PreToolUse (`working`) skips `AskUserQuestion` and `ExitPlanMode` so it cannot race!
        let askAttention = try runDetachedHook(
            hookCommand(event: "PreToolUse", matcher: "AskUserQuestion|ExitPlanMode"),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"AskUserQuestion\"}"
        )
        #expect(askAttention.args?.prefix(4) == ["report", "claude", "needsAttention", "s-claude"])
        #expect(askAttention.args?.contains("--attention") == true && askAttention.args?.contains("question") == true)

        let generalSkipped = try runDetachedHook(
            hookCommand(event: "PreToolUse", matcher: nil),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"ExitPlanMode\"}"
        )
        #expect(generalSkipped.args == nil)

        let generalBash = try runDetachedHook(
            hookCommand(event: "PreToolUse", matcher: nil),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"Bash\"}"
        )
        #expect(generalBash.args?.prefix(4) == ["report", "claude", "working", "s-claude"])

        // 3b. PostToolUse & non-interrupt PostToolUseFailure on AskUserQuestion|ExitPlanMode emit
        //     `--event attention_resolved` (and `;omg_event=attention_resolved`), while interrupted
        //     PostToolUseFailure (`is_interrupt: true`) is skipped and normal PostToolUse (`Bash`) omits `--event`.
        let postAskResolved = try runDetachedHook(
            hookCommand(event: "PostToolUse"),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"AskUserQuestion\"}"
        )
        #expect(postAskResolved.args?.prefix(4) == ["report", "claude", "working", "s-claude"])
        if let evIdx = postAskResolved.args?.firstIndex(of: "--event") {
            #expect(postAskResolved.args?[evIdx + 1] == "attention_resolved")
        } else {
            Issue.record("Expected --event attention_resolved on PostToolUse(AskUserQuestion)")
        }

        let postBash = try runDetachedHook(
            hookCommand(event: "PostToolUse"),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"Bash\"}"
        )
        #expect(postBash.args?.prefix(4) == ["report", "claude", "working", "s-claude"])
        #expect(postBash.args?.contains("--event") != true)

        let postExitPlanRejected = try runDetachedHook(
            hookCommand(event: "PostToolUseFailure", matcher: "AskUserQuestion|ExitPlanMode"),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"ExitPlanMode\",\"is_interrupt\":false}"
        )
        #expect(postExitPlanRejected.args?.prefix(4) == ["report", "claude", "working", "s-claude"])
        if let evIdx = postExitPlanRejected.args?.firstIndex(of: "--event") {
            #expect(postExitPlanRejected.args?[evIdx + 1] == "attention_resolved")
        } else {
            Issue.record("Expected --event attention_resolved on non-interrupt PostToolUseFailure(ExitPlanMode)")
        }

        let postFailureInterrupted = try runDetachedHook(
            hookCommand(event: "PostToolUseFailure", matcher: "AskUserQuestion|ExitPlanMode"),
            stdin: "{\"session_id\":\"s-claude\",\"tool_name\":\"ExitPlanMode\",\"is_interrupt\":true}"
        )
        #expect(postFailureInterrupted.args == nil)

        // Verify `omg_event=attention_resolved` unlocks `needsAttention -> working` in AgentContextSignalReducer
        // for both foreground and subagent contexts.
        var reducer = AgentContextSignalReducer()
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-99",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=needsAttention;omg_attention=question"
        ))
        #expect(reducer.currentActivity?.state == .needsAttention)
        _ = reducer.consume(.init(
            action: .start,
            id: "omg-agent-claude-99",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_event=attention_resolved"
        ))
        #expect(reducer.currentActivity?.state == .working)

        // 4. SubagentStop safety: even with empty `{}` stdin, NEVER emits unscoped parent `end`!
        let subStopEmpty = try runDetachedHook(
            hookCommand(event: "SubagentStop"),
            stdin: "{}"
        )
        #expect(subStopEmpty.args?.prefix(3) == ["report", "claude", "end"])
        if let idIdx = subStopEmpty.args?.firstIndex(of: "--id") {
            #expect(subStopEmpty.args?[idIdx + 1] == "subagent")
        } else {
            Issue.record("SubagentStop must always carry --id subagent scope")
        }
        let subStopCmd = try hookCommand(event: "SubagentStop")
        #expect(subStopCmd.contains("omg_sub=${omg_sub:-subagent}"))
        #expect(subStopCmd.contains("omg_context=$omg_sub"))
    }

    @Test @MainActor func errorValidationRetainsResumeDescriptorAndLiveAgentAcknowledgesToIdle() async throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        _ = controller.window
        let ephemeral = Process()
        ephemeral.executableURL = URL(fileURLWithPath: "/bin/sleep")
        ephemeral.arguments = ["30"]
        try ephemeral.run()
        let ephemeralPID = Int(ephemeral.processIdentifier)
        defer {
            if ephemeral.isRunning { ephemeral.terminate() }
            controller.window?.delegate = nil
            controller.window?.close()
        }

        let surface = try #require(controller.surfaceTree.first)
        // Simulate a live Claude foreground process group detected on the pane alongside a
        // transient child PID hook that exits during `working`.
        let livePGID = Int(getpgrp())
        controller.applyDetectedAgent(.claude, processGroupID: livePGID, surfaceID: surface.id)
        surface.contextSignal = .init(
            action: .start,
            id: "omg-agent-claude-\(ephemeralPID)",
            metadata: "type=app;omg_agent=claude;omg_scope=local;omg_liveness=pid;omg_state=working;omg_conversation=conv-keep-1"
        )
        #expect(controller.agentResumeDescriptor(for: surface)?.agent == .claude)
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "conv-keep-1")

        ephemeral.terminate()
        ephemeral.waitUntilExit()
        for _ in 0..<50 where controller.agentActivities[surface.id]?.state != .error {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(controller.agentActivities[surface.id]?.state == .error)
        // Resume descriptor MUST NOT be wiped on `.error` while the pane remains open!
        #expect(controller.agentResumeDescriptor(for: surface)?.agent == .claude)
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "conv-keep-1")

        // Acknowledging `.error` while Claude's process group is still alive transitions to `.idle`
        // instead of `.clear` so the live Claude session never vanishes.
        controller.acknowledgeTerminalAgentState(for: surface)
        #expect(controller.agentActivities[surface.id]?.source == "claude")
        #expect(controller.agentActivities[surface.id]?.state == .idle)
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "conv-keep-1")
    }

    @Test func antigravityHookScopesSubagentsAndSwarmWorkersToRootConversation() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        try AgentHookInstaller(homeURL: home).install(.antigravity)

        let agyDir = home.appendingPathComponent(".gemini/antigravity-cli")
        try FileManager.default.createDirectory(at: agyDir, withIntermediateDirectories: true)
        var summaryDB: OpaquePointer?
        #expect(sqlite3_open(agyDir.appendingPathComponent("conversation_summaries.db").path, &summaryDB) == SQLITE_OK)
        defer { sqlite3_close(summaryDB) }
        #expect(sqlite3_exec(summaryDB, """
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            parent_conversation_id TEXT,
            nesting_depth INTEGER
        );
        INSERT INTO conversation_summaries VALUES
            ('agy-root', '', 0),
            ('agy-swarm-worker', 'agy-root', 1),
            ('agy-sub-1', 'agy-root', 1),
            ('agy-sub-2', 'agy-sub-1', 2);
        """, nil, nil, nil) == SQLITE_OK)

        let root = try #require(
            JSONSerialization.jsonObject(
                with: Data(contentsOf: home.appendingPathComponent(".gemini/config/hooks.json"))
            ) as? [String: Any]
        )
        let hooks = try #require(root["omg-agent-status"] as? [String: Any])
        let preInvCmd = try #require((hooks["PreInvocation"] as? [[String: Any]])?.first?["command"] as? String)
        let postToolGroup = try #require((hooks["PostToolUse"] as? [[String: Any]])?.first)
        let postToolCmd = try #require((postToolGroup["hooks"] as? [[String: Any]])?.first?["command"] as? String)
        let stopCmd = try #require((hooks["Stop"] as? [[String: Any]])?.first?["command"] as? String)

        let helper = home.appendingPathComponent("mock-omgd")
        try "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$OMG_TEST_REPORT\"\n"
            .write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

        func runHook(_ command: String, conversationID: String) throws -> (stdout: String, args: [String]) {
            let capture = home.appendingPathComponent("args-\(UUID().uuidString)")
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/sh")
            proc.arguments = ["-c", command]
            proc.currentDirectoryURL = home
            proc.environment = [
                "HOME": home.path,
                "ANTIGRAVITY_APP_DATA_DIR": agyDir.path,
                "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
                "OMG_RUNTIME_BIN": helper.path,
                "OMG_TEST_REPORT": capture.path,
            ]
            let inPipe = Pipe()
            let outPipe = Pipe()
            proc.standardInput = inPipe
            proc.standardOutput = outPipe
            proc.standardError = FileHandle.nullDevice
            try proc.run()
            let stdinJSON = "{\"conversationId\":\"\(conversationID)\",\"cwd\":\"/repo\",\"terminationReason\":\"NO_TOOL_CALL\"}"
            try inPipe.fileHandleForWriting.write(contentsOf: Data(stdinJSON.utf8))
            try inPipe.fileHandleForWriting.close()
            let stdoutData = try outPipe.fileHandleForReading.readToEnd() ?? Data()
            proc.waitUntilExit()
            let stdoutText = (String(data: stdoutData, encoding: .utf8) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let args = try String(contentsOf: capture, encoding: .utf8)
                .split(separator: "\n").map(String.init)
            return (stdoutText, args)
        }

        // Top-level session reports its own ID with `--event prompt` and no background sub-context.
        let rootStart = try runHook(preInvCmd, conversationID: "agy-root")
        #expect(rootStart.args.prefix(4) == ["report", "antigravity", "working", "agy-root"])
        #expect(rootStart.args.contains("--event") && rootStart.args.contains("prompt"))
        #expect(!rootStart.args.contains("--id"))

        // Depth-1 `/swarm` worker and depth-2 nested subagent report `agy-root` with `--id <worker> --phase background`.
        let swarmStart = try runHook(preInvCmd, conversationID: "agy-swarm-worker")
        #expect(swarmStart.args.prefix(4) == ["report", "antigravity", "working", "agy-root"])
        #expect(swarmStart.args.contains("--id") && swarmStart.args.contains("agy-swarm-worker"))
        #expect(swarmStart.args.contains("--phase") && swarmStart.args.contains("background"))
        #expect(!swarmStart.args.contains("prompt"))

        let nestedTool = try runHook(postToolCmd, conversationID: "agy-sub-2")
        #expect(nestedTool.args.prefix(4) == ["report", "antigravity", "working", "agy-root"])
        #expect(nestedTool.args.contains("--id") && nestedTool.args.contains("agy-sub-2"))
        #expect(nestedTool.args.contains("--phase") && nestedTool.args.contains("background"))

        // Worker Stop emits scoped `end --id agy-swarm-worker` (keeping `{"decision": "allow"}` stdout)
        // instead of clobbering root conversationID or flipping the coordinator pane to `done`.
        let swarmStop = try runHook(stopCmd, conversationID: "agy-swarm-worker")
        #expect(swarmStop.stdout == "{\"decision\": \"allow\"}" || swarmStop.stdout == "{\"decision\":\"allow\"}")
        #expect(swarmStop.args.prefix(4) == ["report", "antigravity", "end", "agy-root"])
        #expect(swarmStop.args.contains("--id") && swarmStop.args.contains("agy-swarm-worker"))
    }

    @Test @MainActor func antigravityResumeDescriptorPreservesRootAcrossSubagentsAndAllowsTopLevelSwitch() throws {
        let enabled = OhMyGhosttySettings.shared.agentStatusHooksEnabled
        OhMyGhosttySettings.shared.agentStatusHooksEnabled = true
        defer { OhMyGhosttySettings.shared.agentStatusHooksEnabled = enabled }

        let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: tempRoot) }
        let conversations = tempRoot.appendingPathComponent("conversations")
        try FileManager.default.createDirectory(at: conversations, withIntermediateDirectories: true)

        var summaryDB: OpaquePointer?
        #expect(sqlite3_open(tempRoot.appendingPathComponent("conversation_summaries.db").path, &summaryDB) == SQLITE_OK)
        defer { sqlite3_close(summaryDB) }
        #expect(sqlite3_exec(summaryDB, """
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            parent_conversation_id TEXT,
            nesting_depth INTEGER
        );
        INSERT INTO conversation_summaries VALUES
            ('agy-root', '', 0),
            ('agy-swarm-worker', 'agy-root', 1),
            ('agy-new-top', '', 0);
        """, nil, nil, nil) == SQLITE_OK)

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        let coordinator = TerminalWorkspaceCoordinator(store: TerminalWorkspaceStore(fileURL: nil))
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        let controller = TerminalController(app, withBaseConfig: config, workspaceCoordinator: coordinator)
        controller.antigravityRootURLForTesting = conversations
        _ = controller.window
        defer {
            controller.window?.delegate = nil
            controller.window?.close()
        }

        let surface = try #require(controller.surfaceTree.first)
        let pgid = Int(getpgrp())
        let contextID = "omg-agent-antigravity-\(pgid)"

        // 1. Even if an unscoped legacy worker signal arrives FIRST on a cold pane, it resolves to `agy-root`.
        surface.contextSignal = .init(
            action: .start,
            id: contextID,
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_conversation=agy-swarm-worker"
        )
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "agy-root")

        // 2. A scoped background sub-context signal never overwrites the bound root conversation ID.
        surface.contextSignal = .init(
            action: .start,
            id: contextID,
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_context=sub-99;omg_phase=background;omg_conversation=agy-other"
        )
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "agy-root")

        // 3. An unindexed brand-new worker ID on the SAME live `agy` PGID never clobbers `agy-root`.
        surface.contextSignal = .init(
            action: .start,
            id: contextID,
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_conversation=agy-unflushed-worker"
        )
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "agy-root")

        // 4. Switching to a genuine `nesting_depth = 0` top-level conversation (`/new` or `/resume`) updates cleanly.
        surface.contextSignal = .init(
            action: .start,
            id: contextID,
            metadata: "type=app;omg_agent=antigravity;omg_scope=local;omg_liveness=pgid;omg_state=working;omg_conversation=agy-new-top"
        )
        #expect(controller.agentResumeDescriptor(for: surface)?.conversationID?.rawValue == "agy-new-top")
    }

    private func assertUnrelatedHooksPreserved(at url: URL) throws {
        let root = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        )
        let hooks = try #require(root["hooks"] as? [String: Any])
        for (event, matcher, command) in [
            ("Stop", "other-stop", "preserve stop command verbatim"),
            (
                "Notification",
                "other-notification",
                "preserve notification command verbatim"
            ),
        ] {
            let entries = try #require(hooks[event] as? [[String: Any]])
            let entry = try #require(entries.first {
                $0["matcher"] as? String == matcher
            })
            let commands = try #require(entry["hooks"] as? [[String: Any]])
            #expect(commands.count == 1)
            #expect(commands[0]["command"] as? String == command)
        }
    }

    private func signal(
        agent: SupportedAgent,
        state: String,
        instance: Int? = nil,
        scope: String? = nil,
        liveness: String? = nil,
        attention: TabAttentionKind? = nil
    ) -> Ghostty.ContextSignal {
        let id = "omg-agent-\(agent.rawValue)" + (instance.map { "-\($0)" } ?? "")
        var metadata = "type=app;omg_agent=\(agent.rawValue);omg_state=\(state)"
        if let scope = scope ?? (instance == nil ? nil : "local") {
            metadata += ";omg_scope=\(scope)"
        }
        if let liveness { metadata += ";omg_liveness=\(liveness)" }
        if let attention { metadata += ";omg_attention=\(attention.rawValue)" }
        return .init(action: .start, id: id, metadata: metadata)
    }
}
