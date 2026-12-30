// Comprehensive headless tests for OMG 1.0 Agent Inbox (`src/state/inbox.ts`
// and `src/workspace/InboxSidebar.tsx`): OMG 0.x lifecycle transitions, unread &
// attention accounting, auto-mark-read on focus, dismiss/clear, persistence &
// pruning, pointer-hold order stability, fuzzy filtering, relative timestamps,
// and Rex-inspired Left Sidebar UI rendering.
//
//   SHELL=/bin/zsh NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/inbox.test.tsx

import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import {
  bucketForState,
  clearDoneInbox,
  closeInbox,
  createInboxStore,
  defaultInboxStore,
  dismissInboxItem,
  effectivePaneState,
  filterInboxSections,
  formatInboxAge,
  holdInboxOrder,
  INBOX_STORAGE_KEY,
  inboxAttentionCount,
  inboxDoneCount,
  inboxFilter,
  inboxItems,
  inboxOpen,
  inboxSections,
  inboxUnreadCount,
  inboxUrgencyRank,
  jumpToInboxPane,
  markInboxRead,
  openInbox,
  setInboxFilter,
  setInboxOpen,
  shouldRecordAcknowledgment,
  shouldRecordActivityTransition,
  tabAggregateUrgencyRank,
  toggleInbox,
  waitsForUser,
  type InboxOrderGroup,
  type InboxStorageAdapter,
} from "../src/state/inbox";
import { defaultSettings, type Settings } from "../src/state/settings";
import type { Model, PaneEvent, PaneInfo, SessionInfo, Status, TabInfo } from "../src/nex/types";

function makePane(id: number, overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id,
    name: null,
    title: "zsh",
    cwd: "/Users/dev/project",
    program: "zsh",
    pid: 100 + id,
    cols: 120,
    rows: 36,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: true,
    context: { location: "Local", state: "Ready", generation: `gen-${id}` },
    program_status: null,
    ...overrides,
  };
}

function makeTab(id: number, paneIds: number[], overrides: Partial<TabInfo> = {}): TabInfo {
  const layout =
    paneIds.length <= 1
      ? { Pane: paneIds[0] ?? id }
      : { Split: { axis: "Horizontal" as const, children: paneIds.map((p) => [1, { Pane: p }] as [number, { Pane: number }]) } };
  return {
    id,
    name: null,
    layout,
    focused: paneIds[0] ?? id,
    zoomed: null,
    muted: false,
    floats: [],
    ...overrides,
  };
}

function makeSession(id: number, name: string, tabs: TabInfo[]): SessionInfo {
  return {
    id,
    name,
    tabs,
    active_tab: tabs[0]?.id ?? 0,
    created_at: 1000,
    last_active_at: 1000,
    hidden: [],
  };
}

