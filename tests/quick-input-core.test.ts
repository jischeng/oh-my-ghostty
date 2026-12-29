// Core unit tests for OMG 1.x Quick Input:
// - enable/disable/dispose lifecycle & zero-leak verification
// - per-pane isolated drafts & UTF-16 insertion
// - FIFO queue enqueue, edit, cancel, reorder, dispatch lock, pause/resume
// - history fuzzy search, scopes, directory sharing, arrow recall, append/replace, retention
// - Global Pin, height mode/clamping, command descriptors
// - debounced persistence, round-trip restoration, corruption recovery, sensitive filter

import { describe, expect, test } from "nsh/test";
import { createQuickInputController } from "../src/extensions/quick-input/controller";
import {
  createMockPane,
  createMockQuickInputHost,
} from "../src/extensions/quick-input/hostAdapter";
import {
  QUICK_INPUT_STORAGE_KEY,
  QUICK_INPUT_STORAGE_VERSION,
} from "../src/extensions/quick-input/types";

describe("Quick Input lifecycle & leak-free teardown", () => {
  test("starts disabled with zero listeners and timers; enable is idempotent", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);

    expect(ctrl.enabled()).toBe(false);
    expect(ctrl.visible()).toBe(false);
    expect(host.getListenerCount()).toEqual({ pane: 0, agent: 0 });
    expect(host.getActiveTimerCount()).toBe(0);

    // Operations while disabled are safe no-ops.
    ctrl.open();
    expect(ctrl.visible()).toBe(false);
    ctrl.setDraftText("ignored");
    expect(ctrl.draftText()).toBe("");
    const disabledSend = await ctrl.sendNow();
    expect(disabledSend.ok).toBe(false);
    if (!disabledSend.ok) expect(disabledSend.reason).toBe("disabled");

    // First enable attaches exactly one pane + one agent listener.
    await ctrl.enable();
    expect(ctrl.enabled()).toBe(true);
    expect(host.getListenerCount()).toEqual({ pane: 1, agent: 1 });

    // Second enable is idempotent (zero duplicate listeners).
    await ctrl.enable();
    expect(host.getListenerCount()).toEqual({ pane: 1, agent: 1 });

    ctrl.dispose();
  });

  test("disable unsubscribes all listeners, cancels all timers, clears focus, and re-enables cleanly", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          agentSession: {
            agentId: "claude-1",
            agentEpoch: 1,
            phase: "working",
            updatedAt: 1_700_000_000_000,
          },
        }),
      ],
    });
    const ctrl = createQuickInputController(host, {
      autoDeliverySettleMs: 350,
      persistenceDebounceMs: 500,
    });
    await ctrl.enable();

    ctrl.open();
    expect(ctrl.visible()).toBe(true);
    expect(ctrl.focused()).toBe(true);
    expect(host.focusChanges).toEqual([true]);

    // Enqueue creates a debounce timer; agent completion creates a settle timer.
    ctrl.setDraftText("queued before disable");
    ctrl.enqueue();
    ctrl.open();
    ctrl.setDraftText("unsaved draft");
    host.emitAgentEvent({
      eventId: "ev-1",
      paneId: 1,
      agentId: "claude-1",
      agentEpoch: 1,
      kind: "completed",
      timestamp: host.now!(),
    });
    expect(host.getActiveTimerCount()).toBeGreaterThanOrEqual(2);

    ctrl.disable();

    expect(ctrl.enabled()).toBe(false);
    expect(ctrl.visible()).toBe(false);
    expect(ctrl.focused()).toBe(false);
    // open() -> enqueue() (unpinned auto-close) -> open() -> disable()
    expect(host.focusChanges).toEqual([true, false, true, false]);
    expect(host.getListenerCount()).toEqual({ pane: 0, agent: 0 });
    expect(host.getActiveTimerCount()).toBe(0);

    // Advancing time after disable must not fire cancelled auto-delivery.
    host.advanceTime(2000);
    expect(host.deliveries.length).toBe(0);

    // Re-enable attaches clean single subscriptions with zero duplicates.
    await ctrl.enable();
    expect(ctrl.enabled()).toBe(true);
    expect(host.getListenerCount()).toEqual({ pane: 1, agent: 1 });

    // Dispose permanently shuts down the controller.
    ctrl.dispose();
    expect(ctrl.enabled()).toBe(false);
    expect(host.getListenerCount()).toEqual({ pane: 0, agent: 0 });
    expect(host.getActiveTimerCount()).toBe(0);

    await ctrl.enable();
    expect(ctrl.enabled()).toBe(false);
    expect(host.getListenerCount()).toEqual({ pane: 0, agent: 0 });
  });

  test("updateConfig({ enabled }) toggles lifecycle cleanly", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    expect(ctrl.enabled()).toBe(true);

    ctrl.updateConfig({ enabled: false });
    expect(ctrl.enabled()).toBe(false);
    expect(host.getListenerCount()).toEqual({ pane: 0, agent: 0 });

    ctrl.updateConfig({ enabled: true });
    expect(ctrl.enabled()).toBe(true);
    expect(host.getListenerCount()).toEqual({ pane: 1, agent: 1 });

    ctrl.dispose();
  });
});

