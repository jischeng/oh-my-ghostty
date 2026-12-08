import XCTest
@testable import OMGMobileCore

final class RuntimeFrameTests: XCTestCase {
    func testFragmentedAndCoalescedFramesRetainBinaryAndSequence() throws {
        let frames = [RuntimeFrame(83, 0x1122334455667788, Data([0, 255, 27])),
                      RuntimeFrame(79, 100, Data("中文".utf8))]
        let wire = frames.reduce(into: Data()) { $0.append($1.encoded()) }
        for width in [1, 2, 7, 13, wire.count] {
            var decoder = RuntimeFrame.Decoder()
            var decoded: [RuntimeFrame] = []
            for offset in stride(from: 0, to: wire.count, by: width) {
                decoded += try decoder.append(wire.subdata(in: offset..<min(wire.count, offset + width)))
            }
            XCTAssertEqual(decoded, frames)
        }
    }
    func testOversizedHeaderIsRejectedBeforeAllocatingBody() {
        var decoder = RuntimeFrame.Decoder()
        XCTAssertThrowsError(try decoder.append(Data([79] + Array(repeating: 0, count: 8) + [255, 255, 255, 255])))
    }
    func testGapAndMissingSnapshotAreRejected() throws {
        var watermark = RuntimeWatermark()
        XCTAssertThrowsError(try watermark.output(RuntimeFrame(79, 1, Data([1]))))
        watermark.snapshot(12)
        try watermark.output(RuntimeFrame(79, 15, Data([1, 2, 3])))
        XCTAssertThrowsError(try watermark.output(RuntimeFrame(79, 17, Data([4]))))
        XCTAssertEqual(watermark.position, 15)
    }

    func testSwitchingSessionsRejectsInFlightOldSnapshotGrantAndExit() {
        var attachment = RuntimeAttachment()
        let previous = attachment.open()
        XCTAssertEqual(attachment.detach(), previous)
        let current = attachment.open()
        let stale = [83, 87, 88].map { kind in
            RuntimeFrame(68, previous, RuntimeFrame(UInt8(kind), 0, Data("old session".utf8)).encoded())
        }
        let live = RuntimeFrame(68, current, RuntimeFrame(83, 100, Data("new session".utf8)).encoded())
        XCTAssertEqual((stale + [live]).filter(attachment.accepts), [live])
        _ = attachment.detach()
        XCTAssertFalse(attachment.accepts(live))
    }

    func testAcknowledgeActivityEncodesOptionalMaxRevisionBigEndian() {
        let untagged = RuntimeFrame.acknowledgeActivity()
        XCTAssertEqual(untagged, RuntimeFrame(67, 0, Data()))
        XCTAssertEqual(RuntimeFrame.acknowledgeActivity(maxRevision: 0), RuntimeFrame(67, 0, Data()))

        let watermarked = RuntimeFrame.acknowledgeActivity(maxRevision: 0x0102030405060708)
        XCTAssertEqual(watermarked.kind, 67)
        XCTAssertEqual(watermarked.sequence, 0)
        XCTAssertEqual(watermarked.data, Data([1, 2, 3, 4, 5, 6, 7, 8]))
    }