function makeMemoryStorage(initial: Record<string, string> = {}): InboxStorageAdapter & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    async getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key]! : null;
    },
    async setItem(key: string, value: string) {
      data[key] = value;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure OMG 0.x Inbox semantics
// ---------------------------------------------------------------------------

test("OMG 0.x state rules: waitsForUser, urgency rank, and activity vs acknowledgment transitions", () => {
  expect(waitsForUser("Blocked")).toBe(true);
  expect(waitsForUser("Error")).toBe(true);
  expect(waitsForUser("Bell")).toBe(true);
  expect(waitsForUser("Done")).toBe(true);
  expect(waitsForUser("Working")).toBe(false);
  expect(waitsForUser("Idle")).toBe(false);
  expect(waitsForUser(null)).toBe(false);

  // Within-tab aggregation rank: Blocked < Error < Bell < Working < Done < Idle
  expect(tabAggregateUrgencyRank("Blocked")).toBeLessThan(tabAggregateUrgencyRank("Error"));
  expect(tabAggregateUrgencyRank("Error")).toBeLessThan(tabAggregateUrgencyRank("Bell"));
  expect(tabAggregateUrgencyRank("Bell")).toBeLessThan(tabAggregateUrgencyRank("Working"));
  expect(tabAggregateUrgencyRank("Working")).toBeLessThan(tabAggregateUrgencyRank("Done"));
  expect(tabAggregateUrgencyRank("Done")).toBeLessThan(tabAggregateUrgencyRank("Idle"));
  expect(inboxUrgencyRank("Blocked")).toBeLessThan(inboxUrgencyRank("Error"));
  expect(inboxUrgencyRank("Error")).toBeLessThan(inboxUrgencyRank("Bell"));
  expect(inboxUrgencyRank("Bell")).toBeLessThan(inboxUrgencyRank("Done"));
  expect(inboxUrgencyRank("Done")).toBeLessThan(inboxUrgencyRank("Working"));
  expect(inboxUrgencyRank("Working")).toBeLessThan(inboxUrgencyRank("Idle"));

  expect(bucketForState("Blocked")).toBe("attention");
  expect(bucketForState("Error")).toBe("attention");
  expect(bucketForState("Bell")).toBe("attention");
  expect(bucketForState("Working")).toBe("working");
  expect(bucketForState("Done")).toBe("done");

  // Only meaningful transitions into active/attention/done states bump recency.
  const all = ["Idle", "Working", "Blocked", "Error", "Bell", "Done"] as const;
  for (const prev of all) {
    expect(shouldRecordActivityTransition(prev, "Idle")).toBe(false);
    expect(shouldRecordActivityTransition(prev, null)).toBe(false);
    expect(shouldRecordActivityTransition(prev, prev)).toBe(false);
    for (const next of ["Working", "Blocked", "Error", "Bell", "Done"] as const) {
      expect(shouldRecordActivityTransition(prev, next)).toBe(prev !== next);
    }
  }

  // Only leaving waiting states back to Idle counts as acknowledgment.
  expect(shouldRecordAcknowledgment("Done", "Idle")).toBe(true);
  expect(shouldRecordAcknowledgment("Blocked", "Idle")).toBe(true);
  expect(shouldRecordAcknowledgment("Error", "Idle")).toBe(true);
  expect(shouldRecordAcknowledgment("Bell", "Idle")).toBe(true);
  expect(shouldRecordAcknowledgment("Working", "Idle")).toBe(false);
  expect(shouldRecordAcknowledgment("Idle", "Idle")).toBe(false);
  expect(shouldRecordAcknowledgment("Done", "Working")).toBe(false);
});

test("compact Rex-style relative timestamps format now, minutes, hours, and days", () => {
  const base = 1_700_000_000_000;
  expect(formatInboxAge(base, base)).toBe("now");
  expect(formatInboxAge(base - 45_000, base)).toBe("now");
  expect(formatInboxAge(base + 5_000, base)).toBe("now");
  expect(formatInboxAge(base - 60_000, base)).toBe("1m");
  expect(formatInboxAge(base - 8 * 60_000, base)).toBe("8m");
  expect(formatInboxAge(base - 59 * 60_000, base)).toBe("59m");
  expect(formatInboxAge(base - 2 * 3_600_000, base)).toBe("2h");
  expect(formatInboxAge(base - 22 * 3_600_000, base)).toBe("22h");
  expect(formatInboxAge(base - 24 * 3_600_000, base)).toBe("1d");
  expect(formatInboxAge(base - 50 * 3_600_000, base)).toBe("2d");
});

test("OMG 0.x pointer-hold order stability keeps surviving tab rows steady while hovered", () => {
  const displayed: InboxOrderGroup[] = [
    { id: "working", tabIds: [10, 11] },
    { id: "done", tabIds: [12, 13] },
  ];
  // Background update reorders Done (13 before 12), closes 11, adds attention 99 and new done 14 before 13.
  const fresh: InboxOrderGroup[] = [
    { id: "attention", tabIds: [99] },
    { id: "working", tabIds: [10] },
    { id: "done", tabIds: [14, 13, 12] },
  ];
  expect(holdInboxOrder(fresh, displayed)).toEqual([
    { id: "attention", tabIds: [99] },
    { id: "working", tabIds: [10] },
    { id: "done", tabIds: [12, 14, 13] },
  ]);
});

test("effectivePaneState respects OSC activity, SSH attention, progress, bell, exit code, and status toggles", () => {
  expect(effectivePaneState(makePane(1, { activity: "Working" }))).toBe("Working");
  expect(effectivePaneState(makePane(1, { activity: "Idle", progress: 42 }))).toBe("Working");
  expect(effectivePaneState(makePane(1, { activity: "Idle", bell: true }), { includeIdle: true })).toBe("Bell");
  expect(effectivePaneState(makePane(1, { activity: "Idle", bell: true }), { includeIdle: false })).toBe("Idle");
  expect(effectivePaneState(makePane(1, { context: { location: { Ssh: { host: "prod", session: "s" } }, state: "Attention", generation: "g" } }))).toBe("Blocked");
  expect(effectivePaneState(makePane(1, { exited: 1 }))).toBe("Error");
  expect(effectivePaneState(makePane(1, { exited: 0 }))).toBe("Idle");
  expect(effectivePaneState(makePane(1, { activity: "Idle" }), { nativeActivity: "Blocked" })).toBe("Blocked");
  expect(effectivePaneState(makePane(1, { activity: "Done" }), { statusEnabled: (k) => k !== "done" })).toBe("Idle");
});

// ---------------------------------------------------------------------------
// 2. Reactive InboxStore lifecycle, unread/attention, focus clear, dismiss & persistence
// ---------------------------------------------------------------------------

test("Working -> Done / Idle transitions capture Done history with preserved title and unread auto-clear on focus", () => {
  let clock = 1_700_000_000_000;
  const p1 = makePane(1, { program: "codex", title: "Audit agent bot", activity: "Working", activity_message: "Scanning files" });
  const p2 = makePane(2, { program: "agy", title: "Antigravity ~/code/omg", activity: "Working", program_status: { app: "antigravity", title: "Refactor inbox" } });
  const p3 = makePane(3, { program: "zsh", title: "zsh", activity: "Idle" });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(10, "solar-oasis", [makeTab(100, [1]), makeTab(101, [2]), makeTab(102, [3])])],
    panes: [p1, p2, p3],
  });
  const focusedSig = signal<number | null>(3);
  const seenCalls: number[] = [];

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: focusedSig,
    now: () => clock,
    onMarkSeen: (id) => seenCalls.push(id),
    storage: null,
  });

  store.sync();
  // Two Working items; plain idle shell pane 3 does not clutter inbox.
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["working", [1, 2]],
  ]);
  // Working items do not count as waiting for the user (OMG 0.x rule).
  expect(store.attentionCount()).toBe(0);
  expect(store.unreadCount()).toBe(0);

  // Pane 1 finishes via explicit Working -> Done while unfocused.
  clock += 8 * 60_000;
  modelSig.set({
    ...modelSig(),
    panes: [
      { ...p1, activity: "Done", activity_message: "Audit ready" },
      p2,
      p3,
    ],
  });
  store.sync();
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["working", [2]],
    ["done", [1]],
  ]);
  expect(store.attentionCount()).toBe(1);
  expect(store.unreadCount()).toBe(1);
  const done1 = store.items().find((i) => i.paneId === 1)!;
  expect(done1.unread).toBe(true);
  expect(done1.timestamp).toBe(clock);

  // Pane 2 finishes via Working -> Idle (agent exited back to shell prompt).
  // Inbox must capture it into Done and preserve its captured task title!
  clock += 2 * 60_000;
  const p2DoneAt = clock;
  modelSig.set({
    ...modelSig(),
    panes: [
      { ...p1, activity: "Done", activity_message: "Audit ready" },
      { ...p2, program: "zsh", title: "zsh", activity: "Idle", program_status: null },
      p3,
    ],
  });
  store.sync();
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["done", [2, 1]],
  ]);
  expect(store.attentionCount()).toBe(2);
  expect(store.unreadCount()).toBe(2);
  const done2 = store.items().find((i) => i.paneId === 2)!;
  expect(done2.title).toBe("Refactor inbox");
  expect(done2.unread).toBe(true);
  expect(done2.timestamp).toBe(p2DoneAt);

  // Focus pane 1 and simulate server `markSeen` dropping Done -> Idle:
  // Pane 1 clears unread & attention count, stamps acknowledgedAt WITHOUT
  // bumping lastActivityAt/completedAt, and STAYS visible in Done history!
  const beforeRecency = store.records().get(1)!.lastActivityAt;
  clock += 5 * 60_000;
  focusedSig.set(1);
  store.markRead(1);
  expect(seenCalls).toEqual([1]);
  modelSig.set({
    ...modelSig(),
    panes: [
      { ...p1, activity: "Idle", progress: null, activity_message: null },
      { ...p2, program: "zsh", title: "zsh", activity: "Idle", program_status: null },
      p3,
    ],
  });
  store.sync();
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["done", [2, 1]],
  ]);
  expect(store.attentionCount()).toBe(1);
  expect(store.unreadCount()).toBe(1);
  const rec1After = store.records().get(1)!;
  expect(rec1After.unread).toBe(false);
  expect(rec1After.lastActivityAt).toBe(beforeRecency);
  expect(rec1After.acknowledgedAt).toBe(clock);

  // Focus pane 2: auto-marks read on sync too.
  clock += 60_000;
  focusedSig.set(2);
  store.sync();
  expect(store.attentionCount()).toBe(0);
  expect(store.unreadCount()).toBe(0);
  expect(store.doneCount()).toBe(2);
});