describe("Per-pane drafts, validation, send & Global Pin", () => {
  test("isolates drafts per targetKey across local and SSH panes", async () => {
    const pane1 = createMockPane({ paneId: 1, tabId: 1, location: "Local" });
    const pane2 = createMockPane({ paneId: 2, tabId: 1, location: "Local" });
    const pane3 = createMockPane({
      paneId: 3,
      tabId: 2,
      location: { Ssh: { host: "prod-box", session: "sess-abc" } },
    });
    const host = createMockQuickInputHost({
      initialPanes: [pane1, pane2, pane3],
      focusedPaneId: 1,
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();

    expect(ctrl.activeTargetKey()).toBe("local:1");
    ctrl.setDraftText("draft for local 1");

    host.setFocusedPane(2);
    expect(ctrl.activeTargetKey()).toBe("local:2");
    expect(ctrl.draftText()).toBe("");
    ctrl.setDraftText("draft for local 2");

    host.setFocusedPane(3);
    expect(ctrl.activeTargetKey()).toBe("ssh:prod-box:sess-abc");
    ctrl.open();
    expect(ctrl.draftText()).toBe("");
    ctrl.setDraftText("draft for ssh prod");

    host.setFocusedPane(1);
    expect(ctrl.draftText()).toBe("draft for local 1");
    host.setFocusedPane(2);
    expect(ctrl.draftText()).toBe("draft for local 2");
    host.setFocusedPane(3);
    expect(ctrl.draftText()).toBe("draft for ssh prod");

    ctrl.dispose();
  });

  test("insertTextIntoDraft supports append and UTF-16 range splice with CJK/emoji", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("你好😀世界");
    // "你好" = 2 UTF-16 units, "😀" = 2 UTF-16 units, "世界" = 2 UTF-16 units.
    const spliced = ctrl.insertTextIntoDraft("🚀", { start: 2, end: 4 });
    expect(spliced).toBe("你好🚀世界");
    expect(ctrl.draftText()).toBe("你好🚀世界");

    const appended = ctrl.insertTextIntoDraft("!");
    expect(appended).toBe("你好🚀世界!");

    ctrl.dispose();
  });

  test("sendNow validates payloads and honors single-line vs multiline preEnterDelayMs", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host, {
      preEnterDelayMs: 200,
      multilinePreEnterDelayMs: 250,
      maxPayloadBytes: 32,
    });
    await ctrl.enable();
    ctrl.open();

    // Whitespace-only rejected.
    ctrl.setDraftText("   \n\t ");
    const emptyRes = await ctrl.sendNow();
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.reason).toBe("empty-payload");
    expect(ctrl.notice()?.code).toBe("empty-input");

    // NUL byte rejected.
    ctrl.setDraftText("bad\0input");
    const nulRes = await ctrl.sendNow();
    expect(nulRes.ok).toBe(false);
    if (!nulRes.ok) expect(nulRes.reason).toBe("payload-nul-byte");

    // Oversize rejected.
    ctrl.setDraftText("a".repeat(33));
    const bigRes = await ctrl.sendNow();
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.reason).toBe("payload-too-large");

    // Single-line send succeeds and auto-closes when unpinned.
    ctrl.setDraftText("git status");
    const singleRes = await ctrl.sendNow();
    expect(singleRes.ok).toBe(true);
    expect(ctrl.draftText()).toBe("");
    expect(ctrl.visible()).toBe(false);
    expect(host.deliveries[0].options.preEnterDelayMs).toBe(200);
    expect(host.deliveries[0].options.useBracketedPaste).toBe(true);
    expect(host.deliveries[0].options.appendReturn).toBe(true);
    expect(host.focusRestores).toEqual([1]);

    // Multiline send uses multilinePreEnterDelayMs.
    ctrl.open();
    ctrl.setDraftText("line 1\nline 2");
    const multiRes = await ctrl.sendNow();
    expect(multiRes.ok).toBe(true);
    expect(host.deliveries[1].options.preEnterDelayMs).toBe(250);

    ctrl.dispose();
  });

  test("Global Pin keeps composer open across tab switches and sends, while explicit close hides it", async () => {
    const pane1 = createMockPane({ paneId: 1, tabId: 1 });
    const pane2 = createMockPane({ paneId: 2, tabId: 1 });
    const pane3 = createMockPane({ paneId: 3, tabId: 2 });
    const host = createMockQuickInputHost({
      initialPanes: [pane1, pane2, pane3],
      focusedPaneId: 1,
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();

    // Unpinned: same-tab split switch keeps open; cross-tab switch closes.
    ctrl.open();
    expect(ctrl.visible()).toBe(true);
    host.setFocusedPane(2);
    expect(ctrl.visible()).toBe(true);
    host.setFocusedPane(3);
    expect(ctrl.visible()).toBe(false);

    // Pinned: cross-tab switch and send/enqueue keep composer open.
    ctrl.open();
    ctrl.setPinned(true);
    expect(ctrl.pinned()).toBe(true);

    host.setFocusedPane(1);
    expect(ctrl.visible()).toBe(true);

    ctrl.setDraftText("pinned send");
    const res = await ctrl.sendNow();
    expect(res.ok).toBe(true);
    expect(ctrl.visible()).toBe(true);

    ctrl.setDraftText("pinned queue");
    expect(ctrl.enqueue()).not.toBeNull();
    expect(ctrl.visible()).toBe(true);

    // Explicit close ALWAYS closes and restores terminal focus without unpinning.
    ctrl.close();
    expect(ctrl.visible()).toBe(false);
    expect(ctrl.pinned()).toBe(true);
    expect(host.focusRestores[host.focusRestores.length - 1]).toBe(1);

    ctrl.dispose();
  });

  test("manual height clamps bounds and resetAutoHeight returns to auto mode", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host, { minHeight: 72, maxManualHeight: 480 });
    await ctrl.enable();

    expect(ctrl.heightMode()).toBe("auto");
    ctrl.setManualHeight(999);
    expect(ctrl.heightMode()).toBe("manual");
    expect(ctrl.manualHeight()).toBe(480);

    ctrl.setManualHeight(10);
    expect(ctrl.manualHeight()).toBe(72);

    ctrl.resetAutoHeight();
    expect(ctrl.heightMode()).toBe("auto");

    ctrl.dispose();
  });
});