    func testRuntimeActivitySnapshotDecodesErrorInheritsAppAndHonorsTierPriority() throws {
        let errorJSON = #"""
        {
          "version": 1,
          "revision": 9,
          "records": [
            { "id": "omg-agent-claude-77", "metadata": "type=app;omg_agent=claude;omg_state=error" }
          ],
          "sync_restore": false
        }
        """#
        let errorSnap = try RuntimeActivitySnapshot(data: Data(errorJSON.utf8))
        XCTAssertEqual(errorSnap.revision, 9)
        XCTAssertEqual(errorSnap.agent, "claude")
        XCTAssertEqual(errorSnap.state, "error")
        XCTAssertEqual(errorSnap.message, "Error")
        XCTAssertTrue(errorSnap.isTerminal)
        XCTAssertFalse(errorSnap.isSyncRestore)

        let subRecordJSON = #"""
        {
          "version": 1,
          "revision": 12,
          "records": [
            { "id": "omg-program-status", "metadata": "state=working:app=codex:id=main" },
            { "id": "omg-program-status", "metadata": "state=blocked:kind=permission:id=main/sub" }
          ],
          "sync_restore": true
        }
        """#
        let subSnap = try RuntimeActivitySnapshot(data: Data(subRecordJSON.utf8))
        XCTAssertEqual(subSnap.agent, "codex")
        XCTAssertEqual(subSnap.state, "needsAttention")
        XCTAssertEqual(subSnap.attention, "permission")
        XCTAssertEqual(subSnap.message, "Waiting for permission")
        XCTAssertTrue(subSnap.isSyncRestore)

        let hookOverGenericWorkingJSON = #"""
        {
          "version": 1,
          "revision": 15,
          "records": [
            { "id": "omg-program-status", "metadata": "state=working:app=claude" },
            { "id": "omg-agent-claude-88", "metadata": "type=app;omg_agent=claude;omg_state=needsAttention;omg_attention=question;omg_tier=hook" },
            { "id": "omg-agent-claude-88", "metadata": "type=app;omg_agent=claude;omg_state=idle;omg_tier=fallback" }
          ]
        }
        """#
        let hookSnap = try RuntimeActivitySnapshot(data: Data(hookOverGenericWorkingJSON.utf8))
        XCTAssertEqual(hookSnap.agent, "claude")
        XCTAssertEqual(hookSnap.state, "needsAttention")
        XCTAssertEqual(hookSnap.attention, "question")
        XCTAssertEqual(hookSnap.message, "Waiting for you")

        // Antigravity natively emits OSC 7501 `blocked`, so stale Tier 2 `needsAttention`
        // must not override Tier 1 `working`.
        let nativeBlockedJSON = #"""
        {
          "version": 1,
          "revision": 16,
          "records": [
            { "id": "omg-program-status", "metadata": "state=working:app=agy" },
            { "id": "omg-agent-antigravity-88", "metadata": "type=app;omg_agent=antigravity;omg_state=needsAttention;omg_attention=question;omg_tier=hook" }
          ]
        }
        """#
        let nativeBlockedSnap = try RuntimeActivitySnapshot(data: Data(nativeBlockedJSON.utf8))
        XCTAssertEqual(nativeBlockedSnap.agent, "antigravity")
        XCTAssertEqual(nativeBlockedSnap.state, "working")
        XCTAssertNil(nativeBlockedSnap.attention)

        // Agents without native OSC 7501 `blocked` still surface Tier 2 `error` over Tier 1 `idle`.
        let claudeErrorOverIdleJSON = #"""
        {
          "version": 1,
          "revision": 17,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=claude" },
            { "id": "omg-agent-claude-91", "metadata": "type=app;omg_agent=claude;omg_state=error;omg_tier=hook" }
          ]
        }
        """#
        let claudeErrorSnap = try RuntimeActivitySnapshot(data: Data(claudeErrorOverIdleJSON.utf8))
        XCTAssertEqual(claudeErrorSnap.agent, "claude")
        XCTAssertEqual(claudeErrorSnap.state, "error")
    }

    func testTier1IdleAndDoneAuthorityOverStaleAndBackgroundTier2Records() throws {
        // Antigravity Tier 1 `idle` supersedes stale `_bg`, orphaned named worker UUID, and stale `done`.
        let agyIdleWithStaleBgJSON = #"""
        {
          "version": 1,
          "revision": 101,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=antigravity" },
            { "id": "omg-agent-antigravity-1", "metadata": "type=app;omg_agent=antigravity;omg_state=working;omg_context=_bg;omg_phase=background;omg_tier=hook" }
          ]
        }
        """#
        let agyIdleBgSnap = try RuntimeActivitySnapshot(data: Data(agyIdleWithStaleBgJSON.utf8))
        XCTAssertEqual(agyIdleBgSnap.agent, "antigravity")
        XCTAssertEqual(agyIdleBgSnap.state, "idle")

        let agyIdleWithOrphanWorkerJSON = #"""
        {
          "version": 1,
          "revision": 102,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=agy" },
            { "id": "omg-agent-antigravity-2", "metadata": "type=app;omg_agent=antigravity;omg_state=working;omg_context=71b17619-dead-beef-cafe-1234567890ab;omg_phase=background;omg_tier=hook" },
            { "id": "omg-agent-antigravity-2", "metadata": "type=app;omg_agent=antigravity;omg_state=done;omg_tier=hook" }
          ]
        }
        """#
        let agyIdleWorkerSnap = try RuntimeActivitySnapshot(data: Data(agyIdleWithOrphanWorkerJSON.utf8))
        XCTAssertEqual(agyIdleWorkerSnap.agent, "antigravity")
        XCTAssertEqual(agyIdleWorkerSnap.state, "idle")

        // Antigravity Tier 1 `done` supersedes orphaned named worker UUID.
        let agyDoneWithOrphanWorkerJSON = #"""
        {
          "version": 1,
          "revision": 103,
          "records": [
            { "id": "omg-program-status", "metadata": "state=done:app=antigravity" },
            { "id": "omg-agent-antigravity-3", "metadata": "type=app;omg_agent=antigravity;omg_state=working;omg_context=worker-uuid-99;omg_phase=background;omg_tier=hook" }
          ]
        }
        """#
        let agyDoneWorkerSnap = try RuntimeActivitySnapshot(data: Data(agyDoneWithOrphanWorkerJSON.utf8))
        XCTAssertEqual(agyDoneWorkerSnap.agent, "antigravity")
        XCTAssertEqual(agyDoneWorkerSnap.state, "done")

        // Claude Tier 1 `done` and `idle` still surface real named background subagent contexts,
        // while rejecting synthetic `_bg`.
        let claudeDoneWithSubagentJSON = #"""
        {
          "version": 1,
          "revision": 104,
          "records": [
            { "id": "omg-program-status", "metadata": "state=done:app=claude" },
            { "id": "omg-agent-claude-4", "metadata": "type=app;omg_agent=claude;omg_state=working;omg_context=subagent-1;omg_tier=hook;message=Subagent%20running" }
          ]
        }
        """#
        let claudeDoneSubagentSnap = try RuntimeActivitySnapshot(data: Data(claudeDoneWithSubagentJSON.utf8))
        XCTAssertEqual(claudeDoneSubagentSnap.agent, "claude")
        XCTAssertEqual(claudeDoneSubagentSnap.state, "working")
        XCTAssertEqual(claudeDoneSubagentSnap.message, "Subagent running")

        let claudeIdleWithSubagentJSON = #"""
        {
          "version": 1,
          "revision": 105,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=claude" },
            { "id": "omg-agent-claude-5", "metadata": "type=app;omg_agent=claude;omg_state=working;omg_context=subagent-2;omg_phase=background;omg_tier=hook" }
          ]
        }
        """#
        let claudeIdleSubagentSnap = try RuntimeActivitySnapshot(data: Data(claudeIdleWithSubagentJSON.utf8))
        XCTAssertEqual(claudeIdleSubagentSnap.agent, "claude")
        XCTAssertEqual(claudeIdleSubagentSnap.state, "working")

        let claudeDoneWithSyntheticBgJSON = #"""
        {
          "version": 1,
          "revision": 106,
          "records": [
            { "id": "omg-program-status", "metadata": "state=done:app=claude" },
            { "id": "omg-agent-claude-6", "metadata": "type=app;omg_agent=claude;omg_state=working;omg_context=_bg;omg_phase=background;omg_tier=hook" }
          ]
        }
        """#
        let claudeSyntheticSnap = try RuntimeActivitySnapshot(data: Data(claudeDoneWithSyntheticBgJSON.utf8))
        XCTAssertEqual(claudeSyntheticSnap.agent, "claude")
        XCTAssertEqual(claudeSyntheticSnap.state, "done")

        // Cross-agent Tier 2 `working` still surfaces over Tier 1 `idle`.
        let crossAgentOverIdleJSON = #"""
        {
          "version": 1,
          "revision": 107,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=antigravity" },
            { "id": "omg-agent-codex-7", "metadata": "type=app;omg_agent=codex;omg_state=working;omg_tier=hook" }
          ]
        }
        """#
        let crossAgentSnap = try RuntimeActivitySnapshot(data: Data(crossAgentOverIdleJSON.utf8))
        XCTAssertEqual(crossAgentSnap.agent, "codex")
        XCTAssertEqual(crossAgentSnap.state, "working")
    }

    func testAttachVisibilityAndRawInputAcknowledgmentPolicy() throws {
        let idleRestore = try RuntimeActivitySnapshot(data: Data(#"""
        {"version":1,"revision":21,"records":[{"id":"omg-agent-codex-1","metadata":"type=app;omg_agent=codex;omg_state=idle"}],"sync_restore":true}
        """#.utf8))
        let workingRestore = try RuntimeActivitySnapshot(data: Data(#"""
        {"version":1,"revision":22,"records":[{"id":"omg-agent-codex-1","metadata":"type=app;omg_agent=codex;omg_state=working"}],"sync_restore":true}
        """#.utf8))
        let doneRestore = try RuntimeActivitySnapshot(data: Data(#"""
        {"version":1,"revision":42,"records":[{"id":"omg-agent-codex-1","metadata":"type=app;omg_agent=codex;omg_state=done"}],"sync_restore":true}
        """#.utf8))
        let doneLive = try RuntimeActivitySnapshot(data: Data(#"""
        {"version":1,"revision":43,"records":[{"id":"omg-agent-codex-1","metadata":"type=app;omg_agent=codex;omg_state=done"}],"sync_restore":false}
        """#.utf8))

        // Attach on idle/working emits zero 'C' frames; foreground attach on done emits watermarked 'C' after 'G'.
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnActivity(rendering: true, snapshot: idleRestore))
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnActivity(rendering: true, snapshot: workingRestore))
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnActivity(rendering: false, snapshot: doneRestore))
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnActivity(rendering: true, snapshot: doneLive))
        XCTAssertTrue(RuntimeActivityAckPolicy.shouldAcknowledgeOnActivity(rendering: true, snapshot: doneRestore))
        let ackFrame = RuntimeFrame.acknowledgeActivity(maxRevision: doneRestore.revision)
        XCTAssertEqual(ackFrame, RuntimeFrame(67, 0, Data([0, 0, 0, 0, 0, 0, 0, 42])))

        // Visibility transition only acknowledges terminal done/error states when attached.
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnBecomeVisible(isAttached: true, liveActivity: nil))
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnBecomeVisible(isAttached: true, liveActivity: workingRestore))
        XCTAssertFalse(RuntimeActivityAckPolicy.shouldAcknowledgeOnBecomeVisible(isAttached: false, liveActivity: doneLive))
        XCTAssertTrue(RuntimeActivityAckPolicy.shouldAcknowledgeOnBecomeVisible(isAttached: true, liveActivity: doneLive))

        // Passive focus and SGR/X10 mouse motion, release, and wheel never acknowledge done.
        for passive in [
            Data(),
            Data("\u{1B}[I".utf8),
            Data("\u{1B}[O".utf8),
            Data("\u{1B}[<35;10;10M".utf8),
            Data("\u{1B}[<64;10;10M".utf8),
            Data("\u{1B}[<0;10;10m".utf8),
            Data([0x1B, 0x5B, 0x4D, 32 + 35, 42, 42]),
            Data([0x1B, 0x5B, 0x4D, 32 + 64, 42, 42]),
            Data([0x1B, 0x5B, 0x4D, 32 + 3, 42, 42]),
        ] {
            XCTAssertFalse(
                RuntimeActivityAckPolicy.shouldAcknowledgeOnInput(passive, liveActivity: doneLive),
                "Expected passive sequence \(Array(passive)) not to acknowledge done"
            )
        }
        XCTAssertFalse(
            RuntimeActivityAckPolicy.shouldAcknowledgeOnInput(
                Data("a".utf8),
                acknowledgesActivity: false,
                liveActivity: doneLive
            )
        )

        // Intentional typing, paste, and mouse button presses DO acknowledge done.
        for intentional in [
            Data("a".utf8),
            Data("\u{1B}[200~ls\u{1B}[201~".utf8),
            Data("\u{1B}[<0;10;10M".utf8),
            Data([0x1B, 0x5B, 0x4D, 32 + 0, 42, 42]),
        ] {
            XCTAssertTrue(
                RuntimeActivityAckPolicy.shouldAcknowledgeOnInput(intentional, liveActivity: doneLive),
                "Expected intentional sequence \(Array(intentional)) to acknowledge done"
            )
        }
    }

    func testDuplicateFieldKeysUseLastMatchAndMultiAppProgramStatusDoesNotGuessGlobalFallback() throws {
        let duplicateKeysJSON = #"""
        {
          "version": 1,
          "revision": 30,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=codex:state=done" }
          ]
        }
        """#
        let duplicateSnap = try RuntimeActivitySnapshot(data: Data(duplicateKeysJSON.utf8))
        XCTAssertEqual(duplicateSnap.agent, "codex")
        XCTAssertEqual(duplicateSnap.state, "done")

        let multiAppJSON = #"""
        {
          "version": 1,
          "revision": 31,
          "records": [
            { "id": "omg-program-status", "metadata": "state=idle:app=codex:id=pane-a" },
            { "id": "omg-program-status", "metadata": "state=idle:app=claude:id=pane-b" },
            { "id": "omg-program-status", "metadata": "state=blocked:kind=question:id=orphan" },
            { "id": "omg-agent-opencode-9", "metadata": "type=app;omg_agent=opencode;omg_state=idle" }
          ]
        }
        """#
        let multiAppSnap = try RuntimeActivitySnapshot(data: Data(multiAppJSON.utf8))
        // `orphan` must not pick an arbitrary entry from `{codex, claude}`; it inherits the unambiguous hook fallback `opencode`.
        XCTAssertEqual(multiAppSnap.agent, "opencode")
        XCTAssertEqual(multiAppSnap.state, "needsAttention")
    }

    func testResizeFrameEncodes8BytePixelPayloadAndClampsServerBounds() {
        let viewport = RuntimeViewport(columns: 48, rows: 24, pixelWidth: 1392, pixelHeight: 1440)
        let frame = RuntimeFrame.resize(viewport)
        XCTAssertEqual(frame.kind, 82)
        XCTAssertEqual(frame.sequence, 0)
        XCTAssertEqual(frame.data.count, 8)
        XCTAssertEqual(
            frame.data,
            Data([0x00, 48, 0x00, 24, 0x05, 0x70, 0x05, 0xA0])
        )
        XCTAssertEqual(RuntimeFrame.decodeResizePayload(frame.data), viewport)

        // Legacy 4-byte incoming server echo still decodes cleanly with non-zero fallback pixels.
        let legacy = RuntimeFrame.decodeResizePayload(Data([0x00, 80, 0x00, 25]))
        XCTAssertEqual(legacy, RuntimeViewport(columns: 80, rows: 25, pixelWidth: 640, pixelHeight: 400))

        // Oversized values clamp to omgd's server limits (500x300 cells, 16000x16000 pixels); 0 cells rejected.
        XCTAssertNil(RuntimeViewport.clamped(columns: 0, rows: 24, pixelWidth: 800, pixelHeight: 600))
        XCTAssertNil(RuntimeFrame.decodeResizePayload(Data([0, 0, 0, 24, 0, 100, 0, 100])))
        let clamped = RuntimeViewport.clamped(columns: 999, rows: 999, pixelWidth: 50_000, pixelHeight: 40_000)
        XCTAssertEqual(
            clamped,
            RuntimeViewport(columns: 500, rows: 300, pixelWidth: 16_000, pixelHeight: 16_000)
        )
    }

    func testPassiveViewerNeverAutoClaimsOrResizesUntilInputOrExplicitTakeover() throws {
        var gate = RuntimeWriterGate()
        let portrait = RuntimeViewport(columns: 39, rows: 44, pixelWidth: 1131, pixelHeight: 2640)
        let landscape = RuntimeViewport(columns: 84, rows: 19, pixelWidth: 2436, pixelHeight: 1140)
        let keyboard = RuntimeViewport(columns: 39, rows: 21, pixelWidth: 1131, pixelHeight: 1260)

        // Attach, viewport declaration, rotation, keyboard toggle, background/foreground, and reassertGrid
        // MUST emit zero claimWriter and zero sendResize effects while passively observing.
        XCTAssertEqual(gate.didAttach(), [])
        XCTAssertFalse(gate.isWriter)
        XCTAssertEqual(gate.setViewport(portrait), [])
        XCTAssertEqual(gate.setViewport(landscape), [])
        XCTAssertEqual(gate.setViewport(keyboard), [])
        XCTAssertEqual(gate.setRendering(false), [])
        XCTAssertEqual(gate.setRendering(true), [])
        XCTAssertEqual(gate.reassertGrid(), [])

        // Intentional typing claims writer once and coalesces subsequent keystrokes until 'W' arrives.
        XCTAssertEqual(
            try gate.enqueueInput(Data("l".utf8), maximumBytes: 1024).get(),
            [.claimWriter]
        )
        XCTAssertEqual(
            try gate.enqueueInput(Data("s\n".utf8), maximumBytes: 1024).get(),
            []
        )
        XCTAssertTrue(gate.isClaiming)

        // Server grants 'W': flushes pending input and emits the cached 8-byte pixel viewport resize.
        XCTAssertEqual(
            gate.writerChanged(true),
            [.sendInput(Data("ls\n".utf8)), .sendResize(keyboard)]
        )
        XCTAssertTrue(gate.isWriter)

        // Desktop reclaims writer ('B'): iPhone returns to passive observer; viewport changes stop resizing again.
        XCTAssertEqual(gate.writerChanged(false), [])
        XCTAssertFalse(gate.isWriter)
        XCTAssertEqual(gate.setViewport(portrait), [])

        // Explicit Take Over Size claims writer without sending stray input bytes.
        XCTAssertEqual(gate.requestTakeover(), [.claimWriter])
        XCTAssertEqual(gate.writerChanged(true), [.sendResize(portrait)])
    }

    func testPrimaryScreenPanDontResizeEmitsZeroResizesAcrossKeyboardAndIME() throws {
        var policy = MobileTerminalViewportPolicy()
        let cell = CGSize(width: 9.5, height: 19.0)
        let padding = CGSize(width: 8, height: 2)
        // Unoccluded phone terminal area: 390 x 750pt.
        let hidden = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 750),
            containerWidth: 390,
            keyboardOverlap: 0,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 720,
            isAlternateScreen: false,
            isWriter: true
        ))
        let baseViewport = try XCTUnwrap(hidden.declaredViewport)
        XCTAssertEqual(hidden.verticalPan, 0)
        XCTAssertEqual(hidden.surfaceScale, 1.0)
        XCTAssertFalse(hidden.shouldDebounceDeclaration)

        // Software keyboard + accessory bar appears (overlap = 380, visible host = 370):
        // fullHeight remains 370 + 380 = 750 -> declaredViewport MUST NOT CHANGE!
        let englishKeyboard = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 370),
            containerWidth: 390,
            keyboardOverlap: 380,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 720,
            isAlternateScreen: false,
            isWriter: true
        ))
        XCTAssertEqual(englishKeyboard.declaredViewport, baseViewport)
        XCTAssertFalse(englishKeyboard.shouldDebounceDeclaration)
        XCTAssertGreaterThan(englishKeyboard.verticalPan, 350, "Bottom prompt must pan above keyboard")
        XCTAssertEqual(englishKeyboard.surfaceScale, 1.0)

        // Chinese Pinyin +44pt candidate bar appears (overlap = 424, visible host = 326):
        // fullHeight remains 326 + 424 = 750 -> still ZERO PTY resize, local pan absorbs +44pt!
        let pinyinCandidateBar = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 326),
            containerWidth: 390,
            keyboardOverlap: 424,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 720,
            isAlternateScreen: false,
            isWriter: true
        ))
        XCTAssertEqual(pinyinCandidateBar.declaredViewport, baseViewport)
        XCTAssertFalse(pinyinCandidateBar.shouldDebounceDeclaration)
        XCTAssertGreaterThan(pinyinCandidateBar.verticalPan, englishKeyboard.verticalPan)

        // Cursor near top of screen (row 1, caretMaxY = 30) stays unpanned even with keyboard up.
        let topPrompt = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 326),
            containerWidth: 390,
            keyboardOverlap: 424,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 30,
            isAlternateScreen: false,
            isWriter: true
        ))
        XCTAssertEqual(topPrompt.declaredViewport, baseViewport)
        XCTAssertEqual(topPrompt.verticalPan, 0)
    }

    func testAlternateScreenCandidateBarSizeLockNoPostageStampBounceAndNoDisappearResize() throws {
        var policy = MobileTerminalViewportPolicy()
        let cell = CGSize(width: 9.5, height: 19.0)
        let padding = CGSize(width: 8, height: 2)

        // 1. Alt-Screen open without keyboard (390 x 750 -> 39 rows).
        let fullAlt = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 750),
            containerWidth: 390,
            keyboardOverlap: 0,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 700,
            isAlternateScreen: true,
            isWriter: true
        ))
        XCTAssertEqual(fullAlt.declaredViewport?.rows, 39)
        XCTAssertEqual(fullAlt.surfaceScale, 1.0)

        // 2. Software keyboard rises (overlap = 356, visible host = 394) BEFORE server echoes new 'R'
        // (sharedGrid is still 39x39 ~ 750pt tall):
        // MUST debounce (>= 180ms) AND keep surfaceScale == 1.0 (NO 0.46x postage-stamp bounce!).
        let preEcho = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 394),
            containerWidth: 390,
            keyboardOverlap: 356,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 39, cols: 39),
            caretMaxY: 700,
            isAlternateScreen: true,
            isWriter: true
        ))
        let lockedRows = try XCTUnwrap(preEcho.declaredViewport?.rows)
        XCTAssertEqual(lockedRows, 20)
        XCTAssertTrue(preEcho.shouldDebounceDeclaration)
        XCTAssertGreaterThanOrEqual(MobileTerminalViewportPolicy.keyboardSettleInterval, 0.18)
        XCTAssertEqual(preEcho.surfaceScale, 1.0, "Active writer must never downscale to 0.46x postage stamp")

        // 3. Server echoes 20-row Alt-Screen grid; user switches ABC -> 简体拼音 and types Chinese:
        // +44pt Pinyin candidate bar (overlap 356 -> 400, host 394 -> 350, delta = 44pt <= 60pt):
        // Declared rows MUST remain locked at 20 (ZERO SIGWINCH!), absorbed by local verticalPan!
        let pinyinShow = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 350),
            containerWidth: 390,
            keyboardOverlap: 400,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 20, cols: 39),
            caretMaxY: 375,
            isAlternateScreen: true,
            isWriter: true
        ))
        XCTAssertEqual(pinyinShow.declaredViewport?.rows, lockedRows)
        XCTAssertFalse(pinyinShow.shouldDebounceDeclaration)
        XCTAssertEqual(pinyinShow.surfaceScale, 1.0)
        XCTAssertGreaterThan(pinyinShow.verticalPan, 0)

        // Candidate committed -> candidate bar hides (overlap 400 -> 356): still locked at 20 rows!
        let pinyinCommit = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 394),
            containerWidth: 390,
            keyboardOverlap: 356,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 20, cols: 39),
            caretMaxY: 375,
            isAlternateScreen: true,
            isWriter: true
        ))
        XCTAssertEqual(pinyinCommit.declaredViewport?.rows, lockedRows)
        XCTAssertFalse(pinyinCommit.shouldDebounceDeclaration)

        // 4. Passive observer (`isWriter == false`) viewing a wide 120x40 Desktop TUI letterboxes cleanly (< 1.0)
        // against full unoccluded height, with zero scale bounce when keyboard toggles.
        let passiveKeyboardDown = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 750),
            containerWidth: 390,
            keyboardOverlap: 0,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 40, cols: 120),
            caretMaxY: 400,
            isAlternateScreen: true,
            isWriter: false
        ))
        let passiveKeyboardUp = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 394),
            containerWidth: 390,
            keyboardOverlap: 356,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 40, cols: 120),
            caretMaxY: 400,
            isAlternateScreen: true,
            isWriter: false
        ))
        XCTAssertLessThan(passiveKeyboardDown.surfaceScale, 1.0)
        XCTAssertEqual(passiveKeyboardDown.surfaceScale, passiveKeyboardUp.surfaceScale, accuracy: 0.0001)

        // 5. Navigating back (`viewWillDisappear` / `goBack` -> `canDeclareViewport == false`):
        // Keyboard dismissal MUST emit nil declaredViewport (zero parting Resize!).
        let disappearing = policy.evaluate(.init(
            hostSize: CGSize(width: 390, height: 750),
            containerWidth: 390,
            keyboardOverlap: 0,
            cellSize: cell,
            cellPixelWidth: 29,
            cellPixelHeight: 57,
            padding: padding,
            sharedGrid: (rows: 20, cols: 39),
            caretMaxY: 300,
            isAlternateScreen: true,
            isWriter: true,
            canDeclareViewport: false
        ))
        XCTAssertNil(disappearing.declaredViewport)
    }

    func testStreamDisplayLinkPausePolicyCoversWindowVisibilityHostParkingAndAppBackground() {
        // Active foreground visible terminal: displayLink runs unpaused.
        XCTAssertFalse(
            MobileStreamDisplayLinkPolicy.shouldPause(
                hasWindow: true,
                isHidden: false,
                hostAllowsRendering: true,
                isAppInBackground: false
            )
        )

        // Off-window view: paused.
        XCTAssertTrue(
            MobileStreamDisplayLinkPolicy.shouldPause(
                hasWindow: false,
                isHidden: false,
                hostAllowsRendering: true,
                isAppInBackground: false
            )
        )

        // Parked terminal kept in window with `view.isHidden = true`: paused (no 60-120 Hz spin).
        XCTAssertTrue(
            MobileStreamDisplayLinkPolicy.shouldPause(
                hasWindow: true,
                isHidden: true,
                hostAllowsRendering: true,
                isAppInBackground: false
            )
        )

        // Parked via `RootContainerViewController.open(_:)` / `goHome()` (`hostAllowsRendering == false`): paused immediately.
        XCTAssertTrue(
            MobileStreamDisplayLinkPolicy.shouldPause(
                hasWindow: true,
                isHidden: false,
                hostAllowsRendering: false,
                isAppInBackground: false
            )
        )

        // App entered background while terminal is visible on screen: paused.
        XCTAssertTrue(
            MobileStreamDisplayLinkPolicy.shouldPause(
                hasWindow: true,
                isHidden: false,
                hostAllowsRendering: true,
                isAppInBackground: true
            )
        )
    }

    func testSwipeReloadGateDefersBackgroundReloadsWhileSwipeEditingAndAllowsExplicitSwipeClose() {
        var gate = MobileSwipeReloadGate()

        // Normal non-editing updates reload immediately.
        XCTAssertTrue(gate.shouldReloadNow(isTableEditing: false))
        XCTAssertFalse(gate.hasDeferredReload)

        // While user has swiped a row open (`isTableEditing == true`), background roster pushes defer.
        XCTAssertFalse(gate.shouldReloadNow(isTableEditing: true))
        XCTAssertTrue(gate.hasDeferredReload)
        XCTAssertFalse(gate.consumeDeferredReloadIfReady(isTableEditing: true))

        // Dismissing swipe without closing flushes the deferred reload once editing ends.
        XCTAssertTrue(gate.consumeDeferredReloadIfReady(isTableEditing: false))
        XCTAssertFalse(gate.hasDeferredReload)
        XCTAssertFalse(gate.consumeDeferredReloadIfReady(isTableEditing: false))

        // Tapping "Close" between `beginSwipeAction()` and `endSwipeAction()` reloads immediately
        // even while `isTableEditing == true`, without overlapping struct mutation.
        XCTAssertFalse(gate.shouldReloadNow(isTableEditing: true))
        XCTAssertTrue(gate.hasDeferredReload)
        gate.beginSwipeAction()
        XCTAssertTrue(gate.shouldReloadNow(isTableEditing: true))
        gate.endSwipeAction()
        XCTAssertFalse(gate.isPerformingSwipeAction)
        XCTAssertFalse(gate.hasDeferredReload)
    }

    func testSwipeReloadGateSelectionRefreshPreservesDeferredFullSnapshotAndRecoversOnOverlayOpen() {
        var gate = MobileSwipeReloadGate()

        // Idle selection refresh updates only `renderedCurrentSessionKey`.
        XCTAssertEqual(gate.evaluateSelectionRefresh(isTableEditing: false), .reloadSelectionOnly)
        XCTAssertFalse(gate.hasDeferredReload)

        // Roster push arrives while a row is swiped open (`isTableEditing == true`): deferred.
        XCTAssertFalse(gate.shouldReloadNow(isTableEditing: true))
        XCTAssertTrue(gate.hasDeferredReload)

        // Selection change also arrives while still swipe-editing: stays `.deferred`.
        XCTAssertEqual(gate.evaluateSelectionRefresh(isTableEditing: true), .deferred)
        XCTAssertTrue(gate.hasDeferredReload)

        // If `refresh()` runs right after `setEditing(false, animated: false)` before
        // `flushDeferredReloadIfReady()`, `evaluateSelectionRefresh` MUST demand `.reloadFullSnapshot`
        // rather than `.reloadSelectionOnly` so deferred roster rows are never dropped!
        XCTAssertEqual(gate.evaluateSelectionRefresh(isTableEditing: false), .reloadFullSnapshot)
        XCTAssertTrue(gate.shouldReloadNow(isTableEditing: false))
        XCTAssertFalse(gate.hasDeferredReload)

        // Terminal overlay open (`RootContainerViewController.open(_:)`) ends swipe-editing
        // (`isTableEditing = false`) and flushes any deferred reload, so subsequent roster pushes
        // during the terminal session and after `goHome()` apply immediately.
        XCTAssertEqual(gate.evaluateSelectionRefresh(isTableEditing: true), .deferred)
        XCTAssertTrue(gate.consumeDeferredReloadIfReady(isTableEditing: false))
        XCTAssertTrue(gate.shouldReloadNow(isTableEditing: false))
        XCTAssertEqual(gate.evaluateSelectionRefresh(isTableEditing: false), .reloadSelectionOnly)
    }

    func testTerminalSectionLayoutSnapshotsCurrentSessionKeyAcrossDeferredSwipeReload() {
        struct StubSession: Equatable {
            let key: String
            let isBackground: Bool
            let isMobileCreated: Bool
        }

        // Scenario A: 1 detached background session with drawer expanded (`0 + 1 + 1 = 2` rows).
        // If `liveCurrentSessionKey` changes to `"bg-1"` while `tableView.isEditing == true`,
        // reading live `currentSessionKey` would flip row count from 2 -> 1 without `reloadData()`.
        let singleDetached = [StubSession(key: "bg-1", isBackground: true, isMobileCreated: false)]
        var gate = MobileSwipeReloadGate()
        var renderedSessions = singleDetached
        var renderedCurrentKey: String?
        var liveSessions = singleDetached
        var liveCurrentKey: String?

        func currentRowCount(expanded: Bool) -> Int {
            let (active, detached) = MobileTerminalSectionLayout.partition(
                renderedSessions,
                renderedCurrentSessionKey: renderedCurrentKey,
                isBackground: \.isBackground,
                isMobileCreated: \.isMobileCreated,
                key: \.key
            )
            return MobileTerminalSectionLayout.numberOfRows(
                activeCount: active.count,
                detachedCount: detached.count,
                isBackgroundExpanded: expanded
            )
        }

        func refilter(isTableEditing: Bool) {
            guard gate.shouldReloadNow(isTableEditing: isTableEditing) else { return }
            renderedSessions = liveSessions
            renderedCurrentKey = liveCurrentKey
        }

        func refresh(isTableEditing: Bool) {
            switch gate.evaluateSelectionRefresh(isTableEditing: isTableEditing) {
            case .deferred:
                return
            case .reloadFullSnapshot:
                refilter(isTableEditing: isTableEditing)
            case .reloadSelectionOnly:
                renderedCurrentKey = liveCurrentKey
            }
        }

        XCTAssertEqual(currentRowCount(expanded: true), 2)
        XCTAssertEqual(
            MobileTerminalSectionLayout.rowKind(at: 0, activeCount: 0, detachedCount: 1, isBackgroundExpanded: true),
            .backgroundHeader
        )
        XCTAssertEqual(
            MobileTerminalSectionLayout.rowKind(at: 1, activeCount: 0, detachedCount: 1, isBackgroundExpanded: true),
            .detached(0)
        )

        // Mutate live `currentSessionKey` while swipe-editing (`isTableEditing == true`):
        // row count MUST remain 2 until editing ends and flushes!
        liveCurrentKey = "bg-1"
        refresh(isTableEditing: true)
        XCTAssertTrue(gate.hasDeferredReload)
        XCTAssertNil(renderedCurrentKey)
        XCTAssertEqual(currentRowCount(expanded: true), 2)

        // Ending swipe-editing flushes `refilter()` and atomically updates row count to 1 (`active[0]`).
        XCTAssertTrue(gate.consumeDeferredReloadIfReady(isTableEditing: false))
        refilter(isTableEditing: false)
        XCTAssertEqual(renderedCurrentKey, "bg-1")
        XCTAssertEqual(currentRowCount(expanded: true), 1)
        XCTAssertEqual(
            MobileTerminalSectionLayout.rowKind(at: 0, activeCount: 1, detachedCount: 0, isBackgroundExpanded: true),
            .active(0)
        )

        // Scenario B: 2 detached background sessions with drawer collapsed (`0 + 1 + 0 = 1` row)
        // plus 1 mobile-created background session (`active`: `1 + 1 + 0 = 2` rows).
        liveSessions = [
            StubSession(key: "mobile-bg", isBackground: true, isMobileCreated: true),
            StubSession(key: "bg-1", isBackground: true, isMobileCreated: false),
            StubSession(key: "bg-2", isBackground: true, isMobileCreated: false),
        ]
        liveCurrentKey = nil
        refilter(isTableEditing: false)
        XCTAssertEqual(currentRowCount(expanded: false), 2)
        XCTAssertNil(
            MobileTerminalSectionLayout.rowKind(at: 2, activeCount: 1, detachedCount: 2, isBackgroundExpanded: false)
        )

        // Selecting `"bg-2"` while swipe-editing would change collapsed rows from 2 -> 3 if un-snapshotted;
        // gated snapshot keeps row count at 2 until swipe-editing ends.
        liveCurrentKey = "bg-2"
        refresh(isTableEditing: true)
        XCTAssertEqual(currentRowCount(expanded: false), 2)

        XCTAssertTrue(gate.consumeDeferredReloadIfReady(isTableEditing: false))
        refilter(isTableEditing: false)
        XCTAssertEqual(currentRowCount(expanded: false), 3)
    }
}