test("Needs Attention priority, muted tab exclusion, PaneEvent handling, dismiss & re-activation", () => {
  let clock = 1_700_000_000_000;
  const pBlocked = makePane(1, { program: "claude", title: "Deploy staging", activity: "Blocked", activity_message: "Approve deploy?" });
  const pError = makePane(2, { program: "codex", title: "Build checks", activity: "Error", activity_message: "cargo check failed" });
  const pWorking = makePane(3, { program: "agy", title: "Sync repo", activity: "Working", progress: 64 });
  const pMuted = makePane(4, { program: "claude", title: "Muted blocker", activity: "Blocked" });
  const pShell = makePane(5, { program: "zsh", title: "tests", activity: "Idle" });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [
      makeSession(10, "deeproute", [
        makeTab(100, [1]),
        makeTab(101, [2]),
        makeTab(102, [3]),
        makeTab(103, [4], { muted: true }),
        makeTab(104, [5]),
      ]),
    ],
    panes: [pBlocked, pError, pWorking, pMuted, pShell],
  });
  const focusedSig = signal<number | null>(5);
  const listeners: Array<(e: PaneEvent) => void> = [];

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: focusedSig,
    onPaneEvent: (fn) => {
      listeners.push(fn);
      return () => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    now: () => clock,
    storage: null,
  });

  store.sync();
  // Needs Attention sorts Blocked before Error; muted tab still renders but doesn't trigger attention badge.
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["attention", [1, 4, 2]],
    ["working", [3]],
  ]);
  expect(store.attentionCount()).toBe(2); // pane 1 + pane 2 (excludes muted pane 4 & working pane 3)

  // Long commandFinished on shell pane 5 (unfocused): enters Done unread.
  clock += 30_000;
  focusedSig.set(3);
  store.handleEvent({ type: "commandFinished", pane: 5, code: 0, millis: 15_000 });
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["attention", [1, 4, 2]],
    ["working", [3]],
    ["done", [5]],
  ]);
  expect(store.attentionCount()).toBe(3);

  // Short commandFinished below threshold does not overwrite or create noise.
  store.handleEvent({ type: "commandFinished", pane: 5, code: 1, millis: 2_000 });
  expect(store.items().find((i) => i.paneId === 5)!.bucket).toBe("done");

  // Dismiss pane 5; it vanishes from Done.
  store.dismiss(5);
  expect(store.doneCount()).toBe(0);
  expect(store.attentionCount()).toBe(2);

  // Re-activating dismissed pane 5 (starts Working) brings it right back into Working!
  clock += 10_000;
  modelSig.set({
    ...modelSig(),
    panes: [pBlocked, pError, pWorking, pMuted, { ...pShell, activity: "Working", activity_message: "Running suite" }],
  });
  store.sync();
  expect(store.sections().find((s) => s.id === "working")!.items.map((i) => i.paneId)).toEqual([5, 3]);

  // OSC 9/777 notify event promotes idle pane into Needs Attention, and markRead settles idle Bell -> Done.
  clock += 10_000;
  modelSig.set({
    ...modelSig(),
    panes: [pBlocked, pError, pWorking, pMuted, { ...pShell, activity: "Idle" }],
  });
  store.sync();
  store.clearDone();
  expect(store.doneCount()).toBe(0);
  store.handleEvent({ type: "notify", pane: 5, title: "CI complete", body: "All 42 checks passed" });
  const notified = store.items().find((i) => i.paneId === 5)!;
  expect(notified.bucket).toBe("attention");
  expect(notified.title).toBe("CI complete");
  expect(notified.message).toBe("All 42 checks passed");
  store.markRead(5);
  expect(store.items().find((i) => i.paneId === 5)!.bucket).toBe("done");
  expect(store.items().find((i) => i.paneId === 5)!.unread).toBe(false);
});

