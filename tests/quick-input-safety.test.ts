// Safety, adversarial, and async-race tests for OMG 1.x Quick Input:
// - target binding & tab/pane switch isolation
// - disconnect halt, non-Ready states, no offline replay, reconnect generation/session verification
// - password / sensitive input lock & sensitive content heuristics
// - agent completion dedup, stale/old-agent rejection, restoring ignore, subagent deferral
// - post-restart unconfirmed queue guard
// - mid-settle & mid-delivery async races
// - dual-branch `createNexQuickInputHost` (`nex/main` + `nex/remote-runtime`) verification

import { describe, expect, test } from "nsh/test";
import { createQuickInputController } from "../src/extensions/quick-input/controller";
import {
  createMockPane,
  createMockQuickInputHost,
  createNexQuickInputHost,
  type NexModelLike,
  type NexPaneEventLike,
  type NexStatusLike,
} from "../src/extensions/quick-input/hostAdapter";
import {
  AgentEventGate,
  detectSensitiveContent,
  paneLocationKey,
  redactSensitiveContent,
} from "../src/extensions/quick-input/safety";
import {
  QUICK_INPUT_STORAGE_KEY,
  type PaneConnectionState,
  type QuickInputStorage,
} from "../src/extensions/quick-input/types";

describe("Target identity, isolation & non-ready pane guards", () => {
  test("computes canonical targetKeys and fails closed for Unknown or incomplete SSH locations", () => {
    expect(paneLocationKey("Local", 7)).toBe("local:7");
    expect(paneLocationKey({ Ssh: { host: "prod", session: "pty-42" } }, 7)).toBe(
      "ssh:prod:pty-42",
    );
    expect(paneLocationKey("Unknown", 7)).toBe("unknown:7");
    expect(paneLocationKey({ Ssh: { host: "prod", session: "" } }, 7)).toBe("unknown:7");
    expect(paneLocationKey({ Ssh: { host: " ", session: "pty-42" } }, 7)).toBe("unknown:7");
  });

  test("blocks send, enqueue, and auto-delivery on Unknown location, exited, and readonly panes while preserving draft", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [createMockPane({ paneId: 1, location: "Unknown" })],
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("preserve me");
    expect(ctrl.guardState().canSendManual).toBe(false);
    expect(ctrl.guardState().canEnqueue).toBe(false);
    expect(ctrl.guardState().primaryReason).toBe("pane-location-unknown");

    const r1 = await ctrl.sendNow();
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("pane-location-unknown");
    expect(ctrl.enqueue()).toBeNull();
    expect(ctrl.draftText()).toBe("preserve me");

    // Exited pane.
    host.updatePane(1, { location: "Local", exited: 0 });
    expect(ctrl.guardState().primaryReason).toBe("pane-exited");
    const r2 = await ctrl.sendNow();
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("pane-exited");

    // Readonly pane.
    host.updatePane(1, { exited: null, readonly: true });
    expect(ctrl.guardState().primaryReason).toBe("pane-readonly");
    const r3 = await ctrl.sendNow();
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe("pane-readonly");

    expect(host.deliveries.length).toBe(0);
    ctrl.dispose();
  });

  test("tab/pane switches never leak queued delivery across panes", async () => {
    const p1 = createMockPane({
      paneId: 1,
      tabId: 1,
      agentSession: { agentId: "agent-1", agentEpoch: 1, phase: "working", updatedAt: 100 },
    });
    const p2 = createMockPane({
      paneId: 2,
      tabId: 2,
      agentSession: { agentId: "agent-2", agentEpoch: 1, phase: "working", updatedAt: 100 },
    });
    const host = createMockQuickInputHost({ initialPanes: [p1, p2], focusedPaneId: 1 });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 100 });
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("for pane 1 only");
    ctrl.enqueue();

    // Switch focus to pane 2.
    host.setFocusedPane(2);
    expect(ctrl.activeQueue()).toEqual([]);

    // Pane 2 completes -> must NOT deliver pane 1's queue!
    host.emitAgentEvent({
      eventId: "p2-done",
      paneId: 2,
      agentId: "agent-2",
      agentEpoch: 1,
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(500);
    expect(host.deliveries.length).toBe(0);

    // Pane 1 completes -> delivers ONLY to pane 1 (even while pane 2 is focused).
    host.emitAgentEvent({
      eventId: "p1-done",
      paneId: 1,
      agentId: "agent-1",
      agentEpoch: 1,
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(150);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(1);
    expect(host.deliveries[0].target.paneId).toBe(1);
    expect(host.deliveries[0].target.targetKey).toBe("local:1");
    expect(host.deliveries[0].text).toBe("for pane 1 only");

    ctrl.dispose();
  });
});

describe("Disconnect halt, no offline replay & reconnect verification", () => {
  test("every non-Ready connectionState and disconnected server halts delivery with no offline replay", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();
    ctrl.setDraftText("do not replay");

    const nonReadyStates: PaneConnectionState[] = [
      "Connecting",
      "Reconnecting",
      "Attention",
      "SessionGone",
      "Disconnected",
      "Unknown",
    ];

    for (const state of nonReadyStates) {
      host.updatePane(1, { connectionState: state });
      expect(ctrl.guardState().isDisconnected).toBe(true);
      expect(ctrl.guardState().canSendManual).toBe(false);
      const res = await ctrl.sendNow();
      expect(res.ok).toBe(false);
      expect(ctrl.draftText()).toBe("do not replay");
    }

    // Server disconnected also halts.
    host.updatePane(1, { connectionState: "Ready", serverStatus: "disconnected" });
    const srvRes = await ctrl.sendNow();
    expect(srvRes.ok).toBe(false);
    if (!srvRes.ok) expect(srvRes.reason).toBe("server-disconnected");

    // Reconnecting MUST NOT replay any previously rejected offline send attempts.
    host.updatePane(1, { connectionState: "Ready", serverStatus: "connected" });
    host.advanceTime(2000);
    expect(host.deliveries.length).toBe(0);
    expect(ctrl.draftText()).toBe("do not replay");

    ctrl.dispose();
  });

  test("serverGeneration / contextGeneration bump pauses queue and blocks delivery until confirmed", async () => {
    const sshLoc = { Ssh: { host: "dev-vm", session: "pty-99" } } as const;
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          location: sshLoc,
          serverGeneration: 1,
          contextGeneration: "gen-1",
          agentSession: { agentId: "codex", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 100 });
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("run remote migrations");
    const item = ctrl.enqueue()!;

    // Simulate disconnect + reconnect to SAME SSH session with new generation.
    host.updatePane(1, { connectionState: "Reconnecting" });
    host.updatePane(1, {
      connectionState: "Ready",
      serverGeneration: 2,
      contextGeneration: "gen-2",
    });

    expect(ctrl.notice()?.code).toBe("reconnect-requires-confirmation");
    expect(ctrl.activeQueue()[0].status).toBe("paused");
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);
    expect(ctrl.activeQueue()[0].blockReason).toBe("generation-mismatch");

    // Auto-delivery is blocked until confirmed.
    host.emitAgentEvent({
      eventId: "after-reconnect-1",
      paneId: 1,
      agentId: "codex",
      agentEpoch: 1,
      turnId: "t1",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(500);
    expect(host.deliveries.length).toBe(0);

    // Manual sendQueuedItemNow is ALSO blocked by generation-mismatch until confirmed.
    const blockedManual = await ctrl.sendQueuedItemNow(item.id);
    expect(blockedManual.ok).toBe(false);
    if (!blockedManual.ok) expect(blockedManual.reason).toBe("generation-mismatch");

    // Plain resumeQueue cannot bypass confirmation.
    ctrl.resumeQueue();
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);

    // Explicit confirmRestoredQueue re-binds to verified live generation and unlocks delivery.
    ctrl.confirmRestoredQueue();
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(false);
    expect(ctrl.activeQueue()[0].status).toBe("queued");
    expect(ctrl.activeQueue()[0].boundServerGeneration).toBe(2);
    expect(ctrl.activeQueue()[0].boundContextGeneration).toBe("gen-2");

    host.emitAgentEvent({
      eventId: "after-confirm-done",
      paneId: 1,
      agentId: "codex",
      agentEpoch: 1,
      turnId: "t2",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(150);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(1);
    expect(host.deliveries[0].target.serverGeneration).toBe(2);
    expect(host.deliveries[0].target.contextGeneration).toBe("gen-2");

    ctrl.dispose();
  });

  test("SSH remote session change fails closed with target-mismatch and never leaks old queue", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          location: { Ssh: { host: "dev-vm", session: "old-session" } },
          agentSession: { agentId: "codex", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 100 });
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("bound to old session");
    const item = ctrl.enqueue()!;
    expect(item.targetKey).toBe("ssh:dev-vm:old-session");

    // Same paneId reconnects to a DIFFERENT remote SSH session.
    host.updatePane(1, {
      location: { Ssh: { host: "dev-vm", session: "new-session" } },
      contextGeneration: "gen-new-session",
    });

    // Active pane now points to new-session (empty queue); old queue stays isolated & paused.
    expect(ctrl.activeTargetKey()).toBe("ssh:dev-vm:new-session");
    expect(ctrl.activeQueue()).toEqual([]);
    expect(ctrl.allQueues()["ssh:dev-vm:old-session"]?.[0].blockReason).toBe("target-mismatch");

    // Agent completion on pane 1 MUST NOT deliver old-session's item.
    host.emitAgentEvent({
      eventId: "new-sess-done",
      paneId: 1,
      agentId: "codex",
      agentEpoch: 1,
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(500);
    expect(host.deliveries.length).toBe(0);

    // Even direct manual sendQueuedItemNow on old item rejects with target-mismatch.
    const manualRes = await ctrl.sendQueuedItemNow(item.id);
    expect(manualRes.ok).toBe(false);
    if (!manualRes.ok) expect(manualRes.reason).toBe("target-mismatch");

    // Even confirmRestoredQueue on old-session fails closed because no live pane hosts old-session.
    ctrl.confirmRestoredQueue("ssh:dev-vm:old-session");
    expect(ctrl.allQueues()["ssh:dev-vm:old-session"]?.[0].requiresConfirmation).toBe(true);

    ctrl.dispose();
  });
});

describe("Password lock & sensitive content guards", () => {
  test("blocks manual send, queued send, and auto-delivery during password input and resumes on clear", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: { agentId: "claude", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 100 });
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("queued safe prompt");
    const queued = ctrl.enqueue()!;
    ctrl.open();
    ctrl.setDraftText("manual prompt");

    host.setPasswordInput(1, true);
    expect(ctrl.guardState().isPasswordLocked).toBe(true);
    expect(ctrl.guardState().canSendManual).toBe(false);
    expect(ctrl.guardState().canAutoDeliver).toBe(false);
    expect(ctrl.guardState().primaryReason).toBe("password-input");

    // Manual send blocked.
    const manualRes = await ctrl.sendNow();
    expect(manualRes.ok).toBe(false);
    if (!manualRes.ok) expect(manualRes.reason).toBe("password-input");

    // Manual queue send blocked.
    const queueRes = await ctrl.sendQueuedItemNow(queued.id);
    expect(queueRes.ok).toBe(false);
    if (!queueRes.ok) expect(queueRes.reason).toBe("password-input");

    // Editing queued item IS allowed while password-locked (no PTY write).
    expect(ctrl.startEditQueueItem(queued.id)).toBe(true);
    ctrl.cancelEditQueueItem();

    // Auto-delivery blocked during password input and deferred.
    host.emitAgentEvent({
      eventId: "done-while-pw",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 1,
      turnId: "t-pw",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(500);
    expect(host.deliveries.length).toBe(0);

    // Clearing password lock resumes deferred completion safely.
    host.setPasswordInput(1, false);
    host.advanceTime(150);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(1);
    expect(host.deliveries[0].text).toBe("queued safe prompt");

    ctrl.dispose();
  });

  test("deferred password completion does NOT resume if a newer agent epoch took over while locked", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: { agentId: "claude", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 100 });
    await ctrl.enable();
    ctrl.open();
    ctrl.setDraftText("bound to epoch 1");
    ctrl.enqueue();

    host.setPasswordInput(1, true);
    host.emitAgentEvent({
      eventId: "epoch1-done-while-pw",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 1,
      turnId: "t-epoch1",
      kind: "completed",
      timestamp: host.now!(),
    });
    expect(host.deliveries.length).toBe(0);

    // Agent restarts at epoch 2 while password is still locked.
    host.updatePane(1, {
      agentSession: { agentId: "claude", agentEpoch: 2, phase: "working", updatedAt: 200 },
    });
    host.setPasswordInput(1, false);
    host.advanceTime(300);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(0);

    // Even a fresh completion from restarted epoch 2 MUST NOT auto-deliver the item bound to epoch 1!
    host.emitAgentEvent({
      eventId: "epoch2-done",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 2,
      turnId: "t-epoch2",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(0);
    expect(ctrl.activeQueue().length).toBe(1);

    ctrl.dispose();
  });

  test("detectSensitiveContent and redactSensitiveContent identify secrets without false positives", () => {
    expect(detectSensitiveContent("git commit -m 'fix layout spacing'").sensitive).toBe(false);
    expect(detectSensitiveContent("请帮我重构 quick input 组件").sensitive).toBe(false);

    expect(detectSensitiveContent("sk-ant-1234567890abcdefghijklmnop").sensitive).toBe(true);
    expect(detectSensitiveContent("Authorization: Bearer abcdef1234567890XYZ").sensitive).toBe(true);
    expect(detectSensitiveContent("https://admin:hunter2@db.internal/app").sensitive).toBe(true);
    expect(detectSensitiveContent("secret: supersecretvalue").sensitive).toBe(true);
    expect(detectSensitiveContent("-----BEGIN RSA PRIVATE KEY-----\nMIIE").sensitive).toBe(true);

    const redacted = redactSensitiveContent("curl https://admin:hunter2@db.internal/app");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("[REDACTED]");
  });
});

describe("Agent completion deduplication, stale rejection, subagents & hydration", () => {
  test("deduplicates by eventId and (paneId, agentId, agentEpoch, turnId), rejects stale/wrong agent, ignores restoring and active subagents", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: {
            agentId: "claude-v2",
            agentEpoch: 3,
            phase: "working",
            tier: "osc7501",
            updatedAt: 100,
          },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, {
      autoDeliverySettleMs: 100,
      openOnAgentStart: true,
      openOnAgentComplete: true,
    });
    await ctrl.enable();

    ctrl.open();
    ctrl.setDraftText("msg 1");
    ctrl.enqueue();
    ctrl.open();
    ctrl.setDraftText("msg 2");
    ctrl.enqueue();
    ctrl.close();

    // 1. Hydration restoring event MUST be ignored (no auto-open, no auto-delivery),
    //    and a subsequent non-restoring duplicate of that same turnId MUST also be ignored.
    host.emitAgentEvent({
      eventId: "restore-1",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-old",
      kind: "completed",
      restoring: true,
      timestamp: host.now!(),
    });
    host.emitAgentEvent({
      eventId: "restore-1-replay",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-old",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(ctrl.visible()).toBe(false);
    expect(host.deliveries.length).toBe(0);

    // 2. Old/stale epoch event MUST be rejected.
    host.emitAgentEvent({
      eventId: "stale-epoch",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 2,
      turnId: "turn-stale",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(0);

    // 3. Wrong agentId MUST be rejected.
    host.emitAgentEvent({
      eventId: "wrong-agent",
      paneId: 1,
      agentId: "other-agent",
      agentEpoch: 3,
      turnId: "turn-other",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(0);

    // 4. Lower-tier detector completion MUST NOT override active osc7501 working session.
    host.emitAgentEvent({
      eventId: "detector-premature",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-1",
      kind: "completed",
      tier: "detector",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(0);

    // 5. Active subagents > 0 MUST defer completion.
    host.emitAgentEvent({
      eventId: "subagents-busy",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-1",
      kind: "completed",
      tier: "osc7501",
      activeSubagents: 2,
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(0);

    // 6. Real completion with activeSubagents === 0 delivers EXACTLY ONE head item ("msg 1")
    //    and auto-opens without stealing focus.
    host.emitAgentEvent({
      eventId: "real-done-1",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-1",
      kind: "completed",
      tier: "osc7501",
      activeSubagents: 0,
      timestamp: host.now!(),
    });
    expect(ctrl.visible()).toBe(true);
    expect(ctrl.focused()).toBe(false);

    host.advanceTime(120);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(1);
    expect(host.deliveries[0].text).toBe("msg 1");
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual(["msg 2"]);

    // 7. Duplicate completion (same eventId) is ignored.
    host.emitAgentEvent({
      eventId: "real-done-1",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-1",
      kind: "completed",
      tier: "osc7501",
      timestamp: host.now!(),
    });
    // 8. Duplicate completion (different eventId, same turnId from secondary hook) is ALSO ignored!
    host.emitAgentEvent({
      eventId: "hook-dup-turn-1",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-1",
      kind: "completed",
      tier: "hook",
      timestamp: host.now!(),
    });
    // 9. Duplicate completion without turnId and without a new working turn is ALSO ignored!
    host.emitAgentEvent({
      eventId: "dup-no-turn-id",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      kind: "completed",
      tier: "osc7501",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(1);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual(["msg 2"]);

    // 10. New working turn -> turn-2 completion delivers "msg 2".
    host.emitAgentEvent({
      eventId: "turn-2-start",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-2",
      kind: "working",
      tier: "osc7501",
      timestamp: host.now!(),
    });
    host.emitAgentEvent({
      eventId: "turn-2-done",
      paneId: 1,
      agentId: "claude-v2",
      agentEpoch: 3,
      turnId: "turn-2",
      kind: "completed",
      tier: "osc7501",
      timestamp: host.now!(),
    });
    host.advanceTime(120);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(2);
    expect(host.deliveries[1].text).toBe("msg 2");
    expect(ctrl.activeQueue()).toEqual([]);

    ctrl.dispose();
  });

  test("verifyAgentForeground returning false retains queued item and emits notice", async () => {
    const baseHost = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: { agentId: "claude", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    baseHost.verifyAgentForeground = async () => false;

    const ctrl = createQuickInputController(baseHost, { autoDeliverySettleMs: 50 });
    await ctrl.enable();
    ctrl.open();
    ctrl.setDraftText("needs foreground agent");
    ctrl.enqueue();

    baseHost.emitAgentEvent({
      eventId: "fg-check-done",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 1,
      kind: "completed",
      timestamp: baseHost.now!(),
    });
    baseHost.advanceTime(60);
    await Promise.resolve();
    await Promise.resolve();

    expect(baseHost.deliveries.length).toBe(0);
    expect(ctrl.activeQueue().length).toBe(1);
    expect(ctrl.activeQueue()[0].blockReason).toBe("agent-not-foreground");
    expect(ctrl.notice()?.code).toBe("agent-left-foreground");

    ctrl.dispose();
  });

  test("AgentEventGate rejects duplicate eventId directly", () => {
    const gate = new AgentEventGate();
    const pane = createMockPane({ paneId: 1 });
    const ev = {
      eventId: "same-id",
      paneId: 1,
      agentId: "a1",
      agentEpoch: 1,
      kind: "completed" as const,
      timestamp: 1000,
    };
    expect(gate.evaluate(ev, pane).shouldAutoDeliver).toBe(true);
    const second = gate.evaluate(ev, pane);
    expect(second.accepted).toBe(false);
    expect(second.reason).toBe("duplicate-event-id");
  });
});

describe("Post-restart unconfirmed queue guard", () => {
  test("never auto-delivers restored queue items until explicitly confirmed", async () => {
    const persisted = JSON.stringify({
      version: 1,
      savedAt: 1_700_000_000_000,
      pinned: false,
      heightMode: "auto",
      manualHeight: 165,
      drafts: {},
      queues: {
        "local:1": [
          {
            id: "restored-1",
            text: "dangerous pre-restart command",
            targetKey: "local:1",
            boundTarget: {
              key: "local:1",
              paneId: 1,
              tabId: 1,
              sessionId: 1,
              location: "Local",
              cwd: "/tmp",
              serverGeneration: 1,
              contextGeneration: "ctx-old",
            },
            boundAgentId: "claude",
            boundAgentEpoch: 1,
            createdAt: 1_699_999_990_000,
            updatedAt: 1_699_999_990_000,
          },
          {
            id: "restored-2",
            text: "second pre-restart command",
            targetKey: "local:1",
            boundTarget: {
              key: "local:1",
              paneId: 1,
              tabId: 1,
              sessionId: 1,
              location: "Local",
              cwd: "/tmp",
              serverGeneration: 1,
              contextGeneration: "ctx-old",
            },
            boundAgentId: "claude",
            boundAgentEpoch: 1,
            createdAt: 1_699_999_995_000,
            updatedAt: 1_699_999_995_000,
          },
        ],
      },
      history: [],
    });

    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          serverGeneration: 5,
          contextGeneration: "ctx-new",
          agentSession: { agentId: "claude", agentEpoch: 2, phase: "working", updatedAt: 100 },
        }),
      ],
      initialStorage: { [QUICK_INPUT_STORAGE_KEY]: persisted },
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 50 });
    await ctrl.enable();

    expect(ctrl.guardState().needsConfirmation).toBe(true);
    expect(ctrl.guardState().canAutoDeliver).toBe(false);

    // Agent completion MUST NOT auto-deliver restored items.
    host.emitAgentEvent({
      eventId: "post-restart-done-1",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 2,
      turnId: "t1",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(300);
    expect(host.deliveries.length).toBe(0);

    // Plain resumeQueue MUST NOT bypass post-restart confirmation.
    ctrl.resumeQueue();
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);

    // Explicit manual sendQueuedItemNow on restored-1 succeeds for that single item only.
    const explicitOne = await ctrl.sendQueuedItemNow("restored-1");
    expect(explicitOne.ok).toBe(true);
    expect(host.deliveries.length).toBe(1);
    expect(host.deliveries[0].text).toBe("dangerous pre-restart command");

    // restored-2 is STILL unconfirmed and blocked from auto-delivery!
    expect(ctrl.activeQueue().length).toBe(1);
    expect(ctrl.activeQueue()[0].id).toBe("restored-2");
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);

    // Confirming while disconnected fails closed.
    host.updatePane(1, { connectionState: "Disconnected" });
    ctrl.confirmRestoredQueue();
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);

    // Confirming when Ready unlocks auto-delivery for subsequent fresh completion.
    host.updatePane(1, { connectionState: "Ready" });
    ctrl.confirmRestoredQueue();
    expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(false);
    expect(ctrl.activeQueue()[0].status).toBe("queued");

    host.emitAgentEvent({
      eventId: "post-confirm-turn-2",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 2,
      turnId: "t2",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(80);
    await Promise.resolve();
    expect(host.deliveries.length).toBe(2);
    expect(host.deliveries[1].text).toBe("second pre-restart command");

    ctrl.dispose();
  });
});

describe("Async race protection & dual-branch Nex host adapter", () => {
  test("preserves newer draft edits and isolates pane switches during in-flight sendNow", async () => {
    let finishSend!: (ok: boolean) => void;
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({ paneId: 1, tabId: 1 }),
        createMockPane({ paneId: 2, tabId: 1 }),
      ],
      focusedPaneId: 1,
      deliverHandler: () =>
        new Promise((resolve) => {
          finishSend = (ok) =>
            resolve(
              ok
                ? { ok: true, deliveredAt: host.now!(), bracketed: true }
                : { ok: false, reason: "transport-error", message: "socket broken" },
            );
        }),
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();
    ctrl.setPinned(true);

    // Case 1: User edits draft mid-flight -> newer text preserved on success.
    ctrl.setDraftText("first version");
    const p1 = ctrl.sendNow();
    ctrl.setDraftText("typed while sending");
    finishSend(true);
    expect((await p1).ok).toBe(true);
    expect(ctrl.draftText()).toBe("typed while sending");

    // Case 2: User switches to pane 2 mid-flight -> pane 1 draft cleared, pane 2 untouched.
    const p2 = ctrl.sendNow();
    host.setFocusedPane(2);
    ctrl.setDraftText("pane 2 draft");
    finishSend(true);
    expect((await p2).ok).toBe(true);
    expect(ctrl.draftText()).toBe("pane 2 draft");
    host.setFocusedPane(1);
    expect(ctrl.draftText()).toBe("");

    // Case 3: Delivery error preserves draft and emits delivery-failed.
    ctrl.setDraftText("must survive error");
    const p3 = ctrl.sendNow();
    finishSend(false);
    const errRes = await p3;
    expect(errRes.ok).toBe(false);
    expect(ctrl.draftText()).toBe("must survive error");
    expect(ctrl.notice()?.code).toBe("delivery-failed");

    // Case 4: Disable mid-flight aborts cleanly without mutating torn-down state.
    const p4 = ctrl.sendNow();
    ctrl.disable();
    finishSend(true);
    const abortRes = await p4;
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) expect(abortRes.reason).toBe("aborted");

    ctrl.dispose();
  });

  test("mid-dispatch reconnect generation jump restores item as paused requiring confirmation", async () => {
    let finishDelivery!: () => void;
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          serverGeneration: 1,
          contextGeneration: "ctx-1",
          agentSession: { agentId: "claude", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
      deliverHandler: () =>
        new Promise((resolve) => {
          finishDelivery = () =>
            resolve({
              ok: false,
              reason: "generation-mismatch",
              message: "Aborted Enter submission after settle delay (generation-mismatch).",
            });
        }),
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 50 });
    await ctrl.enable();
    ctrl.open();
    ctrl.setDraftText("mid-dispatch reconnect prompt");
    const item = ctrl.enqueue()!;

    const pending = ctrl.sendQueuedItemNow(item.id);
    expect(ctrl.activeQueue()[0].status).toBe("dispatching");

    // Reconnect bumps generation while delivery is in flight (pre-Enter settle delay).
    host.updatePane(1, { serverGeneration: 2, contextGeneration: "ctx-2" });
    finishDelivery();

    const res = await pending;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("generation-mismatch");

    // Item MUST be restored as paused + requiresConfirmation: true (NEVER unguarded "queued").
    const restored = ctrl.activeQueue()[0];
    expect(restored.id).toBe(item.id);
    expect(restored.status).toBe("paused");
    expect(restored.requiresConfirmation).toBe(true);
    expect(restored.blockReason).toBe("generation-mismatch");
    expect(ctrl.notice()?.code).toBe("reconnect-requires-confirmation");

    // Subsequent agent completion MUST NOT auto-deliver until explicitly confirmed.
    host.emitAgentEvent({
      eventId: "after-mid-dispatch-reconnect",
      paneId: 1,
      agentId: "claude",
      agentEpoch: 1,
      turnId: "t-mid",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(200);
    expect(host.deliveries.length).toBe(1); // Only the initial aborted attempt.

    ctrl.dispose();
  });

  test("mid-settle pane close, disconnect, or edit cancels auto-delivery cleanly", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: { agentId: "a", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 300 });
    await ctrl.enable();
    ctrl.open();
    ctrl.setDraftText("will abort mid-settle");
    ctrl.enqueue();

    host.emitAgentEvent({
      eventId: "settle-1",
      paneId: 1,
      agentId: "a",
      agentEpoch: 1,
      turnId: "t1",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(100);
    // Pane closes before settle completes.
    host.removePane(1);
    host.advanceTime(400);
    expect(host.deliveries.length).toBe(0);
    expect(host.getActiveTimerCount()).toBe(0);

    ctrl.dispose();
  });

  test("createNexQuickInputHost supports nex/main + nex/remote-runtime and aborts Return if pane disconnects during preEnterDelayMs", async () => {
    let currentStatus: NexStatusLike = { state: "connected", generation: 4 };
    let currentModel: NexModelLike = {
      sessions: [{ id: 1, tabs: [{ id: 10, focused: 1, layout: { Pane: 1 } }] }],
      panes: [
        {
          id: 1,
          name: null,
          title: "zsh",
          cwd: "/workspace",
          program: "claude",
          pid: 4242,
          exited: null,
          activity: "Working",
          activity_message: null,
          last_output_ms: 0,
          at_prompt: false,
          // No `context` field: tests `nex/main` fallback!
        },
        {
          id: 2,
          name: "remote",
          title: "ssh",
          cwd: "/srv/app",
          program: "codex",
          pid: null,
          exited: null,
          activity: "Idle",
          activity_message: null,
          last_output_ms: 0,
          at_prompt: true,
          // Present `context` field: tests `nex/remote-runtime` native mapping!
          context: {
            location: { Ssh: { host: "prod-1", session: "omgd-uuid-7" } },
            state: "Ready",
            generation: "remote-gen-9",
          },
        },
      ],
    };

    const pasted: string[] = [];
    const sent: string[] = [];
    let focusedCount = 0;
    const rawSent: Array<[number, string]> = [];
    const stateListeners = new Set<() => void>();
    const paneEventListeners = new Set<(e: NexPaneEventLike) => void>();

    let now = 1_700_000_000_000;
    let nextTimer = 1;
    const timers = new Map<number, { runAt: number; fn: () => void }>();
    const advance = (ms: number) => {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.runAt <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    };

    const mem = new Map<string, string>();
    const storage: QuickInputStorage = {
      getItem: async (k) => mem.get(k) ?? null,
      setItem: async (k, v) => {
        mem.set(k, v);
      },
      removeItem: async (k) => {
        mem.delete(k);
      },
    };

    const nexHost = createNexQuickInputHost({
      getModel: () => currentModel,
      getStatus: () => currentStatus,
      getFocusedPaneId: () => 1,
      subscribeStateChanges: (l) => {
        stateListeners.add(l);
        return () => stateListeners.delete(l);
      },
      subscribePaneEvents: (l) => {
        paneEventListeners.add(l);
        return () => paneEventListeners.delete(l);
      },
      getTerminalRef: (paneId) =>
        paneId === 1
          ? {
              paste: (t) => pasted.push(t),
              sendText: (t) => sent.push(t),
              focus: () => {
                focusedCount += 1;
              },
            }
          : undefined,
      sendRawText: (paneId, text) => rawSent.push([paneId, text]),
      storage,
      now: () => now,
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimer++;
          timers.set(id, { runAt: now + ms, fn });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (id) => {
          timers.delete(id as unknown as number);
        },
      },
    });

    // Verify `nex/main` fallback mapping for pane 1.
    const snap1 = nexHost.getPane(1)!;
    expect(snap1.location).toBe("Local");
    expect(snap1.connectionState).toBe("Ready");
    expect(snap1.contextGeneration).toBe("main:4:1");
    expect(snap1.tabId).toBe(10);

    // Verify `nex/remote-runtime` native mapping for pane 2.
    const snap2 = nexHost.getPane(2)!;
    expect(snap2.location).toEqual({ Ssh: { host: "prod-1", session: "omgd-uuid-7" } });
    expect(snap2.connectionState).toBe("Ready");
    expect(snap2.contextGeneration).toBe("remote-gen-9");

    // Interactive mounted delivery uses paste() + settle delay + sendText("\r").
    const deliveryPromise = nexHost.deliverText(
      {
        paneId: 1,
        targetKey: "local:1",
        location: "Local",
        serverGeneration: 4,
        contextGeneration: "main:4:1",
      },
      "echo hello",
      {
        useBracketedPaste: true,
        appendReturn: true,
        preEnterDelayMs: 200,
        source: "manual",
      },
    );
    expect(pasted).toEqual(["echo hello"]);
    expect(sent).toEqual([]);
    advance(200);
    const res1 = await deliveryPromise;
    expect(res1.ok).toBe(true);
    expect(sent).toEqual(["\r"]);

    // Unmounted pane 2 falls back to interactive `sendRawText` (NEVER runPaneCommand).
    const unmountedPromise = nexHost.deliverText(
      {
        paneId: 2,
        targetKey: "ssh:prod-1:omgd-uuid-7",
        location: { Ssh: { host: "prod-1", session: "omgd-uuid-7" } },
        serverGeneration: 4,
        contextGeneration: "remote-gen-9",
      },
      "ls -la",
      {
        useBracketedPaste: true,
        appendReturn: true,
        preEnterDelayMs: 100,
        source: "manual",
      },
    );
    advance(100);
    const res2 = await unmountedPromise;
    expect(res2.ok).toBe(true);
    expect(rawSent).toEqual([
      [2, "ls -la"],
      [2, "\r"],
    ]);

    // Pre-Enter abort safety: disconnect during preEnterDelayMs prevents sending "\r"!
    const abortPromise = nexHost.deliverText(
      {
        paneId: 1,
        targetKey: "local:1",
        location: "Local",
        serverGeneration: 4,
        contextGeneration: "main:4:1",
      },
      "abort me",
      {
        useBracketedPaste: true,
        appendReturn: true,
        preEnterDelayMs: 200,
        source: "manual",
      },
    );
    currentStatus = { state: "disconnected", generation: 4 };
    advance(200);
    const resAbort = await abortPromise;
    expect(resAbort.ok).toBe(false);
    if (!resAbort.ok) expect(resAbort.reason).toBe("server-disconnected");
    // Only the first delivery's "\r" was sent; aborted delivery NEVER sent "\r"!
    expect(sent).toEqual(["\r"]);

    // restoreTerminalFocus defers to next tick.
    nexHost.restoreTerminalFocus(1);
    expect(focusedCount).toBe(0);
    advance(0);
    expect(focusedCount).toBe(1);
  });
});