describe("FIFO Queue operations", () => {
  test("supports enqueue, in-place edit, move-to-end, cancel edit preserving draft, reorder, and cancel", async () => {
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 1,
          tabId: 1,
          serverGeneration: 3,
          contextGeneration: "ctx-99",
          agentSession: {
            agentId: "agent-a",
            agentEpoch: 2,
            phase: "working",
            updatedAt: 1_700_000_000_000,
          },
        }),
        createMockPane({ paneId: 2, tabId: 1 }),
      ],
      focusedPaneId: 1,
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();
    ctrl.setPinned(true);

    ctrl.setDraftText("first");
    const q1 = ctrl.enqueue()!;
    ctrl.setDraftText("second");
    const q2 = ctrl.enqueue()!;
    ctrl.setDraftText("third");
    const q3 = ctrl.enqueue()!;

    expect(ctrl.activeQueue().map((q) => q.text)).toEqual(["first", "second", "third"]);
    expect(q1.targetKey).toBe("local:1");
    expect(q1.boundServerGeneration).toBe(3);
    expect(q1.boundContextGeneration).toBe("ctx-99");
    expect(q1.boundAgentId).toBe("agent-a");
    expect(q1.boundAgentEpoch).toBe(2);

    // Keep an active draft before editing a queued item.
    ctrl.setDraftText("unsent working draft");

    // Edit q1 in-place.
    expect(ctrl.startEditQueueItem(q1.id)).toBe(true);
    expect(ctrl.editingQueueItemId()).toBe(q1.id);
    expect(ctrl.draftText()).toBe("first");
    ctrl.setDraftText("first edited");
    expect(ctrl.saveEditQueueItem()).toBe(true);

    expect(ctrl.editingQueueItemId()).toBeNull();
    expect(ctrl.draftText()).toBe("unsent working draft");
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual(["first edited", "second", "third"]);
    expect(ctrl.activeQueue()[0].id).toBe(q1.id);
    expect(ctrl.activeQueue()[0].createdAt).toBe(q1.createdAt);

    // Edit q1 and move to end.
    expect(ctrl.startEditQueueItem(q1.id)).toBe(true);
    ctrl.setDraftText("first moved to end");
    expect(ctrl.saveEditQueueItem({ moveToEnd: true })).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual([
      "second",
      "third",
      "first moved to end",
    ]);
    expect(ctrl.draftText()).toBe("unsent working draft");

    // Cancel edit restores pre-edit draft and keeps item unchanged.
    expect(ctrl.startEditQueueItem(q2.id)).toBe(true);
    ctrl.setDraftText("abandoned change");
    ctrl.cancelEditQueueItem();
    expect(ctrl.editingQueueItemId()).toBeNull();
    expect(ctrl.draftText()).toBe("unsent working draft");
    expect(ctrl.activeQueue()[0].text).toBe("second");

    // Switching pane mid-edit cancels edit without corrupting either pane's draft.
    expect(ctrl.startEditQueueItem(q2.id)).toBe(true);
    ctrl.setDraftText("mid-edit before switch");
    host.setFocusedPane(2);
    expect(ctrl.editingQueueItemId()).toBeNull();
    expect(ctrl.draftText()).toBe("");
    host.setFocusedPane(1);
    expect(ctrl.draftText()).toBe("unsent working draft");
    expect(ctrl.activeQueue()[0].text).toBe("second");

    // Reorder via index and move directions.
    expect(ctrl.reorderQueueItem(2, 0)).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual([
      "first moved to end",
      "second",
      "third",
    ]);
    expect(ctrl.moveQueueItem(q3.id, "up")).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual([
      "first moved to end",
      "third",
      "second",
    ]);
    expect(ctrl.moveQueueItem(q2.id, "top")).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual([
      "second",
      "first moved to end",
      "third",
    ]);
    expect(ctrl.moveQueueItem(q2.id, "bottom")).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.text)).toEqual([
      "first moved to end",
      "third",
      "second",
    ]);

    // Cancel removes item and marks its history entry cancelled without losing text.
    expect(ctrl.cancelQueueItem(q3.id)).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.id)).toEqual([q1.id, q2.id]);
    const histEntry = ctrl.historyResults().find((m) => m.entry.id === q3.id)?.entry;
    expect(histEntry?.status).toBe("cancelled");
    expect(histEntry?.text).toBe("third");

    // Manual sendQueuedItemNow sends q1 and updates history status queued -> sent without duplicates.
    const sendRes = await ctrl.sendQueuedItemNow(q1.id);
    expect(sendRes.ok).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.id)).toEqual([q2.id]);
    const q1History = ctrl.historyResults().filter((m) => m.entry.id === q1.id);
    expect(q1History.length).toBe(1);
    expect(q1History[0].entry.status).toBe("sent");

    ctrl.dispose();
  });

  test("blocks editing, cancelling, and reordering while head item is dispatching", async () => {
    let resolveDelivery!: () => void;
    const host = createMockQuickInputHost({
      initialPanes: [createMockPane({ paneId: 1 })],
      deliverHandler: () =>
        new Promise((resolve) => {
          resolveDelivery = () =>
            resolve({ ok: true, deliveredAt: host.now!(), bracketed: true });
        }),
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();
    ctrl.open();

    ctrl.setDraftText("head");
    const q1 = ctrl.enqueue()!;
    ctrl.open();
    ctrl.setDraftText("tail");
    const q2 = ctrl.enqueue()!;

    const pendingSend = ctrl.sendQueuedItemNow(q1.id);
    expect(ctrl.activeQueue()[0].status).toBe("dispatching");
    expect(ctrl.dispatchingTargetKey()).toBe("local:1");

    // All mutations touching the dispatching item or displacing index 0 are blocked.
    expect(ctrl.startEditQueueItem(q1.id)).toBe(false);
    expect(ctrl.cancelQueueItem(q1.id)).toBe(false);
    expect(ctrl.reorderQueueItem(0, 1)).toBe(false);
    expect(ctrl.reorderQueueItem(1, 0)).toBe(false);
    expect(ctrl.moveQueueItem(q1.id, "down")).toBe(false);
    expect(ctrl.moveQueueItem(q2.id, "up")).toBe(false);
    expect(ctrl.moveQueueItem(q2.id, "top")).toBe(false);

    resolveDelivery();
    const res = await pendingSend;
    expect(res.ok).toBe(true);
    expect(ctrl.activeQueue().map((q) => q.id)).toEqual([q2.id]);
    expect(ctrl.dispatchingTargetKey()).toBeNull();

    ctrl.dispose();
  });
});