test("single-host SSH omission hides redundant host prefix and restores it for multi-host / mixed inboxes", () => {
  const sshA = makePane(1, {
    program: "codex",
    title: "Latency check",
    activity: "Done",
    context: { location: { Ssh: { host: "cloud-1", session: "s1" } }, state: "Ready", generation: "g1" },
  });
  const sshA2 = makePane(2, {
    program: "agy",
    title: "PR review",
    activity: "Working",
    context: { location: { Ssh: { host: "cloud-1", session: "s2" } }, state: "Ready", generation: "g2" },
  });
  const sshB = makePane(3, {
    program: "claude",
    title: "DB migration",
    activity: "Done",
    context: { location: { Ssh: { host: "cloud-2", session: "s3" } }, state: "Ready", generation: "g3" },
  });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(1, "deeproute", [makeTab(10, [1]), makeTab(11, [2])])],
    panes: [sshA, sshA2],
  });
  const store = createInboxStore({ model: modelSig, focusedPaneId: () => null, storage: null });
  store.sync();
  // Single remote host across all inbox items: omit redundant host prefix (OMG 0.x `5014d4857`).
  expect(store.items().every((i) => i.subtitle === "deeproute")).toBe(true);

  // Add second distinct remote host -> host prefix appears cleanly (`host · session`).
  modelSig.set({
    version: 2,
    sessions: [
      makeSession(1, "deeproute", [makeTab(10, [1]), makeTab(11, [2])]),
      makeSession(2, "db", [makeTab(12, [3])]),
    ],
    panes: [sshA, sshA2, sshB],
  });
  store.sync();
  expect(store.items().find((i) => i.paneId === 1)!.subtitle).toBe("cloud-1 · deeproute");
  expect(store.items().find((i) => i.paneId === 3)!.subtitle).toBe("cloud-2 · db");
});