describe("History search, scopes, directory sharing, arrow recall & retention", () => {
  test("fuzzy searches, filters by pane/tab/global + shareByDirectory, and isolates SSH hosts", async () => {
    const p1 = createMockPane({ paneId: 1, tabId: 1, cwd: "/repo/app/", location: "Local" });
    const p2 = createMockPane({ paneId: 2, tabId: 1, cwd: "/repo/other", location: "Local" });
    const p3 = createMockPane({ paneId: 3, tabId: 2, cwd: "/repo/app/sub/..", location: "Local" });
    const p4 = createMockPane({
      paneId: 4,
      tabId: 3,
      cwd: "/repo/app",
      location: { Ssh: { host: "host-a", session: "s1" } },
    });
    const host = createMockQuickInputHost({
      initialPanes: [p1, p2, p3, p4],
      focusedPaneId: 1,
    });
    const ctrl = createQuickInputController(host, {
      historyScope: "pane",
      shareByDirectory: false,
    });
    await ctrl.enable();

    // Send one command per pane.
    ctrl.open();
    ctrl.setDraftText("run unit tests");
    await ctrl.sendNow();

    host.advanceTime(10);
    host.setFocusedPane(2);
    ctrl.open();
    ctrl.setDraftText("deploy staging");
    await ctrl.sendNow();

    host.advanceTime(10);
    host.setFocusedPane(3);
    ctrl.open();
    ctrl.setDraftText("build release");
    await ctrl.sendNow();

    host.advanceTime(10);
    host.setFocusedPane(4);
    ctrl.open();
    ctrl.setDraftText("ssh remote check");
    await ctrl.sendNow();

    // Focus back on pane 1: pane scope without shareByDirectory sees only pane 1.
    host.setFocusedPane(1);
    expect(ctrl.historyResults().map((r) => r.entry.text)).toEqual(["run unit tests"]);

    // Enable shareByDirectory: sees pane 3 too (normalized `/repo/app`), NOT SSH pane 4!
    ctrl.setHistoryShareByDirectory(true);
    expect(ctrl.historyResults().map((r) => r.entry.text)).toEqual([
      "build release",
      "run unit tests",
    ]);

    // Cycle to tab scope: sees pane 1, pane 2 (same tab), and pane 3 (shared local dir).
    ctrl.cycleHistoryScope();
    expect(ctrl.historyScope()).toBe("tab");
    expect(ctrl.historyResults().map((r) => r.entry.text)).toEqual([
      "build release",
      "deploy staging",
      "run unit tests",
    ]);

    // Cycle to global scope: sees all 4 including SSH.
    ctrl.cycleHistoryScope();
    expect(ctrl.historyScope()).toBe("global");
    expect(ctrl.historyResults().length).toBe(4);

    // Fuzzy search matches abbreviation & returns match indices.
    ctrl.setHistoryQuery("rut");
    expect(ctrl.historyResults().map((r) => r.entry.text)).toEqual(["run unit tests"]);
    expect(ctrl.historyResults()[0].indices.length).toBe(3);

    // Picker cursor navigation clamps safely.
    ctrl.setHistoryQuery("");
    ctrl.navigateHistoryPicker(2);
    expect(ctrl.historyCursor()).toBe(2);
    ctrl.navigateHistoryPicker(99);
    expect(ctrl.historyCursor()).toBe(3);
    ctrl.navigateHistoryPicker(-99);
    expect(ctrl.historyCursor()).toBe(0);

    // Apply in append vs replace mode never sends or mutates queue.
    const targetEntry = ctrl.historyResults().find((r) => r.entry.text === "deploy staging")!.entry;
    ctrl.open();
    ctrl.setDraftText("prefix line");
    expect(ctrl.applyHistoryEntry(targetEntry.id, "append")).toBe(true);
    expect(ctrl.draftText()).toBe("prefix line\ndeploy staging");
    expect(ctrl.historyOpen()).toBe(false);

    expect(ctrl.applyHistoryEntry(targetEntry.id, "replace")).toBe(true);
    expect(ctrl.draftText()).toBe("deploy staging");
    expect(host.deliveries.length).toBe(4);

    // Delete & clear.
    expect(ctrl.deleteHistoryEntry(targetEntry.id)).toBe(true);
    expect(ctrl.historyResults().some((r) => r.entry.id === targetEntry.id)).toBe(false);
    ctrl.clearHistory();
    expect(ctrl.historyResults()).toEqual([]);

    ctrl.dispose();
  });

  test("inline arrow recall uses two-press confirmation, continuous browsing, draft stash & invalidation", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();

    ctrl.open();
    ctrl.setDraftText("older command");
    await ctrl.sendNow();
    host.advanceTime(10);
    ctrl.open();
    ctrl.setDraftText("newest command");
    await ctrl.sendNow();

    ctrl.open();
    const original = "草稿🚀wip";
    ctrl.setDraftText(original);
    const savedSel = { start: 4, end: 4 };

    // Not at boundary -> unhandled.
    expect(
      ctrl.browseHistoryArrow("older", original, { atBoundary: false, selection: savedSel }).action,
    ).toBe("unhandled");

    // Non-empty selection -> unhandled.
    expect(
      ctrl.browseHistoryArrow("older", original, {
        atBoundary: true,
        selection: { start: 0, end: 2 },
      }).action,
    ).toBe("unhandled");

    // First press arms; key repeat cannot confirm.
    expect(
      ctrl.browseHistoryArrow("older", original, { atBoundary: true, selection: savedSel }).action,
    ).toBe("consumed");
    expect(
      ctrl.browseHistoryArrow("older", original, {
        atBoundary: true,
        isRepeat: true,
        selection: savedSel,
      }).action,
    ).toBe("consumed");

    // Second distinct press recalls newest history.
    const r1 = ctrl.browseHistoryArrow("older", original, {
      atBoundary: true,
      selection: savedSel,
    });
    expect(r1.action).toBe("restore");
    expect(r1.text).toBe("newest command");
    expect(ctrl.draftText()).toBe("newest command");

    // Continuous browsing steps directly even on repeat / non-boundary.
    const r2 = ctrl.browseHistoryArrow("older", "newest command", {
      atBoundary: false,
      isRepeat: true,
    });
    expect(r2.action).toBe("restore");
    expect(r2.text).toBe("older command");

    // Caret movement rearms without losing stashed draft.
    ctrl.notifyCaretMoved();
    expect(ctrl.browseHistoryArrow("newer", "older command", { atBoundary: true }).action).toBe(
      "consumed",
    );
    const r3 = ctrl.browseHistoryArrow("newer", "older command", { atBoundary: true });
    expect(r3.action).toBe("restore");
    expect(r3.text).toBe("newest command");

    // Stepping newer past index 0 restores exact original draft & UTF-16 selection.
    const rBack = ctrl.browseHistoryArrow("newer", "newest command", { atBoundary: false });
    expect(rBack.action).toBe("restore");
    expect(rBack.text).toBe(original);
    expect(rBack.selection).toEqual(savedSel);

    // Clearing history mid-browse restores original draft cleanly.
    ctrl.browseHistoryArrow("older", original, { atBoundary: true, selection: savedSel });
    ctrl.browseHistoryArrow("older", original, { atBoundary: true, selection: savedSel });
    expect(ctrl.draftText()).toBe("newest command");
    ctrl.clearHistory();
    const invalidated = ctrl.browseHistoryArrow("older", "newest command", { atBoundary: true });
    expect(invalidated.action).toBe("restore");
    expect(invalidated.text).toBe(original);

    ctrl.dispose();
  });

  test("prunes expired history by retentionDays and honors historyKeepAfterQuit", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host, {
      historyRetentionDays: 2,
      historyKeepAfterQuit: true,
    });
    await ctrl.enable();

    ctrl.open();
    ctrl.setDraftText("day 0 command");
    await ctrl.sendNow();

    // Advance 3 days -> expired.
    host.advanceTime(3 * 86_400_000);
    expect(ctrl.historyResults()).toEqual([]);

    ctrl.open();
    ctrl.setDraftText("day 3 command");
    await ctrl.sendNow();
    await ctrl.flushPersistence();
    expect(host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY]).toContain("day 3 command");

    // Disabling historyKeepAfterQuit wipes persisted history while preserving in-memory session history.
    ctrl.updateConfig({ historyKeepAfterQuit: false });
    await ctrl.flushPersistence();
    expect(ctrl.historyResults().map((m) => m.entry.text)).toEqual(["day 3 command"]);
    expect(host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY]).not.toContain("day 3 command");

    ctrl.dispose();
  });
});

describe("Persistence, post-restart hydration, corruption recovery & sensitive filter", () => {
  test("round-trips state with debounced writes and restores queues as paused/unconfirmed", async () => {
    const pane = createMockPane({ paneId: 1, serverGeneration: 1, contextGeneration: "ctx-1" });
    const host1 = createMockQuickInputHost({ initialPanes: [pane] });
    const ctrl1 = createQuickInputController(host1, { persistenceDebounceMs: 500 });
    await ctrl1.enable();

    ctrl1.open();
    ctrl1.setPinned(true);
    ctrl1.setManualHeight(240);
    ctrl1.setDraftText("sent cmd");
    await ctrl1.sendNow();

    ctrl1.setDraftText("queued cmd");
    const queued = ctrl1.enqueue()!;

    // Keep an active draft and open queue edit to verify pre-edit draft is persisted instead of queued text.
    ctrl1.setDraftText("my real draft");
    ctrl1.startEditQueueItem(queued.id);
    ctrl1.setDraftText("temporary edit text");

    // Debounce has not written yet until time advances.
    expect(host1.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY]).toBeUndefined();
    host1.advanceTime(500);
    await ctrl1.flushPersistence();

    const savedSnapshot = host1.getStorageSnapshot();
    expect(savedSnapshot[QUICK_INPUT_STORAGE_KEY]).toBeDefined();
    ctrl1.dispose();

    // Cold restart on a fresh controller with bumped serverGeneration.
    const host2 = createMockQuickInputHost({
      initialPanes: [
        createMockPane({ paneId: 1, serverGeneration: 2, contextGeneration: "ctx-2" }),
      ],
      initialStorage: savedSnapshot,
      initialNow: host1.now!() + 1000,
    });
    const ctrl2 = createQuickInputController(host2);
    await ctrl2.enable();

    expect(ctrl2.pinned()).toBe(true);
    expect(ctrl2.heightMode()).toBe("manual");
    expect(ctrl2.manualHeight()).toBe(240);
    expect(ctrl2.draftText()).toBe("my real draft");
    expect(ctrl2.historyResults().map((m) => m.entry.text)).toContain("sent cmd");

    const restoredQueue = ctrl2.activeQueue();
    expect(restoredQueue.length).toBe(1);
    expect(restoredQueue[0].text).toBe("queued cmd");
    expect(restoredQueue[0].status).toBe("paused");
    expect(restoredQueue[0].requiresConfirmation).toBe(true);
    expect(restoredQueue[0].blockReason).toBe("post-restart-unconfirmed");

    ctrl2.dispose();
  });

  test("handles corrupted JSON and bad schema version without crashing or overwriting storage", async () => {
    const rawCorrupt = "{not valid json!!!";
    const host = createMockQuickInputHost({
      initialPanes: [createMockPane({ paneId: 1 })],
      initialStorage: { [QUICK_INPUT_STORAGE_KEY]: rawCorrupt },
    });
    const ctrl = createQuickInputController(host);
    await ctrl.enable();

    expect(ctrl.storageError()).not.toBeNull();
    expect(ctrl.notice()?.code).toBe("storage-error");
    // Corrupted raw payload is preserved untouched on load.
    expect(host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY]).toBe(rawCorrupt);

    // Sending still works even after storage load error.
    ctrl.open();
    ctrl.setDraftText("works anyway");
    const res = await ctrl.sendNow();
    expect(res.ok).toBe(true);
    ctrl.dispose();

    // Unsupported version also reports storageError without crashing.
    const hostBadVer = createMockQuickInputHost({
      initialPanes: [createMockPane({ paneId: 1 })],
      initialStorage: {
        [QUICK_INPUT_STORAGE_KEY]: JSON.stringify({
          version: QUICK_INPUT_STORAGE_VERSION + 99,
        }),
      },
    });
    const ctrlBadVer = createQuickInputController(hostBadVer);
    await ctrlBadVer.enable();
    expect(ctrlBadVer.storageError()).not.toBeNull();
    ctrlBadVer.dispose();
  });

  test("sensitive persistence filter suppresses secrets and password-mode drafts from storage", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host, { sensitivePersistenceFilter: true });
    await ctrl.enable();
    ctrl.open();
    ctrl.setPinned(true);

    // Send various secrets; none may appear in persisted storage.
    const secrets = [
      "export OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
      "curl https://alice:s3cr3tPass@internal.example.com/api",
      "password=MySuperSecret123",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----",
    ];
    for (const s of secrets) {
      ctrl.setDraftText(s);
      const res = await ctrl.sendNow();
      expect(res.ok).toBe(true);
      expect(ctrl.notice()?.code).toBe("sensitive-not-persisted");
    }

    // Normal draft persists, sensitive draft does not.
    ctrl.setDraftText("token=ghp_1234567890abcdefghij123456");
    await ctrl.flushPersistence();

    const dumped = host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY] ?? "";
    expect(dumped).not.toContain("sk-proj-1234567890");
    expect(dumped).not.toContain("s3cr3tPass");
    expect(dumped).not.toContain("MySuperSecret123");
    expect(dumped).not.toContain("PRIVATE KEY");
    expect(dumped).not.toContain("ghp_1234567890");

    // Password-mode draft is never persisted even if it looks like plain text,
    // and neither enqueuing it nor sending it after unlock may leak it to storage.
    ctrl.setDraftText("");
    host.setPasswordInput(1, true);
    ctrl.setDraftText("plainlookingpassphrase");
    await ctrl.flushPersistence();
    const dumped2 = host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY] ?? "";
    expect(dumped2).not.toContain("plainlookingpassphrase");

    // Enqueue while password-locked -> omitted from persisted queues & history.
    const pwQueued = ctrl.enqueue();
    expect(pwQueued).not.toBeNull();
    await ctrl.flushPersistence();
    const dumped3 = host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY] ?? "";
    expect(dumped3).not.toContain("plainlookingpassphrase");

    // Type another draft while password-locked, unlock, then send via sendNow() -> omitted from persisted history.
    ctrl.setDraftText("unlockedthensentsecret");
    host.setPasswordInput(1, false);
    const pwSendRes = await ctrl.sendNow();
    expect(pwSendRes.ok).toBe(true);
    await ctrl.flushPersistence();
    const dumped4 = host.getStorageSnapshot()[QUICK_INPUT_STORAGE_KEY] ?? "";
    expect(dumped4).not.toContain("unlockedthensentsecret");

    ctrl.dispose();
  });

  test("exposes accurate command descriptors with live enabled predicates", async () => {
    const host = createMockQuickInputHost({ initialPanes: [createMockPane({ paneId: 1 })] });
    const ctrl = createQuickInputController(host);
    const descriptors = ctrl.getCommandDescriptors();

    const toggleCmd = descriptors.find((c) => c.id === "quickInput.toggle")!;
    expect(toggleCmd).toBeDefined();
    expect(toggleCmd.enabled()).toBe(false);

    await ctrl.enable();
    expect(toggleCmd.enabled()).toBe(true);
    toggleCmd.run();
    expect(ctrl.visible()).toBe(true);
    toggleCmd.run();
    expect(ctrl.visible()).toBe(false);

    ctrl.dispose();
  });
});