test("persistence hydrates across GUI restart for same server, rejects stale server, prunes closed panes, and caps at maxRecords", async () => {
  let clock = 1_700_000_000_000;
  const storage = makeMemoryStorage();
  const statusSig = signal<Pick<Status, "state" | "generation" | "server">>({
    state: "connected",
    generation: 1,
    server: {
      version: "1.0.0",
      protocol: 10,
      pid: 999,
      host_name: "mac",
      os: "macos",
      started_at: 42_000,
      address: "unix",
      default_shell: "/bin/zsh",
      clients: 1,
    },
  });

  // Create 5 panes, maxRecords = 3: Working + Blocked survive while oldest read Done gets evicted.
  const panes = [1, 2, 3, 4, 5].map((id) =>
    makePane(id, {
      program: "codex",
      title: `Task ${id}`,
      activity: id === 5 ? "Blocked" : id === 4 ? "Working" : "Done",
      activity_message: id === 4 ? "Private agent brief" : null,
    }),
  );
  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(1, "main", panes.map((p) => makeTab(100 + p.id, [p.id])))],
    panes,
  });

  const storeA = createInboxStore({
    model: modelSig,
    status: statusSig,
    focusedPaneId: () => 1, // Pane 1 is read Done (oldest read -> evicted first)
    storage,
    maxRecords: 3,
    persistDebounceMs: 0,
    now: () => clock,
  });
  storeA.sync();
  await storeA.flush();

  expect(storeA.records().size).toBe(3);
  expect(storeA.records().has(5)).toBe(true); // Blocked kept
  expect(storeA.records().has(4)).toBe(true); // Working kept
  expect(storage.data[INBOX_STORAGE_KEY]).toBeTruthy();
  // Privacy: ephemeral OSC activity messages are kept in memory, never written to Storage.
  expect(storage.data[INBOX_STORAGE_KEY]).not.toContain("Private agent brief");

  // Simulate GUI restart reconnecting to the SAME nexd (started_at: 42_000),
  // where pane 4 already dropped to Idle and pane 3 was closed.
  const restartedModel = signal<Model>({
    version: 2,
    sessions: [makeSession(1, "main", [makeTab(104, [4]), makeTab(105, [5])])],
    panes: [
      makePane(4, { program: "zsh", title: "zsh", activity: "Idle" }),
      makePane(5, { program: "codex", title: "Task 5", activity: "Blocked" }),
    ],
  });
  const receivedSig = signal(false);
  const storeB = createInboxStore({
    model: restartedModel,
    modelReceived: receivedSig,
    status: statusSig,
    focusedPaneId: () => null,
    storage,
    maxRecords: 3,
    now: () => clock + 60_000,
  });
  await storeB.load();
  // Before modelReceived, persisted records are held safely without premature pruning.
  expect(storeB.records().size).toBe(3);
  receivedSig.set(true);
  storeB.sync();
  // Closed pane pruned; pane 4 transitioned Working -> Done preserving "Task 4"!
  expect(storeB.records().has(4)).toBe(true);
  expect(storeB.items().find((i) => i.paneId === 4)!.bucket).toBe("done");
  expect(storeB.items().find((i) => i.paneId === 4)!.title).toBe("Task 4");

  // Reconnecting to a brand-new nexd instance (different started_at) discards stale records.
  const newServerStore = createInboxStore({
    model: signal<Model>({
      version: 1,
      sessions: [makeSession(1, "fresh", [makeTab(104, [4])])],
      panes: [makePane(4, { program: "zsh", title: "zsh", activity: "Idle" })],
    }),
    modelReceived: () => true,
    status: () => ({
      state: "connected",
      generation: 2,
      server: { ...statusSig().server!, started_at: 99_999 },
    }),
    focusedPaneId: () => null,
    storage,
  });
  await newServerStore.load();
  expect(newServerStore.items().length).toBe(0);
});

test("fuzzy filtering narrows sections by title, message, session name, and host", () => {
  const modelSig = signal<Model>({
    version: 1,
    sessions: [
      makeSession(1, "solar-oasis", [makeTab(10, [1])]),
      makeSession(2, "deeproute", [makeTab(11, [2])]),
    ],
    panes: [
      makePane(1, { program: "agy", title: "UI Polish Round 4", activity: "Working", activity_message: "Building Inbox" }),
      makePane(2, { program: "codex", title: "Audit agent bot", activity: "Done", activity_message: "Ready to review" }),
    ],
  });
  const store = createInboxStore({ model: modelSig, focusedPaneId: () => null, storage: null });
  store.sync();
  expect(store.items().length).toBe(2);

  store.setFilter("deeproute");
  expect(store.items().map((i) => i.paneId)).toEqual([2]);

  store.setFilter("Building");
  expect(store.items().map((i) => i.paneId)).toEqual([1]);

  store.setFilter("nonexistent-xyz");
  expect(store.sections()).toEqual([]);

  // Direct helper check preserves section structure.
  expect(filterInboxSections(store.allSections(), "audit").map((s) => s.id)).toEqual(["done"]);
});

test("Tab-level aggregation: multi-pane split tab produces 1 item, escalates on sibling block, jumps to urgent pane, marks read on any pane focus, and clears in 1 dismiss", () => {
  let clock = 1_700_000_000_000;
  // Tab 500 has 3 split panes: pane 1 (codex Working 43%), pane 2 (claude Done), pane 3 (zsh Idle).
  // Tab 501 is a separate focused shell tab so Tab 500 starts unfocused.
  const p1 = makePane(1, { program: "codex", title: "Build release", activity: "Working", progress: 43, activity_message: "Compiling crates" });
  const p2 = makePane(2, { program: "claude", title: "Lint sweep", activity: "Done", activity_message: "0 lint warnings" });
  const p3 = makePane(3, { program: "zsh", title: "zsh", activity: "Idle" });
  const pOther = makePane(9, { program: "zsh", title: "other", activity: "Idle" });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [
      makeSession(1, "workspace", [
        makeTab(500, [1, 2, 3], { name: "Release Split" }),
        makeTab(501, [9]),
      ]),
    ],
    panes: [p1, p2, p3, pOther],
  });
  const focusedSig = signal<number | null>(9);
  const jumped: Array<{ paneId: number; tabId: number }> = [];
  const seen: number[] = [];

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: focusedSig,
    now: () => clock,
    onMarkSeen: (id) => seen.push(id),
    onJumpToPane: (paneId, where) => jumped.push({ paneId, tabId: where.tab.id }),
    storage: null,
  });

  store.sync();
  // 3 panes inside Tab 500 -> EXACTLY 1 Inbox item (in Working, representing pane 1)!
  expect(store.items().length).toBe(1);
  const initial = store.items()[0]!;
  expect(initial.tabId).toBe(500);
  expect(initial.paneId).toBe(1);
  expect(initial.paneCount).toBe(3);
  expect(initial.activePaneCount).toBe(2);
  expect(initial.bucket).toBe("working");
  expect(initial.state).toBe("Working");
  expect(initial.progress).toBe(43);
  expect(initial.title).toBe("Release Split");
  expect(initial.dismissible).toBe(false);

  // Escalation: sibling pane 2 transitions to Blocked while pane 1 is still Working!
  // Still EXACTLY 1 Inbox item for Tab 500, now in Needs Attention targeting blocked pane 2.
  clock += 60_000;
  modelSig.set({
    ...modelSig(),
    panes: [
      p1,
      { ...p2, activity: "Blocked", activity_message: "Approve push to staging?" },
      p3,
      pOther,
    ],
  });
  store.sync();
  expect(store.items().length).toBe(1);
  const escalated = store.items()[0]!;
  expect(escalated.tabId).toBe(500);
  expect(escalated.paneId).toBe(2);
  expect(escalated.bucket).toBe("attention");
  expect(escalated.state).toBe("Blocked");
  expect(escalated.message).toBe("Approve push to staging?");
  expect(store.attentionCount()).toBe(1);

  // Clicking the tab's inbox entry (`jumpToTab(500)`) jumps straight to the BLOCKED pane (pane 2)!
  store.jumpToTab(500);
  expect(jumped).toEqual([{ paneId: 2, tabId: 500 }]);

  // Both panes finish (`Done`) while user is back on Tab 501 (unfocused).
  clock += 120_000;
  focusedSig.set(9);
  modelSig.set({
    ...modelSig(),
    panes: [
      { ...p1, activity: "Done", progress: null, activity_message: "Build succeeded" },
      { ...p2, activity: "Done", activity_message: "Staging deployed" },
      p3,
      pOther,
    ],
  });
  store.sync();
  expect(store.items().length).toBe(1);
  const bothDone = store.items()[0]!;
  expect(bothDone.tabId).toBe(500);
  expect(bothDone.bucket).toBe("done");
  expect(bothDone.unread).toBe(true);
  expect(bothDone.dismissible).toBe(true);
  expect(store.attentionCount()).toBe(1);

  // Focusing ANY pane in Tab 500 — even idle shell pane 3 — marks the entire tab read!
  clock += 30_000;
  focusedSig.set(3);
  store.sync();
  expect(store.items()[0]!.active).toBe(true);
  expect(store.items()[0]!.unread).toBe(false);
  expect(store.attentionCount()).toBe(0);

  // Single dismiss clears ALL Done records in Tab 500 at once (never exposing a second hidden Done pane)!
  store.dismissTab(500);
  expect(store.items().length).toBe(0);
  expect(store.doneCount()).toBe(0);

  // Later, pane 3 starts Working -> Tab 500 reappears cleanly in Working!
  clock += 60_000;
  focusedSig.set(9);
  modelSig.set({
    ...modelSig(),
    panes: [
      { ...p1, activity: "Idle", progress: null, activity_message: null },
      { ...p2, activity: "Idle", activity_message: null },
      { ...p3, activity: "Working", activity_message: "Running smoke test" },
      pOther,
    ],
  });
  store.sync();
  expect(store.items().length).toBe(1);
  expect(store.items()[0]!.tabId).toBe(500);
  expect(store.items()[0]!.paneId).toBe(3);
  expect(store.items()[0]!.bucket).toBe("working");
});

test("singleton inbox API exports toggle open state, filter, counts, and actions cleanly", () => {
  defaultInboxStore.reset();
  expect(inboxOpen()).toBe(false);
  expect(inboxAttentionCount()).toBe(0);
  expect(inboxUnreadCount()).toBe(0);
  expect(inboxDoneCount()).toBe(0);
  expect(inboxSections()).toEqual([]);
  expect(inboxItems()).toEqual([]);

  toggleInbox();
  expect(inboxOpen()).toBe(true);
  setInboxFilter("audit");
  expect(inboxFilter()).toBe("audit");

  // Closing inbox clears transient filter automatically.
  closeInbox();
  expect(inboxOpen()).toBe(false);
  expect(inboxFilter()).toBe("");

  openInbox();
  expect(inboxOpen()).toBe(true);
  setInboxOpen(false);
  expect(inboxOpen()).toBe(false);

  // Action helpers are safe no-ops on empty model.
  markInboxRead(999);
  dismissInboxItem(999);
  clearDoneInbox();
  jumpToInboxPane(999);
  expect(inboxSections()).toEqual([]);
});

// ---------------------------------------------------------------------------
// 3. Headless NSH UI tests for Rex-inspired `InboxSidebar.tsx`
// ---------------------------------------------------------------------------

const HARNESS_RELATIVE = "./inbox.harness.tsx";

test("Rex-inspired InboxSidebar renders 44px tab rows, split badge, non-truncating progress%, dots, hover dismiss without layout shift, and keeps Inbox open on click", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 520,
    colorScheme: "dark",
    storage: {
      "nex.settings.v1": JSON.stringify({
        ...defaultSettings,
        onboarded: true,
        animationStyle: "off",
      } satisfies Partial<Settings>),
    },
  });
  try {
    await app.waitFor("id:inbox-sidebar");
    // Starts cleanly headerless like Rex (no permanent filter chrome at rest).
    expect(app.count("id:inbox-filter")).toBe(0);

    // Three non-empty sections in exact priority order: Needs Attention -> Working -> Done.
    const yAttn = app.layout("id:inbox-section-attention")!.y;
    const yWork = app.layout("id:inbox-section-working")!.y;
    const yDone = app.layout("id:inbox-section-done")!.y;
    expect(yAttn).toBeLessThan(yWork);
    expect(yWork).toBeLessThan(yDone);

    // Row geometry matches 44px spec (keyed by tabId: 10, 11, 12, 13).
    // Tab 11 has 3 split panes (pane 2 Working, pane 21 Idle, pane 22 Done) -> renders as 1 row with quiet "3" split badge!
    expect(app.layout("id:inbox-row-10")!.height).toBe(44);
    expect(app.layout("id:inbox-row-11")!.height).toBe(44);
    expect(app.layout("id:inbox-row-12")!.height).toBe(44);
    expect(app.texts("id:inbox-panes-11")).toEqual(["3"]);
    expect(app.count("id:inbox-panes-10")).toBe(0);

    // Relative ages render compactly (`2m`, `6h`, `8m`, `2h`).
    expect(app.texts("id:inbox-age-10")).toEqual(["2m"]);
    expect(app.texts("id:inbox-age-11")).toEqual(["6h"]);
    expect(app.texts("id:inbox-age-12")).toEqual(["8m"]);
    expect(app.texts("id:inbox-age-13")).toEqual(["2h"]);

    // Working progress% renders in its dedicated right-aligned slot and NEVER truncates behind long messages (#71 fix).
    expect(app.texts("id:inbox-progress-11")).toEqual(["45%"]);
    expect(app.layout("id:inbox-progress-11")!.clipped).toBe(false);
    expect(app.texts("id:inbox-subtitle-11")[0]).not.toContain("45%");

    // Mixed local + remote shows `host · session` on SSH tab 13, clean session on local tab 12.
    expect(app.texts("id:inbox-subtitle-12")).toEqual(["solar-oasis"]);
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["cloud-1 · solar-oasis"]);

    // Status dots appear on Blocked (10), Working (11), and unread Done (12) — NOT on read Done (13).
    expect(app.count("id:inbox-dot-10")).toBe(1);
    expect(app.count("id:inbox-dot-11")).toBe(1);
    expect(app.count("id:inbox-dot-12")).toBe(1);
    expect(app.count("id:inbox-dot-13")).toBe(0);

    // Clicking Done tab row 12 jumps to pane 3, clears its unread dot, and keeps Inbox mode OPEN.
    await app.press("id:inbox-row-12");
    await app.waitUntil(() => app.count("id:inbox-dot-12") === 0);
    expect(app.shows("id:inbox-sidebar")).toBe(true);
    expect(app.texts("id:harness-state")[0]).toContain("open=true focused=3 jumped=3 attn=1 unread=1 done=2");

    // Hovering Done tab row 13 swaps age -> quiet `x` dismiss button with zero height/position shift.
    const row13Before = app.layout("id:inbox-row-13")!;
    await app.hover("id:inbox-row-13");
    await app.waitFor("id:inbox-dismiss-13");
    expect(app.count("id:inbox-age-13")).toBe(0);
    const row13Hover = app.layout("id:inbox-row-13")!;
    expect(row13Hover.height).toBe(row13Before.height);
    expect(row13Hover.y).toBe(row13Before.y);

    // Clicking dismiss removes tab row 13 without jumping focus to pane 4!
    await app.press("id:inbox-dismiss-13");
    await app.waitUntil(() => app.count("id:inbox-row-13") === 0);
    expect(app.texts("id:harness-state")[0]).toContain("focused=3 jumped=3");
    expect(app.texts("id:harness-state")[0]).toContain("done=1");

    // Hovering a Working row does NOT show a dismiss button.
    await app.hover("id:inbox-row-11");
    expect(app.count("id:inbox-dismiss-11")).toBe(0);
    expect(app.shows("id:inbox-age-11")).toBe(true);

    // Clicking Clear on Done header clears remaining Done rows while keeping Needs Attention & Working.
    await app.press("id:inbox-clear-done");
    await app.waitUntil(() => app.count("id:inbox-section-done") === 0);
    expect(app.shows("id:inbox-row-10")).toBe(true);
    expect(app.shows("id:inbox-row-11")).toBe(true);
  } finally {
    app.dispose();
  }
}, 45000);

test("InboxSidebar keyboard navigation (arrows, Enter, /, filter, Esc) and empty state work cleanly", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 520,
    colorScheme: "light",
    storage: {
      "nex.settings.v1": JSON.stringify({
        ...defaultSettings,
        onboarded: true,
        animationStyle: "off",
        interfaceStyle: "classic",
      } satisfies Partial<Settings>),
    },
  });
  try {
    await app.waitFor("id:inbox-sidebar");
    // Initial focus is on InboxSidebar (autoFocus). Focused tab starts at 11 (row index 1).
    // Arrow down moves cursor to tab 12; Enter jumps to pane 3 without closing Inbox.
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("focused=3 jumped=3"));
    expect(app.shows("id:inbox-sidebar")).toBe(true);

    // Arrow up twice moves cursor from tab 12 -> 11 -> 10; Enter jumps to pane 1.
    await app.keyboard.press("up");
    await app.keyboard.press("up");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("focused=1 jumped=3,1"));

    // Press `/` to open quiet inline filter, type query, verify filtering and empty-filter message.
    await app.keyboard.press("/");
    await app.waitFor("id:inbox-filter");
    await app.type("id:inbox-filter", "latency");
    await app.waitUntil(() => app.count("id:inbox-row-13") === 1 && app.count("id:inbox-row-10") === 0);
    await app.type("id:inbox-filter", "zzz");
    await app.waitFor("text:No matching inbox items");

    // First Esc clears query; second Esc closes filter bar; third Esc exits Inbox mode.
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.value("id:inbox-filter") === "" && app.count("id:inbox-row-10") === 1);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:inbox-filter") === 0);
    expect(app.shows("id:inbox-sidebar")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:inbox-closed");

    // Reopen and switch to empty inbox to verify calm 2-tier empty state.
    await app.press("id:btn-reopen");
    await app.waitFor("id:inbox-sidebar");
    await app.press("id:btn-empty");
    await app.waitFor("id:inbox-empty");
    expect(app.texts("id:inbox-empty-title")).toEqual(["No inbox activity"]);
    expect(app.texts("id:inbox-empty-subtitle")).toEqual([
      "Working, waiting, and recently finished tabs appear here.",
    ]);
  } finally {
    app.dispose();
  }
}, 45000);

test("InboxSidebar holds row order while pointer hovers the list and settles once pointer leaves", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 520,
    colorScheme: "dark",
    storage: {
      "nex.settings.v1": JSON.stringify({
        ...defaultSettings,
        onboarded: true,
        animationStyle: "off",
      } satisfies Partial<Settings>),
    },
  });
  try {
    await app.waitFor("id:inbox-row-12");
    // Initially tab 12 (8m) sits above tab 13 (2h).
    expect(app.layout("id:inbox-row-12")!.y).toBeLessThan(app.layout("id:inbox-row-13")!.y);

    // Hover over the list so pointer-hold engages, then trigger tab 13 becoming newest via keystroke
    // so the pointer never leaves inbox-list.
    await app.hover("id:inbox-row-12");
    await app.keyboard.press("ctrl+shift+b");
    await app.waitUntil(() => app.texts("id:inbox-age-13")[0] === "now");
    // Surviving rows stay stationary while hovered: tab 12 stays above tab 13.
    expect(app.layout("id:inbox-row-12")!.y).toBeLessThan(app.layout("id:inbox-row-13")!.y);

    // Move pointer out of inbox-list: held order releases and tab 13 settles above tab 12!
    await app.hover("id:harness-state");
    await app.waitUntil(() => app.layout("id:inbox-row-13")!.y < app.layout("id:inbox-row-12")!.y);
  } finally {
    app.dispose();
  }
}, 45000);
