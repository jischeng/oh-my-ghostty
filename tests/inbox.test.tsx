// Comprehensive headless tests for OMG 1.0 Agent Inbox (`src/state/inbox.ts`
// and `src/workspace/InboxSidebar.tsx`): OMG 0.x all-open-tabs visibility,
// lifecycle transitions, unread & attention accounting, auto-mark-read on focus,
// dismiss/clear back to Idle, grouping (status/group/host), sorting (updated/created),
// persistence & pruning, pointer-hold order stability, fuzzy filtering, relative
// timestamps, and Rex-inspired Left Sidebar UI rendering.
//
//   SHELL=/bin/zsh NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/inbox.test.tsx

import { homedir } from "os";
import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { mountPaneView } from "../src/extensions/pane";
import type { Groups } from "../src/extensions/tab-groups/model";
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
  INBOX_PREFS_STORAGE_KEY,
  INBOX_STORAGE_KEY,
  inboxAttentionCount,
  inboxDoneCount,
  inboxFilter,
  inboxGroupBy,
  inboxItems,
  inboxOpen,
  inboxSections,
  inboxSortBy,
  inboxUnreadCount,
  inboxUrgencyRank,
  jumpToInboxPane,
  markInboxRead,
  openInbox,
  setInboxFilter,
  setInboxGroupBy,
  setInboxOpen,
  setInboxSortBy,
  shouldRecordAcknowledgment,
  shouldRecordActivityTransition,
  tabAggregateUrgencyRank,
  toggleInbox,
  toggleInboxSortBy,
  waitsForUser,
  type InboxOrderGroup,
  type InboxStorageAdapter,
} from "../src/state/inbox";
import { defaultSettings, type Settings } from "../src/state/settings";
import type { ManagedSSHHost } from "../src/state/sshHosts";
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
  expect(bucketForState("Idle")).toBe("idle");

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
// 2. All-open-tabs visibility, grouping (status/group/host), sorting (updated/created)
// ---------------------------------------------------------------------------

test("duplicate inbox titles only use directory hints when they distinguish a row", () => {
  const panes = ["/work/left/app", "/work/right/app", "/tmp/app", "/tmp/app", "/unique"]
    .map((cwd, i) => makePane(i + 1, { cwd }));
  const tabs = panes.map(p => makeTab(100 - p.id, [p.id]));
  const model = signal<Model>({ version: 1, sessions: [makeSession(3, "dev", tabs)], panes });
  const store = createInboxStore({ model, focusedPaneId: () => null, storage: null });
  store.sync();
  const hints = () => tabs.map(tab => store.items().find(i => i.tabId === tab.id)?.titleHint);
  const expected = ["left", "right", undefined, undefined, undefined];
  expect(hints()).toEqual(expected);
  store.setSortBy("created");
  store.setGroupBy("host");
  expect(hints()).toEqual(expected);
  store.setFilter("Tab 4");
  expect(store.sections()).toEqual([]);
  store.setFilter("");
  // The remaining tab no longer needs a directory suffix.
  model.set({version: 2, sessions: [makeSession(3, "dev", tabs.slice(0, 1))], panes: panes.slice(0, 1)});
  store.sync();
  expect(store.items()[0]?.title).toBe("app");
  expect(store.items()[0]?.titleHint).toBe(undefined);
});

test("same-directory SSH tabs keep plain titles without persisting the location or presentation", async () => {
  const storage = makeMemoryStorage();
  const panes = [1, 2].map(id => makePane(id, {
    cwd: "/home/personal", title: "personal@cloud:~", program: "omgd",
    context: { location: { Ssh: {host: "cloud", session: "pty-" + id} }, state: "Ready", generation: "g" + id },
  }));
  const tabs = [makeTab(71, [1]), makeTab(42, [2])];
  const model = signal<Model>({version: 1, sessions: [makeSession(1, "work", tabs)], panes});
  const store = createInboxStore({model, focusedPaneId: () => 2, storage, persistDebounceMs: 0});
  store.sync();
  const item = (id: number) => store.items().find(i => i.tabId === id)!;
  expect(item(42).titleHint).toBe(undefined);
  expect(item(71).titleHint).toBe(undefined);
  expect(item(42).title).toBe(item(71).title);
  expect(item(42).subtitle).toBe("work");
  store.setSortBy("created");
  expect(item(42).titleHint).toBe(undefined);
  await store.flush();
  expect(storage.data[INBOX_STORAGE_KEY]).not.toContain("personal");
  expect(storage.data[INBOX_STORAGE_KEY]).not.toContain("Tab 2");
});

test("matching names across sessions keep user text and never gain a tab ID", () => {
  const model: Model = {
    version: 1,
    panes: [makePane(1), makePane(2)],
    sessions: [
      makeSession(1, "work", [makeTab(19, [1], { name: "Tab 1" })]),
      makeSession(2, "work", [makeTab(77, [2], { name: "Tab 1" })]),
    ],
  };
  const store = createInboxStore({ model: () => model, focusedPaneId: () => null, storage: null });
  store.sync();
  store.setFilter("Tab 1");
  expect(store.items().map(i => i.title)).toEqual(["Tab 1", "Tab 1"]);
  expect(store.items().every(i => i.titleHint == null)).toBe(true);
  store.setFilter("Tab #77");
  expect(store.items()).toEqual([]);
});

test("all open tabs appear in Inbox (Idle bucket for plain tabs) while attentionCount stays 0", () => {
  let clock = 1_700_000_000_000;
  const p1 = makePane(1, { program: "zsh", title: "Shell A", activity: "Idle" });
  const p2 = makePane(2, { program: "codex", title: "Codex idle", activity: "Idle" });
  const p3 = makePane(3, { program: "zsh", title: "Shell C", activity: "Idle" });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(10, "workspace", [makeTab(100, [1]), makeTab(101, [2]), makeTab(102, [3])])],
    panes: [p1, p2, p3],
  });
  const focusedSig = signal<number | null>(3);

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: focusedSig,
    now: () => clock,
    storage: null,
  });

  store.sync();
  // Every open tab is immediately visible under Idle in deterministic newest-created-first order.
  expect(store.sections().map((s) => [s.id, s.title, s.items.map((i) => i.tabId)])).toEqual([
    ["idle", "Idle", [102, 101, 100]],
  ]);
  // Plain idle tabs NEVER trigger the attention dot or unread count.
  expect(store.attentionCount()).toBe(0);
  expect(store.unreadCount()).toBe(0);
  expect(store.doneCount()).toBe(0);

  // Deterministic creation timestamps preserve natural startup order (100 < 101 < 102).
  const t100 = store.items().find((i) => i.tabId === 100)!;
  const t101 = store.items().find((i) => i.tabId === 101)!;
  const t102 = store.items().find((i) => i.tabId === 102)!;
  expect(t100.createdAt).toBeLessThan(t101.createdAt);
  expect(t101.createdAt).toBeLessThan(t102.createdAt);
  expect(t100.updatedAt).toBe(t100.createdAt);
  expect(t100.dismissible).toBe(false);

  // Switching focus to Idle tab 100 bumps its `updatedAt` without changing `createdAt`.
  clock += 5 * 60_000;
  focusedSig.set(1);
  store.sync();
  // Under `updated` sort, recently visited tab 100 rises to the top of Idle.
  expect(store.sections()[0]!.items.map((i) => i.tabId)).toEqual([100, 102, 101]);
  expect(store.items().find((i) => i.tabId === 100)!.updatedAt).toBe(clock);
  expect(store.items().find((i) => i.tabId === 100)!.createdAt).toBe(t100.createdAt);

  // Switching sort to `created` restores natural creation order and shows `createdAt` timestamps.
  store.setSortBy("created");
  expect(store.sections()[0]!.items.map((i) => i.tabId)).toEqual([102, 101, 100]);
  expect(store.items().find((i) => i.tabId === 100)!.timestamp).toBe(t100.createdAt);

  // Closing tab 101 prunes it cleanly from both sections and tabMeta.
  modelSig.set({
    version: 2,
    sessions: [makeSession(10, "workspace", [makeTab(100, [1]), makeTab(102, [3])])],
    panes: [p1, p3],
  });
  store.sync();
  expect(store.items().map((i) => i.tabId)).toEqual([102, 100]);
  expect(store.tabMeta().has(101)).toBe(false);
});

test("grouping by status / group / host and sorting by updated / created with Storage persistence", async () => {
  let clock = 1_700_000_000_000;
  const storage = makeMemoryStorage();

  // Tab 10: created earliest (at clock), local, Main, Idle -> later becomes Done at clock + 20m (newest updated!)
  // Tab 11: created at clock + 5m, SSH `cloud-prod`, Ship, Working
  // Tab 12: created at clock + 10m, local, Ship, Idle
  // Tab 13: created at clock + 15m, SSH `gpu-box`, Main, Blocked
  const p10 = makePane(10, { program: "zsh", title: "Alpha local", activity: "Idle" });
  const p11 = makePane(11, {
    program: "codex",
    title: "Beta remote build",
    activity: "Working",
    context: { location: { Ssh: { host: "cloud-prod", session: "s1" } }, state: "Ready", generation: "g11" },
  });
  const p12 = makePane(12, { program: "zsh", title: "Gamma ship shell", activity: "Idle" });
  const p13 = makePane(13, {
    program: "claude",
    title: "Delta gpu prompt",
    activity: "Blocked",
    context: { location: { Ssh: { host: "gpu-box", session: "s2" } }, state: "Ready", generation: "g13" },
  });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(1, "dev", [makeTab(10, [10])])],
    panes: [p10],
  });
  const groupsSig = signal<Pick<Groups, "groups" | "membership" | "active">>({
    groups: [
      { id: 0, name: "Main", icon: "home" },
      { id: 1, name: "Ship", icon: "rocket" },
      { id: 2, name: "Empty Group", icon: "star" },
    ],
    active: 0,
    membership: { 10: 0, 11: 1, 12: 1, 13: 0 },
  });
  const managedHostsSig = signal<ManagedSSHHost[]>([
    {
      host: "cloud-prod",
      label: "Cloud Prod",
      icon: "server",
      status: "ready",
      omgdRevision: "abc12345",
      lastError: null,
      addedAt: 1,
      lastCheckedAt: 1,
    },
  ]);

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: () => null,
    tabGroups: groupsSig,
    managedHosts: managedHostsSig,
    storage,
    persistDebounceMs: 0,
    now: () => clock,
  });

  // Stagger tab creations deterministically across real clock steps.
  const t10Created = clock;
  store.sync();

  clock += 5 * 60_000;
  const t11Created = clock;
  modelSig.set({
    version: 2,
    sessions: [makeSession(1, "dev", [makeTab(10, [10]), makeTab(11, [11])])],
    panes: [p10, p11],
  });
  store.sync();

  clock += 5 * 60_000;
  const t12Created = clock;
  modelSig.set({
    version: 3,
    sessions: [makeSession(1, "dev", [makeTab(10, [10]), makeTab(11, [11]), makeTab(12, [12])])],
    panes: [p10, p11, p12],
  });
  store.sync();

  clock += 5 * 60_000;
  const t13Created = clock;
  modelSig.set({
    version: 4,
    sessions: [makeSession(1, "dev", [makeTab(10, [10]), makeTab(11, [11]), makeTab(12, [12]), makeTab(13, [13])])],
    panes: [p10, p11, p12, p13],
  });
  store.sync();

  // Now tab 10 (earliest created!) finishes a run at clock + 20m -> newest updatedAt!
  clock += 5 * 60_000;
  const t10DoneAt = clock;
  modelSig.set({
    version: 5,
    sessions: modelSig().sessions,
    panes: [{ ...p10, activity: "Done", title: "Alpha finished" }, p11, p12, p13],
  });
  store.sync();

  // 1. Default `groupBy = "status"`, `sortBy = "updated"`:
  expect(store.groupBy()).toEqual(["status"]);
  expect(store.sortBy()).toBe("updated");
  expect(store.sections().map((s) => [s.id, s.title, s.items.map((i) => i.tabId)])).toEqual([
    ["attention", "Needs Attention", [13]],
    ["working", "Working", [11]],
    ["done", "Done", [10]],
    ["idle", "Idle", [12]],
  ]);
  expect(store.items().find((i) => i.tabId === 10)!.timestamp).toBe(t10DoneAt);

  // 2. Group by Tab Group (`"group"`), sorted by `"updated"`:
  // Empty Group (id 2) is omitted; Main has [10 (updated +20m), 13 (updated +15m)];
  // Ship has [12 (updated +10m), 11 (updated +5m)].
  store.setGroupBy("group");
  expect(store.sections().map((s) => [s.id, s.title, s.icon, s.items.map((i) => i.tabId)])).toEqual([
    ["group-0", "Main", { kind: "group", name: "home" }, [10, 13]],
    ["group-1", "Ship", { kind: "group", name: "rocket" }, [12, 11]],
  ]);

  // Switch sort to `"created"` while grouped by `"group"`:
  // Main flips to [13 (created +15m), 10 (created +0m)]; Ship stays [12 (+10m), 11 (+5m)].
  // Displayed timestamps switch cleanly to `createdAt`!
  store.setSortBy("created");
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.tabId)])).toEqual([
    ["group-0", [13, 10]],
    ["group-1", [12, 11]],
  ]);
  expect(store.items().find((i) => i.tabId === 10)!.timestamp).toBe(t10Created);
  expect(store.items().find((i) => i.tabId === 11)!.timestamp).toBe(t11Created);
  expect(store.items().find((i) => i.tabId === 12)!.timestamp).toBe(t12Created);
  expect(store.items().find((i) => i.tabId === 13)!.timestamp).toBe(t13Created);

  // 3. Group by Host (`"host"`): Local first (`This Mac`/`This Machine`),
  // then managed hosts (`Cloud Prod` with custom label & `server` icon),
  // then ephemeral SSH hosts (`gpu-box` with `cloud` icon).
  store.setGroupBy("host");
  // Under `sortBy === "created"`: local has [12 (+10m), 10 (+0m)].
  expect(store.sections().map((s) => [s.id, s.icon, s.items.map((i) => i.tabId)])).toEqual([
    ["host-local", { kind: "ui", name: "laptop" }, [12, 10]],
    ["host-cloud-prod", { kind: "ui", name: "server" }, [11]],
    ["host-gpu-box", { kind: "ui", name: "cloud" }, [13]],
  ]);
  expect(store.sections()[1]!.title).toBe("Cloud Prod");
  expect(store.sections()[2]!.title).toBe("gpu-box");
  // In host mode, row subtitles omit the redundant host prefix already in the section header.
  expect(store.items().find((i) => i.tabId === 11)!.subtitle).toBe("dev");

  // Switch back to `"updated"` under `"host"` -> local flips to [10 (+20m), 12 (+10m)]!
  store.toggleSortBy();
  expect(store.sortBy()).toBe("updated");
  expect(store.sections()[0]!.items.map((i) => i.tabId)).toEqual([10, 12]);
  expect(store.items().find((i) => i.tabId === 10)!.timestamp).toBe(t10DoneAt);

  // 4. Verify `nex.inbox.prefs.v1` and `nex.inbox.v1` (`tabs` timestamps) persist & hydrate!
  await store.flush();
  expect(JSON.parse(storage.data[INBOX_PREFS_STORAGE_KEY]!)).toEqual({
    groupBy: "host",
    sortBy: "updated",
  });

  const hydratedStore = createInboxStore({
    model: modelSig,
    focusedPaneId: () => null,
    tabGroups: groupsSig,
    managedHosts: managedHostsSig,
    storage,
    now: () => clock + 60_000,
  });
  await hydratedStore.load();
  expect(hydratedStore.groupBy()).toEqual(["host"]);
  expect(hydratedStore.sortBy()).toBe("updated");
  expect(hydratedStore.tabMeta().get(10)!.createdAt).toBe(t10Created);
  expect(hydratedStore.tabMeta().get(13)!.createdAt).toBe(t13Created);
});

test("Inbox restores any combination and flat mode without disturbing legacy preferences", async () => {
  const storage = makeMemoryStorage();
  const create = () => createInboxStore({
    model: () => ({ version: 1, sessions: [], panes: [] }),
    focusedPaneId: () => null,
    storage,
  });
  const first = create();
  first.setGroupBy(["host", "group", "status", "host"]);
  first.setSortBy("created");
  await first.flush();
  const second = create();
  await second.load();
  expect(second.groupBy()).toEqual(["status", "group", "host"]);
  expect(second.sortBy()).toBe("created");
  second.setGroupBy([]);
  await second.flush();
  const flat = create();
  await flat.load();
  expect(flat.groupBy()).toEqual([]);
  storage.data[INBOX_PREFS_STORAGE_KEY] = JSON.stringify({ groupBy: ["unknown"], sortBy: "created" });
  const invalid = create();
  await invalid.load();
  expect(invalid.groupBy()).toEqual(["status"]);
  expect(invalid.sortBy()).toBe("created");
});

test("Inbox clusters rows within each section in group and host order and never duplicates a tab", () => {
  const hosts = ["alpha", "cloud", "", "alpha", "", "cloud", "cloud"];
  const panes = hosts.map((host, index) => makePane(index + 1, {
    context: { location: host ? { Ssh: { host, session: "work" } } : "Local", state: "Ready", generation: "g" },
    last_output_ms: (index + 1) * 60_000,
  }));
  const model = { version: 1, panes, sessions: [makeSession(1, "dev", panes.map(p => makeTab(p.id, [p.id])))] };
  const store = createInboxStore({
    model: () => model,
    focusedPaneId: () => null,
    tabGroups: () => ({
      groups: [{ id: 0, name: "Main" }, { id: 1, name: "Ship" }],
      membership: { 1: 1, 2: 0, 3: 1, 4: 0, 5: 0, 6: 1, 7: 0 },
      active: 0,
    }),
    managedHosts: () => [{
      host: "cloud", label: "Prod 99", icon: "server", status: "ready",
      omgdRevision: null, lastError: null, addedAt: 0, lastCheckedAt: 0,
    }],
    storage: null,
    now: () => 1_700_000_000_000,
  });
  store.sync();
  const ids = () => store.items().map(i => i.tabId);
  const counts = () => [store.attentionCount(), store.unreadCount(), store.doneCount()];
  const initial = counts();
  store.setGroupBy(["host", "status", "group"]);
  expect(store.sections().map(s => s.id)).toEqual(["idle"]);
  expect(ids()).toEqual([5, 2, 7, 4, 3, 6, 1]);
  expect(store.items()[1]!.hostLabel).toBe("Prod 99");
  store.setFilter("dev");
  expect(ids()).toEqual([5, 2, 7, 4, 3, 6, 1]);
  store.setFilter("Prod 99");
  expect(ids()).toEqual([2, 7, 6]);
  store.setFilter("");
  // Order follows the toolbar, even when Host was clicked first.
  for (const pair of [["host", "group"], ["group", "host"]] as const) {
    store.setGroupBy(pair);
    expect(store.groupBy()).toEqual(["group", "host"]);
    expect(store.sections().map(s => s.items.map(i => i.tabId))).toEqual([[5, 2, 7, 4], [3, 6, 1]]);
  }
  store.setGroupBy(["status", "host"]);
  expect(ids()).toEqual([3, 5, 2, 6, 7, 1, 4]);
  store.setGroupBy(["group", "status"]);
  expect(ids()).toEqual([2, 4, 5, 7, 1, 3, 6]);
  store.setGroupBy([]);
  expect(ids()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(counts()).toEqual(initial);
});

test("Inbox host sections distinguish a remote local alias and case-sensitive SSH users", () => {
  const panes = ["", "local", "Dev@box", "dev@box", "Dev@BOX"].map((host, index) => makePane(index + 1, {
    context: { location: host ? { Ssh: { host, session: "work" } } : "Local", state: "Ready", generation: "g" },
  }));
  const model = { version: 1, panes, sessions: [makeSession(1, "dev", panes.map(p => makeTab(p.id, [p.id])))] };
  const store = createInboxStore({ model: () => model, focusedPaneId: () => null, storage: null, initialGroupBy: "host" });
  store.sync();
  expect(new Set(store.sections().map(s => s.id)).size).toBe(4);
  expect(store.sections()[0]!.id).toBe("host-local");
  expect(store.sections()[0]!.items.map(i => i.tabId)).toEqual([1]);
  expect(store.sections().find(s => s.items.length > 1)!.items.map(i => i.tabId).sort()).toEqual([3, 5]);
});

// ---------------------------------------------------------------------------
// 3. Reactive InboxStore lifecycle, unread/attention, focus clear, dismiss & persistence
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
  // Two Working items + plain idle shell pane 3 in Idle bucket.
  expect(store.sections().map((s) => [s.id, s.items.map((i) => i.paneId)])).toEqual([
    ["working", [1, 2]],
    ["idle", [3]],
  ]);
  // Working & Idle items do not count as waiting for the user (OMG 0.x rule).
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
    ["idle", [3]],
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
    ["idle", [3]],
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
    ["idle", [3]],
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

test("Needs Attention priority, muted tab exclusion, PaneEvent handling, dismiss back to Idle & re-activation", () => {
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
    ["idle", [5]],
  ]);
  expect(store.attentionCount()).toBe(2); // pane 1 + pane 2 (excludes muted pane 4, working pane 3, idle pane 5)

  // Long commandFinished on shell pane 5 (unfocused): moves from Idle -> Done unread.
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

  // Dismiss pane 5: resets Done status back to Idle while keeping the live open tab accessible!
  store.dismiss(5);
  expect(store.doneCount()).toBe(0);
  expect(store.attentionCount()).toBe(2);
  expect(store.items().find((i) => i.paneId === 5)!.bucket).toBe("idle");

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
  expect(store.items().find((i) => i.paneId === 5)!.bucket).toBe("idle");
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

  // Reconnecting to a brand-new nexd instance (different started_at) discards stale records
  // while still displaying the fresh live tab in Idle with its live title.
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
  expect(newServerStore.records().size).toBe(0);
  expect(newServerStore.doneCount()).toBe(0);
  expect(newServerStore.items().length).toBe(1);
  expect(newServerStore.items()[0]!.bucket).toBe("idle");
  expect(newServerStore.items()[0]!.title).not.toBe("Task 4");
});

test("fuzzy filtering narrows sections by title, message, session name, group, and host", () => {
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
  const groupsSig = signal<Pick<Groups, "groups" | "membership" | "active">>({
    groups: [
      { id: 0, name: "Main", icon: "home" },
      { id: 1, name: "DeployOps", icon: "rocket" },
    ],
    active: 0,
    membership: { 10: 0, 11: 1 },
  });
  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: () => null,
    tabGroups: groupsSig,
    storage: null,
  });
  store.sync();
  expect(store.items().length).toBe(2);

  store.setFilter("deeproute");
  expect(store.items().map((i) => i.paneId)).toEqual([2]);

  store.setFilter("DeployOps");
  expect(store.items().map((i) => i.paneId)).toEqual([2]);

  store.setFilter("Building");
  expect(store.items().map((i) => i.paneId)).toEqual([1]);

  store.setFilter("nonexistent-xyz");
  expect(store.sections()).toEqual([]);

  // Direct helper check preserves section structure.
  expect(filterInboxSections(store.allSections(), "audit").map((s) => s.id)).toEqual(["done"]);
});

test("Tab-level aggregation: multi-pane split tab produces 1 item, escalates on sibling block, jumps to urgent pane, marks read on any pane focus, and resets to Idle in 1 dismiss", () => {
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
  // 2 open tabs -> EXACTLY 2 Inbox items: Tab 500 (Working, representing pane 1) + Tab 501 (Idle, pane 9)!
  expect(store.items().length).toBe(2);
  const initial = store.items().find((i) => i.tabId === 500)!;
  expect(initial.tabId).toBe(500);
  expect(initial.paneId).toBe(1);
  expect(initial.paneCount).toBe(3);
  expect(initial.activePaneCount).toBe(2);
  expect(initial.bucket).toBe("working");
  expect(initial.state).toBe("Working");
  expect(initial.progress).toBe(43);
  expect(initial.title).toBe("Release Split");
  expect(initial.dismissible).toBe(false);
  expect(store.items().find((i) => i.tabId === 501)!.bucket).toBe("idle");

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
  expect(store.items().filter((i) => i.tabId === 500).length).toBe(1);
  const escalated = store.items().find((i) => i.tabId === 500)!;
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
  const bothDone = store.items().find((i) => i.tabId === 500)!;
  expect(bothDone.bucket).toBe("done");
  expect(bothDone.unread).toBe(true);
  expect(bothDone.dismissible).toBe(true);
  expect(store.attentionCount()).toBe(1);

  // Focusing ANY pane in Tab 500 — even idle shell pane 3 — marks the entire tab read!
  clock += 30_000;
  focusedSig.set(3);
  store.sync();
  const read500 = store.items().find((i) => i.tabId === 500)!;
  expect(read500.active).toBe(true);
  expect(read500.unread).toBe(false);
  expect(store.attentionCount()).toBe(0);

  // Single dismiss clears ALL Done records in Tab 500 at once and resets it smoothly to Idle!
  store.dismissTab(500);
  expect(store.doneCount()).toBe(0);
  expect(store.items().find((i) => i.tabId === 500)!.bucket).toBe("idle");
  expect(store.items().find((i) => i.tabId === 500)!.paneCount).toBe(3);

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
  const working500 = store.items().find((i) => i.tabId === 500)!;
  expect(working500.paneId).toBe(3);
  expect(working500.bucket).toBe("working");
});

test("singleton inbox API exports toggle open state, filter, groupBy, sortBy, counts, and actions cleanly", () => {
  defaultInboxStore.reset();
  expect(inboxOpen()).toBe(false);
  expect(inboxGroupBy()).toEqual(["status"]);
  expect(inboxSortBy()).toBe("updated");
  expect(inboxAttentionCount()).toBe(0);
  expect(inboxUnreadCount()).toBe(0);
  expect(inboxDoneCount()).toBe(0);
  expect(inboxSections()).toEqual([]);
  expect(inboxItems()).toEqual([]);

  setInboxGroupBy("group");
  expect(inboxGroupBy()).toEqual(["group"]);
  setInboxGroupBy("host");
  expect(inboxGroupBy()).toEqual(["host"]);
  setInboxSortBy("created");
  expect(inboxSortBy()).toBe("created");
  toggleInboxSortBy();
  expect(inboxSortBy()).toBe("updated");
  defaultInboxStore.reset();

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

test("local shell and managed remote (omgd) Inbox titles match workspace tab titles while preserving explicit titles", () => {
  const localHome = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  const remoteCtx = (host = "cloud", state: PaneInfo["context"]["state"] = "Ready"): PaneInfo["context"] => ({
    location: { Ssh: { host, session: "sess-1" } },
    state,
    generation: "ssh-1",
  });

  const panes: PaneInfo[] = [
    // Local idle shell (`zsh`, `title: "zsh"`) -> folder name, never `"zsh — oh-my-ghostty-nex"`.
    makePane(1, {
      program: "zsh",
      title: "zsh",
      cwd: "/Users/dev/code/oh-my-ghostty-nex",
      activity: "Idle",
    }),
    // Local idle shell at `$HOME` -> `"~"`.
    makePane(2, {
      program: "zsh",
      title: "zsh",
      cwd: localHome,
      activity: "Idle",
    }),
    // Local idle shell with prompt / Oh-my-zsh truncated title -> folder name.
    makePane(3, {
      program: "-bash",
      title: "peng@mac:~/code/oh-my-ghostty-nex",
      cwd: "/Users/dev/code/oh-my-ghostty-nex",
      activity: "Idle",
    }),
    // Managed remote `omgd` at home (`title: "omgd"`) -> `"~"`, never `"cloud · ~"`.
    makePane(4, {
      program: "omgd",
      title: "omgd",
      cwd: "/home/chengjisheng",
      activity: "Idle",
      context: remoteCtx("cloud"),
    }),
    // Managed remote `omgd` with user@host prompt title -> `"~"`, never `"chengjisheng@cloud: ~"`.
    makePane(5, {
      program: "omgd",
      title: "chengjisheng@cloud: ~",
      cwd: "/home/chengjisheng",
      activity: "Idle",
      context: remoteCtx("cloud"),
    }),
    // Managed remote `omgd` with Oh-my-zsh truncated title -> full folder name `"oh-my-ghostty-nex"`.
    makePane(6, {
      program: "omgd",
      title: "..ghostty-nex",
      cwd: "/home/chengjisheng/oh-my-ghostty-nex",
      activity: "Idle",
      context: remoteCtx("cloud"),
    }),
    // Managed remote `omgd` running codex via OSC 7501 app without title -> `"Codex"`, never `"Codex · cloud · ~/..."`.
    makePane(7, {
      program: "omgd",
      title: "omgd",
      cwd: "/home/chengjisheng/oh-my-ghostty-nex",
      activity: "Working",
      program_status: { app: "codex", title: "" },
      context: remoteCtx("cloud"),
    }),
    // Explicit remote & local titles stay intact (OSC title, program_status.title, custom tab name).
    makePane(8, {
      program: "omgd",
      title: "✳ Claude Code",
      cwd: "/home/chengjisheng/oh-my-ghostty-nex",
      activity: "Working",
      context: remoteCtx("cloud"),
    }),
    makePane(9, {
      program: "omgd",
      title: "Approve release tag",
      cwd: "/home/chengjisheng/oh-my-ghostty-nex",
      activity: "Blocked",
      context: remoteCtx("cloud"),
    }),
    makePane(10, {
      program: "omgd",
      title: "omgd",
      cwd: "/home/chengjisheng/oh-my-ghostty-nex",
      activity: "Working",
      program_status: { app: "codex", title: "UI Polish Round 6" },
      context: remoteCtx("cloud"),
    }),
    makePane(11, {
      program: "omgd",
      title: "chengjisheng@cloud: ~",
      cwd: "/home/chengjisheng",
      activity: "Idle",
      context: remoteCtx("cloud"),
    }),
    // Offline managed remote surfaces connection detail cleanly.
    makePane(12, {
      program: "omgd",
      title: "omgd",
      cwd: "",
      activity: "Idle",
      context: remoteCtx("cloud", "Attention"),
    }),
  ];

  const modelSig = signal<Model>({
    version: 1,
    sessions: [
      makeSession(1, "local-dev", [makeTab(101, [1]), makeTab(102, [2]), makeTab(103, [3])]),
      makeSession(2, "cloud-dev", [
        makeTab(104, [4]),
        makeTab(105, [5]),
        makeTab(106, [6]),
        makeTab(107, [7]),
        makeTab(108, [8]),
        makeTab(109, [9]),
        makeTab(110, [10]),
        makeTab(111, [11], { name: "Custom Cloud Tab" }),
        makeTab(112, [12]),
      ]),
    ],
    panes,
  });

  const store = createInboxStore({ model: modelSig, focusedPaneId: () => null, storage: null });
  store.sync();

  const titleOf = (tabId: number) => store.items().find((i) => i.tabId === tabId)!.title;
  expect(titleOf(101)).toBe("oh-my-ghostty-nex");
  expect(titleOf(102)).toBe("~");
  expect(titleOf(103)).toBe("oh-my-ghostty-nex");
  expect(titleOf(104)).toBe("~");
  expect(titleOf(105)).toBe("~");
  expect(titleOf(106)).toBe("oh-my-ghostty-nex");
  expect(titleOf(107)).toBe("Codex");
  expect(titleOf(108)).toBe("✳ Claude Code");
  expect(titleOf(109)).toBe("Approve release tag");
  expect(titleOf(110)).toBe("UI Polish Round 6");
  expect(titleOf(111)).toBe("Custom Cloud Tab");
  expect(titleOf(112)).toBe("cloud · Authentication required");
});

test("remote agent exit back to remote shell preserves Done titleSnapshot and never clobbers it with prompt titles", () => {
  let clock = 1_700_000_000_000;
  const remoteCtx: PaneInfo["context"] = {
    location: { Ssh: { host: "cloud", session: "sess-1" } },
    state: "Ready",
    generation: "ssh-1",
  };

  const pAgent = makePane(20, {
    program: "omgd",
    title: "omgd",
    cwd: "/home/chengjisheng/oh-my-ghostty-nex",
    activity: "Working",
    program_status: { app: "codex", title: "Audit inbox" },
    context: remoteCtx,
  });
  const pOther = makePane(21, { program: "zsh", title: "zsh", cwd: "/Users/dev/oh-my-ghostty-nex", activity: "Idle" });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [
      makeSession(1, "cloud-dev", [makeTab(200, [20])]),
      makeSession(2, "local", [makeTab(201, [21])]),
    ],
    panes: [pAgent, pOther],
  });
  const focusedSig = signal<number | null>(21);

  const store = createInboxStore({
    model: modelSig,
    focusedPaneId: focusedSig,
    now: () => clock,
    storage: null,
  });

  store.sync();
  expect(store.items().find((i) => i.tabId === 200)).toMatchObject({
    bucket: "working",
    title: "Audit inbox",
  });

  // Remote agent exits back to remote shell prompt (`chengjisheng@cloud: ~/oh-my-ghostty-nex`).
  clock += 3 * 60_000;
  modelSig.set({
    ...modelSig(),
    version: 2,
    panes: [
      {
        ...pAgent,
        program: "omgd",
        title: "chengjisheng@cloud: ~/oh-my-ghostty-nex",
        activity: "Idle",
        program_status: null,
      },
      pOther,
    ],
  });
  store.sync();
  expect(store.items().find((i) => i.tabId === 200)).toMatchObject({
    bucket: "done",
    title: "Audit inbox",
    unread: true,
  });

  // Subsequent remote shell prompt / wrapper title updates while Idle never clobber Done snapshot.
  for (const shellTitle of ["omgd", "chengjisheng@cloud: ~", "..ghostty-nex", "zsh"]) {
    clock += 30_000;
    modelSig.set({
      ...modelSig(),
      version: modelSig().version + 1,
      panes: [
        {
          ...pAgent,
          program: "omgd",
          title: shellTitle,
          cwd: shellTitle === "chengjisheng@cloud: ~" ? "/home/chengjisheng" : "/home/chengjisheng/oh-my-ghostty-nex",
          activity: "Idle",
          program_status: null,
        },
        pOther,
      ],
    });
    store.sync();
    expect(store.items().find((i) => i.tabId === 200)).toMatchObject({
      bucket: "done",
      title: "Audit inbox",
    });
  }

  // Dismissing Done resets tab 200 to Idle showing clean folder title, and a new Working run starts fresh.
  store.dismissTab(200);
  expect(store.items().find((i) => i.tabId === 200)).toMatchObject({
    bucket: "idle",
    title: "oh-my-ghostty-nex",
  });

  clock += 60_000;
  modelSig.set({
    ...modelSig(),
    version: modelSig().version + 1,
    panes: [
      {
        ...pAgent,
        program: "omgd",
        title: "omgd",
        activity: "Working",
        program_status: { app: "codex", title: "" },
      },
      pOther,
    ],
  });
  store.sync();
  expect(store.items().find((i) => i.tabId === 200)).toMatchObject({
    bucket: "working",
    title: "Codex",
  });
});

test("remote empty-session subtitle fallback uses shortRemotePath instead of local baseName", () => {
  const remoteCtx: PaneInfo["context"] = {
    location: { Ssh: { host: "cloud", session: "sess-1" } },
    state: "Ready",
    generation: "ssh-1",
  };
  const pHome = makePane(30, {
    program: "omgd",
    title: "omgd",
    cwd: "/home/chengjisheng",
    activity: "Idle",
    context: remoteCtx,
  });
  const pRepo = makePane(31, {
    program: "omgd",
    title: "chengjisheng@cloud: ~/oh-my-ghostty-nex",
    cwd: "/home/chengjisheng/oh-my-ghostty-nex",
    activity: "Idle",
    context: remoteCtx,
  });
  const pNoCwd = makePane(32, {
    program: "omgd",
    title: "omgd",
    cwd: "",
    activity: "Idle",
    context: remoteCtx,
  });

  const modelSig = signal<Model>({
    version: 1,
    sessions: [makeSession(1, "", [makeTab(300, [30]), makeTab(301, [31]), makeTab(302, [32])])],
    panes: [pHome, pRepo, pNoCwd],
  });

  const store = createInboxStore({ model: modelSig, focusedPaneId: () => null, storage: null });
  store.sync();

  // Single remote host (includeRemoteHost = false) with empty session name:
  // uses shortRemotePath (never local baseName -> "chengjisheng").
  expect(store.items().find((i) => i.tabId === 300)!.subtitle).toBe("~");
  expect(store.items().find((i) => i.tabId === 301)!.subtitle).toBe("~/oh-my-ghostty-nex");
  expect(store.items().find((i) => i.tabId === 302)!.subtitle).toBe("cloud");

  // Same behavior holds in Host grouping view.
  store.setGroupBy("host");
  expect(store.items().find((i) => i.tabId === 300)!.subtitle).toBe("~");
  expect(store.items().find((i) => i.tabId === 301)!.subtitle).toBe("~/oh-my-ghostty-nex");
  expect(store.items().find((i) => i.tabId === 302)!.subtitle).toBe("cloud");
});

// ---------------------------------------------------------------------------
// 4. Headless NSH UI tests for Rex-inspired `InboxSidebar.tsx`
// ---------------------------------------------------------------------------

const HARNESS_RELATIVE = "./inbox.harness.tsx";
// Assertions below exercise English menu labels and relative timestamps,
// independently of the language of the AppKit or GTK host.
const inboxStorage = (overrides: Partial<Settings> = {}) => ({
  "nex.settings.v1": JSON.stringify({
    ...defaultSettings, language: "en", onboarded: true, animationStyle: "off", ...overrides,
  } satisfies Partial<Settings>),
});

test("Rex-inspired InboxSidebar renders compact header, all-open-tabs Idle bucket, 44px tab rows, split badge, non-truncating progress%, dots, and dismiss-to-Idle without layout shift", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 560,
    colorScheme: "dark",
    storage: inboxStorage(),
  });
  try {
    await app.waitFor("id:inbox-sidebar");
    // Status is the unselected default. The two alternate views share the capsule.
    expect(app.count("id:inbox-filter")).toBe(0);
    expect(app.layout("id:inbox-header")!.height).toBe(32);
    expect(app.layout("id:inbox-group")!.height).toBe(24);
    expect(app.count("id:inbox-group-status")).toBe(0);
    expect(app.layout("id:inbox-group-group")!.height).toBe(20);
    expect(app.layout("id:inbox-group-host")!.height).toBe(20);
    expect(app.texts("id:inbox-group")).toEqual(["GroupHost"]);
    expect(app.texts("id:inbox-sort-toggle")).toEqual([""]);
    expect(app.accessibility("id:inbox-group-group")?.pressed).toBe("false");
    expect(app.accessibility("id:inbox-group-host")?.pressed).toBe("false");
    expect(app.accessibility("id:inbox-sort-toggle")?.label).toBe("Sort by Updated");
    expect(app.layout("id:inbox-sort-toggle")!.clipped).toBe(false);

    // Four non-empty sections in exact priority order: Needs Attention -> Working -> Done -> Idle.
    const yAttn = app.layout("id:inbox-section-attention")!.y;
    const yWork = app.layout("id:inbox-section-working")!.y;
    const yDone = app.layout("id:inbox-section-done")!.y;
    const yIdle = app.layout("id:inbox-section-idle")!.y;
    expect(yAttn).toBeLessThan(yWork);
    expect(yWork).toBeLessThan(yDone);
    expect(yDone).toBeLessThan(yIdle);

    // Plain idle tab 14 appears in Idle bucket with no dot and does not inflate attentionCount.
    expect(app.shows("id:inbox-row-14")).toBe(true);
    expect(app.count("id:inbox-dot-14")).toBe(0);
    expect(app.texts("id:inbox-age-14")).toEqual(["45m"]);
    expect(app.texts("id:inbox-idle-count")).toEqual(["1"]);

    // Row geometry matches 44px spec (keyed by tabId: 10, 11, 12, 13, 14).
    // Tab 11 has 3 split panes (pane 2 Working, pane 21 Idle, pane 22 Done) -> renders as 1 row with quiet "3" split badge!
    expect(app.layout("id:inbox-row-10")!.height).toBe(44);
    expect(app.layout("id:inbox-row-11")!.height).toBe(44);
    expect(app.layout("id:inbox-row-12")!.height).toBe(44);
    expect(app.layout("id:inbox-row-14")!.height).toBe(44);
    expect(app.texts("id:inbox-panes-11")).toEqual(["3"]);
    expect(app.count("id:inbox-panes-10")).toBe(0);

    // Relative ages render compactly (`2m`, `6h`, `8m`, `2h`, `45m`).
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

    // Status dots appear on Blocked (10), Working (11), and unread Done (12) — NOT on read Done (13) or Idle (14).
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

    // Clicking dismiss resets tab row 13 from Done back to Idle without jumping focus to pane 4!
    await app.press("id:inbox-dismiss-13");
    await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("done=1"));
    expect(app.texts("id:harness-state")[0]).toContain("focused=3 jumped=3");
    expect(app.shows("id:inbox-row-13")).toBe(true);
    expect(app.texts("id:inbox-idle-count")).toEqual(["2"]);

    // Hovering a Working row or an Idle row does NOT show a dismiss button.
    await app.hover("id:inbox-row-11");
    expect(app.count("id:inbox-dismiss-11")).toBe(0);
    expect(app.shows("id:inbox-age-11")).toBe(true);

    // Clicking Clear on Done header moves remaining Done rows back to Idle while keeping Needs Attention & Working.
    await app.press("id:inbox-clear-done");
    await app.waitUntil(() => app.count("id:inbox-section-done") === 0);
    expect(app.shows("id:inbox-row-10")).toBe(true);
    expect(app.shows("id:inbox-row-11")).toBe(true);
    expect(app.shows("id:inbox-row-12")).toBe(true);
    expect(app.texts("id:inbox-idle-count")).toEqual(["3"]);
  } finally {
    app.dispose();
  }
}, 45000);

test("Inbox shows matching shell and manual titles verbatim even after sorting", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 670, height: 512 });
  try {
    await app.waitFor("id:inbox-header");
    await app.press("id:btn-duplicates");
    await app.waitUntil(() => app.texts("id:inbox-idle-count")[0] === "4");
    const titles = () => [30, 31, 32, 33].map(id => app.texts("id:inbox-title-" + id)[0]);
    expect(titles()).toEqual(["omg", "omg", "Tab 1", "Tab 1"]);
    await app.press("id:inbox-sort-toggle");
    await app.press("id:inbox-sort-created");
    await app.press("id:inbox-group-host");
    expect(titles()).toEqual(["omg", "omg", "Tab 1", "Tab 1"]);
    await app.press("id:inbox-row-33");
    await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("focused=34 jumped=34"));
  } finally { app.dispose(); }
});

test("Inbox switches between Group and Host, restores default status headings and keeps sort order", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 560,
    colorScheme: "dark",
    storage: inboxStorage(),
  });
  try {
    await app.waitFor("id:inbox-header");

    const toggle = (field: string) => app.press("id:inbox-group-" + field);
    const pressed = (field: string) => app.accessibility("id:inbox-group-" + field)?.pressed;
    const selected = () => ["group", "host"].map(pressed);
    expect(selected()).toEqual(["false", "false"]);
    await toggle("group");
    expect(selected()).toEqual(["true", "false"]);
    expect(app.count("id:inbox-section-working")).toBe(0);
    expect(app.texts("id:inbox-subtitle-11")[0]).toContain("Working · deeproute · Indexing");
    expect(app.texts("id:inbox-subtitle-11")[0]).not.toContain("45%");
    expect(app.texts("id:inbox-progress-11")).toEqual(["45%"]);
    expect(app.texts("id:inbox-subtitle-14")).toEqual(["Idle · solar-oasis"]);
    await app.waitFor("id:inbox-section-group-0");
    await app.waitFor("id:inbox-section-group-1");
    expect(pressed("group")).toBe("true");
    expect(app.texts("id:inbox-section-title-group-0")).toEqual(["Main"]);
    expect(app.texts("id:inbox-section-count-group-0")).toEqual(["3"]);
    expect(app.texts("id:inbox-section-title-group-1")).toEqual(["Ship"]);
    expect(app.texts("id:inbox-section-count-group-1")).toEqual(["2"]);
    expect(app.layout("id:inbox-section-group-0")!.y).toBeLessThan(app.layout("id:inbox-section-group-1")!.y);

    // 2. Switch grouping to Machine/Host (`Host`): renders `This Mac` (4 tabs) and `cloud-1` (1 tab).
    await toggle("host");
    expect(selected()).toEqual(["false", "true"]);
    expect(app.count("id:inbox-section-group-0")).toBe(0);
    await app.waitFor("id:inbox-section-host-local");
    await app.waitFor("id:inbox-section-host-cloud-1");
    expect(pressed("host")).toBe("true");
    expect(app.texts("id:inbox-section-title-host-local")).toEqual(["This Mac"]);
    expect(app.texts("id:inbox-section-count-host-local")).toEqual(["4"]);
    expect(app.texts("id:inbox-section-title-host-cloud-1")).toEqual(["cloud-1"]);
    expect(app.texts("id:inbox-section-count-host-cloud-1")).toEqual(["1"]);
    // Even a read Done item without a dot still shows its state.
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["Done · solar-oasis"]);
    for (const tab of [10, 11, 12, 13, 14]) expect(app.count("id:inbox-row-" + tab)).toBe(1);

    // Pressing the active segment again returns directly to status sections.
    await toggle("host");
    expect(selected()).toEqual(["false", "false"]);
    await app.waitFor("id:inbox-section-done");
    expect(app.count("id:inbox-section-flat")).toBe(0);
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["cloud-1 · solar-oasis"]);
    await app.press("id:btn-bump");
    await app.waitUntil(() => app.texts("id:inbox-age-13")[0] === "now");
    // Under Updated sort, tab 13 (`now`) sits above tab 12 (`18m`).
    expect(app.layout("id:inbox-row-13")!.y).toBeLessThan(app.layout("id:inbox-row-12")!.y);

    // Opening the picker never silently changes the sort field.
    await app.press("id:inbox-sort-toggle");
    expect(app.accessibility("id:inbox-sort-toggle")?.label).toBe("Sort by Updated");
    await app.waitFor("id:inbox-sort-created");
    expect(app.accessibility("id:inbox-sort-updated")?.checked).toBe("true");
    expect(app.accessibility("id:inbox-sort-created")?.checked).toBe("false");
    await app.press("id:inbox-sort-created");
    await app.waitUntil(() => app.accessibility("id:inbox-sort-toggle")?.label === "Sort by Created");
    expect(app.texts("id:inbox-sort-toggle")).toEqual([""]);
    expect(app.texts("id:inbox-age-13")).toEqual(["2h"]);
    expect(app.texts("id:inbox-age-12")).toEqual(["18m"]);
    expect(app.layout("id:inbox-row-12")!.y).toBeLessThan(app.layout("id:inbox-row-13")!.y);

    await app.press("id:btn-narrow");
    await toggle("host");
    expect(selected()).toEqual(["false", "true"]);
    await toggle("group");
    expect(selected()).toEqual(["true", "false"]);
    await toggle("group");
    expect(selected()).toEqual(["false", "false"]);
    expect(app.accessibility("id:inbox-sort-toggle")?.label).toBe("Sort by Created");
    // Local precedes cloud within Done, even if cloud is more recent.
    await app.press("id:inbox-sort-toggle");
    await app.press("id:inbox-sort-host");
    await app.press("id:inbox-sort-updated");
    expect(app.accessibility("id:inbox-sort-toggle")?.label).toContain("Cluster by host");
    expect(app.layout("id:inbox-row-12")!.y).toBeLessThan(app.layout("id:inbox-row-13")!.y);
    await app.press("id:inbox-clear-done");
    expect(app.count("id:inbox-section-done")).toBe(0);
    expect(app.texts("id:inbox-idle-count")).toEqual(["3"]);
  } finally {
    app.dispose();
  }
}, 45000);

test("Inbox menu combines secondary fields without lighting both segments and exits flat mode", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 680, height: 600 });
  try {
    await app.waitFor("id:inbox-header");
    const selected = () => ["group", "host"].map(f => app.accessibility("id:inbox-group-" + f)?.pressed);
    const menu = async () => {
      await app.press("id:inbox-sort-toggle");
      await app.waitFor("id:inbox-sort-flat");
    };
    const closeMenu = async () => {
      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count("id:inbox-sort-flat") === 0);
    };
    await menu();
    await app.press("id:inbox-sort-host");
    await app.press("id:inbox-sort-group");
    expect(app.accessibility("id:inbox-sort-host")?.checked).toBe("true");
    expect(app.accessibility("id:inbox-sort-group")?.checked).toBe("true");
    await closeMenu();
    expect(selected()).toEqual(["false", "false"]);
    expect(app.texts("id:inbox-section-title-working")).toEqual(["Working · Ship · Local"]);
    expect(app.texts("id:inbox-subtitle-11")[0]).toContain("deeproute · Indexing");
    expect(app.texts("id:inbox-subtitle-12")).toEqual(["Main · Local · solar-oasis"]);
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["Ship · cloud-1 · solar-oasis"]);
    expect(app.count("id:inbox-clear-done")).toBe(1);
    for (const tab of [10, 11, 12, 13, 14]) expect(app.count("id:inbox-row-" + tab)).toBe(1);

    await app.press("id:inbox-group-group");
    await menu();
    expect(app.count("id:inbox-sort-group")).toBe(0);
    await app.press("id:inbox-sort-host");
    await closeMenu();
    expect(selected()).toEqual(["true", "false"]);
    expect(app.texts("id:inbox-section-title-group-0")).toEqual(["Main · Local"]);
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["Done · cloud-1 · solar-oasis"]);
    await app.press("id:inbox-group-group");
    await app.waitFor("id:inbox-section-done");
    expect(app.texts("id:inbox-section-title-done")).toEqual(["Done"]);
    await menu();
    await app.press("id:inbox-sort-flat");
    await app.waitFor("id:inbox-section-flat");
    expect(app.count("id:inbox-section-title-flat")).toBe(0);
    expect(app.texts("id:inbox-subtitle-12")).toEqual(["Done · solar-oasis"]);
    expect(selected()).toEqual(["false", "false"]);
    await menu();
    expect(app.accessibility("id:inbox-sort-flat")?.checked).toBe("true");
    await app.press("id:inbox-sort-flat");
    await app.waitFor("id:inbox-section-attention");
    expect(selected()).toEqual(["false", "false"]);
  } finally { app.dispose(); }
});

test("Inbox keeps sorting icon-only at every width and opens filtering in place", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 680, height: 600 });
  try {
    await app.waitFor("id:inbox-header");
    const rect = (id: string) => app.layout("id:inbox-" + id)!;
    for (const width of [348, 260, 241, 240, 230, 220, 210, 209, 192, 180, 260]) {
      await app.press("id:width-" + width);
      await app.waitUntil(() => rect("header").width === width);
      expect(rect("sort-toggle").width).toBe(24);
      expect(app.texts("id:inbox-sort-toggle")).toEqual([""]);
      expect(app.texts("id:inbox-group")).toEqual(["GroupHost"]);
      let right = 0;
      for (const name of ["group-group", "group-host", "sort-toggle"]) {
        const button = rect(name);
        expect(button.clipped).toBe(false);
        expect(button.x).toBeGreaterThanOrEqual(right);
        right = button.x + button.width;
      }
      expect(right).toBeLessThanOrEqual(width - 7);
    }
    const top = rect("section-attention").y;
    await app.press("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-filter");
    await app.press("id:inbox-sort-filter");
    await app.waitFor("id:inbox-filter");
    expect(app.count("id:inbox-group")).toBe(0);
    expect(rect("section-attention").y).toBe(top);
    await app.keyboard.press("escape");
    await app.waitFor("id:inbox-group");
    expect(rect("section-attention").y).toBe(top);
  } finally { app.dispose(); }
});

test("Inbox sort menu owns its keys and closing it leaves the view intact", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 670, height: 512 });
  try {
    await app.waitFor("id:inbox-row-11");
    const state = () => app.texts("id:harness-state")[0];
    const original = state();
    const menu = () => app.count("id:inbox-sort-created");
    await app.keyboard.press("down");
    await app.press("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-created");
    await app.keyboard.press("backspace");
    await app.keyboard.press("down");
    await app.keyboard.press("up");
    await app.keyboard.press("escape");
    await app.waitUntil(() => menu() === 0);
    expect(app.shows("id:inbox-sidebar")).toBe(true);
    expect(state()).toBe(original);
    await app.press("id:inbox-sort-toggle");
    await app.press("id:width-260");
    await app.waitUntil(() => menu() === 0);
    expect(state()).toBe(original);
    await app.rightClick("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-created");
    await app.keyboard.press("home");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => menu() === 0);
    expect(state()).toBe(original.replace("sortBy=updated", "sortBy=created"));
    await app.press("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-created");
    expect(app.accessibility("id:inbox-sort-created")?.checked).toBe("true");
    await app.keyboard.press("escape");
    await app.keyboard.press("/");
    await app.waitFor("id:inbox-filter");
  } finally { app.dispose(); }
});

test("Inbox toolbar keyboard navigation returns to the list after sort and search", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 670, height: 512 });
  try {
    await app.waitFor("id:inbox-row-11");
    await app.keyboard.press("tab");
    await app.keyboard.press("space");
    expect(app.accessibility("id:inbox-group-group")?.pressed).toBe("true");
    await app.keyboard.press("right");
    await app.keyboard.press("space");
    expect(app.accessibility("id:inbox-group-group")?.pressed).toBe("false");
    expect(app.accessibility("id:inbox-group-host")?.pressed).toBe("true");
    await app.keyboard.press("space");
    await app.waitFor("id:inbox-section-working");
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitFor("id:inbox-sort-updated");
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitFor("id:inbox-filter");
    await app.keyboard.press("escape");
    await app.waitFor("id:inbox-group");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("focused=3 jumped=3"));
  } finally { app.dispose(); }
});

test("Inbox filter clears visible completions only and keeps the grouping when dismissed", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 670, height: 512 });
  try {
    await app.waitFor("id:inbox-row-13");
    await app.press("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-filter");
    await app.press("id:inbox-sort-group");
    await app.press("id:inbox-sort-host");
    await app.press("id:inbox-sort-filter");
    await app.waitFor("id:inbox-filter");
    await app.type("id:inbox-filter", "latency");
    await app.waitUntil(() => app.count("id:inbox-row-12") === 0);
    expect(app.count("id:inbox-row-13")).toBe(1);
    expect(app.texts("id:inbox-section-title-done")).toEqual(["Done · Ship · cloud-1"]);
    expect(app.texts("id:inbox-subtitle-13")).toEqual(["solar-oasis"]);
    await app.press("id:inbox-clear-done");
    await app.waitUntil(() => app.count("id:inbox-section-done") === 0);
    expect(app.texts("id:harness-state")[0]).toContain("done=1");
    expect(app.texts("id:inbox-idle-count")).toEqual(["1"]);
    await app.press("id:inbox-filter-clear");
    await app.press("id:inbox-filter-dismiss");
    await app.waitFor("id:inbox-section-done");
    expect(app.count("id:inbox-row-12")).toBe(1);
    expect(app.texts("id:inbox-idle-count")).toEqual(["2"]);
    expect(app.accessibility("id:inbox-group-group")?.pressed).toBe("false");
    expect(app.accessibility("id:inbox-group-host")?.pressed).toBe("false");
    expect(app.texts("id:harness-state")[0]).toContain("groupBy=status,group,host");
  } finally { app.dispose(); }
});

test("InboxSidebar keyboard navigation (arrows, Enter, /, filter, Esc) and empty state work cleanly", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 560,
    colorScheme: "light",
    storage: inboxStorage({ interfaceStyle: "classic" }),
  });
  try {
    await app.waitFor("id:inbox-sidebar");
    // Initial focus is on InboxSidebar (autoFocus). Focused tab starts at 11 (row index 1).
    // Moving the cursor does not change selection until the jump is confirmed.
    const inactive = app.viewStyle("id:inbox-row-12");
    await app.keyboard.press("down");
    expect(app.accessibility("id:inbox-row-11")?.selected).toBe(true);
    expect(app.accessibility("id:inbox-row-12")?.selected).toBe(false);
    expect(app.viewStyle("id:inbox-row-12")?.backgroundColor).toBe(inactive?.backgroundColor);
    expect(app.viewStyle("id:inbox-row-12")?.borderColors?.[0]).not.toBe(inactive?.borderColors?.[0]);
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

    // Reopen and switch to 0 open tabs to verify calm 2-tier empty state.
    await app.press("id:btn-reopen");
    await app.waitFor("id:inbox-sidebar");
    await app.press("id:btn-empty");
    await app.waitFor("id:inbox-empty");
    expect(app.texts("id:inbox-empty-title")).toEqual(["No open tabs"]);
  } finally {
    app.dispose();
  }
}, 45000);

test("InboxSidebar holds row order while pointer hovers the list and settles once pointer leaves", async () => {
  const app = await open(HARNESS_RELATIVE, {
    platform: "macos",
    width: 640,
    height: 560,
    colorScheme: "dark",
    storage: inboxStorage(),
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

test("Inbox preserves manual scroll on a background update and reveals the next keyboard selection", async () => {
  const app = await open(HARNESS_RELATIVE, { platform: "macos", storage: inboxStorage(), width: 740, height: 210 });
  try {
    await app.waitFor("id:inbox-row-11");
    const row = (id: number) => app.layout("id:inbox-row-" + id)!;
    const top = app.layout("id:inbox-list")!.y;
    await app.hover("id:inbox-list");
    await app.scroll("id:inbox-list", 2000);
    await app.waitUntil(() => row(11).y + row(11).height < top);
    const bottomRow = row(14).y;
    await app.keyboard.press("ctrl+shift+b");
    await app.waitUntil(() => app.texts("id:inbox-age-13")[0] === "now");
    expect(row(14).y).toBe(bottomRow);

    await app.keyboard.press("up");
    await app.waitUntil(() => row(10).y >= top - 1);
    await app.scroll("id:inbox-list", 2000);
    await app.waitUntil(() => row(11).y + row(11).height < top);
    // The cursor moves from 10 to 11, which is already the active tab.
    await app.keyboard.press("down");
    await app.waitUntil(() => row(11).y >= top - 1);
  } finally { app.dispose(); }
}, 20000);

test("cancelled and acknowledged failed Agent turns stay out of Done and never persist prompt titles", async () => {
  const pane = makePane(7, {progress: null});
  const storage = makeMemoryStorage();
  const view = signal<PaneInfo["activity"]>("Working");
  const model = signal<Model>({version:1, panes:[pane],sessions:[makeSession(6, "Console", [makeTab(5,[7])])]});
  const store = createInboxStore({model, focusedPaneId: () => null, storage, persistDebounceMs: 0,
    viewReport: () => ({ activity: view(), title: "PRIVATE_FIRST_PROMPT", message: "Pending edit" })});
  await store.load();
  store.sync();
  expect(store.items()[0].state).toBe("Working");
  await store.flush();
  expect(storage.data[INBOX_STORAGE_KEY] ?? "").not.toContain("PRIVATE_FIRST_PROMPT");
  view.set("Idle");
  store.sync();
  expect(store.doneCount()).toBe(0);
  expect(store.items()[0].state).toBe("Idle");
  view.set("Error");
  store.sync();
  expect(store.items()[0].state).toBe("Error");
  view.set("Idle");
  store.sync();
  expect(store.doneCount()).toBe(0);
  view.set("Working");
  model.set({...model(), version:2, panes:[{...pane, progress:72,activity:"Blocked", activity_message:"Confirm build"}]});
  store.sync();
  expect(store.items()[0]).toMatchObject({state:"Blocked",message:"Confirm build",progress:null});
  expect(store.items()[0].title).not.toBe("PRIVATE_FIRST_PROMPT");
  model.set({...model(), version:3, panes:[{...pane, progress:72,activity:"Working", activity_message:"Building"}]});
  store.sync();
  expect(store.items()[0]).toMatchObject({state:"Working", title:"PRIVATE_FIRST_PROMPT",message:"Pending edit",progress:null});
});

test("terminal events never persist a visible extension title, private reply or old bell message", async () => {
  const pane = makePane(3779);
  const storage = makeMemoryStorage();
  const model = signal<Model>({ version: 1, panes: [pane], sessions: [makeSession(1, "dev", [makeTab(8, [pane.id])])] });
  const view = mountPaneView(pane.id, {
    name: "Custom", valid: () => true, dedicated: false, active: () => true, title: () => "PRIVATE_VIEW",
    program: () => "agent", activity: () => "Done", activityMessage: () => "PRIVATE_MESSAGE", render: () => null,
  });
  const jumps: string[] = [];
  const seen: string[] = [];
  try {
    const store = createInboxStore({
      model, storage, focusedPaneId: () => pane.id, windowFocused: () => true,
      onMarkSeen: (_id, source) => seen.push(source),
      onJumpToPane: (_id, _where, source) => jumps.push(source ?? "default"),
    });
    await store.load();
    store.sync();
    expect(store.items()[0]).toMatchObject({ source: "view", title: "PRIVATE_VIEW", message: "PRIVATE_MESSAGE" });
    store.handleEvent({ type: "bell", pane: pane.id });
    expect(store.items()[0]).toMatchObject({ source: "terminal", title: "project", unread: true });
    expect(store.items()[0].message).not.toContain("PRIVATE");
    await store.flush();
    expect(storage.data[INBOX_STORAGE_KEY] ?? "").not.toContain("PRIVATE");
    store.jumpTo(pane.id);
    expect(jumps).toEqual(["terminal"]);
    expect(seen).toEqual([]);
    view.hide();
    store.sync();
    expect(store.items()[0]).toMatchObject({ source: "view", unread: true });
    store.jumpTo(pane.id);
    expect(jumps).toEqual(["terminal", "view"]);
    expect(seen).toEqual(["view"]);
  } finally { view.detach(); }
});

test("a hidden approval is unread even on the active shell and survives lower priority reports", async () => {
  const storage = makeMemoryStorage();
  const model = signal<Model>({ version: 1, panes: [makePane(1)], sessions: [makeSession(1, "local", [makeTab(2, [1])])] });
  const visible = signal(false);
  const store = createInboxStore({
    model, storage, focusedPaneId: () => 1, windowFocused: () => true,
    viewReport: () => ({ activity: "Blocked", title: "PRIVATE_PROMPT", visible: visible(), message: "Review change" }),
  });
  await store.load();
  store.sync();
  expect(store.unreadCount()).toBe(1);
  store.handleEvent({ type: "bell", pane: 1 } as PaneEvent);
  expect(store.items()[0]).toMatchObject({state: "Blocked", title: "PRIVATE_PROMPT", message: "Review change"});
  await store.flush();
  expect(storage.data[INBOX_STORAGE_KEY] ?? "").not.toContain("PRIVATE_PROMPT");
  visible.set(true);
  store.sync();
  expect(store.unreadCount()).toBe(0);
  expect(store.items()[0].state).toBe("Blocked");
});

test("Inbox tracks ACP paneView lifecycle (Working -> Blocked -> Done -> markSeen -> Error -> dismiss) without persisting secret messages", async () => {
  let clock = 1_700_000_000_000;
  const focused = signal<number | null>(2);
  const model = signal<Model>({
    version: 1,
    sessions: [makeSession(1, "omg", [makeTab(10, [1]), makeTab(11, [2])])],
    panes: [
      makePane(1, { program: "zsh", title: "zsh", activity: "Idle", at_prompt: true }),
      makePane(2, { program: "zsh", title: "zsh", activity: "Idle", at_prompt: true }),
    ],
  });
  const viewAct = signal<Record<number, "Idle" | "Working" | "Blocked" | "Done" | "Error">>({});
  const viewTitle = signal<Record<number, string>>({});
  const viewMsg = signal<Record<number, string>>({});
  const seenCalls: number[] = [];
  const storage = makeMemoryStorage();

  const store = createInboxStore({
    model,
    focusedPaneId: focused,
    viewReport: (id) => viewAct()[id] && ({ activity: viewAct()[id], title: viewTitle()[id], message: viewMsg()[id] }),
    onMarkSeen: (id) => {
      seenCalls.push(id);
      viewAct.update((m) => ({ ...m, [id]: "Idle" }));
    },
    now: () => clock,
    storage,
  });

  // 1. ACP Working on background pane 1 (even while underlying PTY is at zsh shell)
  viewAct.set({ 1: "Working" });
  viewTitle.set({ 1: "Review retry policy" });
  viewMsg.set({ 1: "Reading src/retry.ts" });
  store.sync();
  expect(store.sections().find((s) => s.bucket === "working")?.items[0]).toMatchObject({
    paneId: 1,
    state: "Working",
    title: "Review retry policy",
    message: "Reading src/retry.ts",
  });

  // 2. ACP Blocked (permission needed)
  clock += 5_000;
  viewAct.set({ 1: "Blocked" });
  viewMsg.set({ 1: "Update retry limit" });
  store.sync();
  expect(store.attentionCount()).toBe(1);
  expect(store.sections().find((s) => s.bucket === "attention")?.items[0]).toMatchObject({
    paneId: 1,
    state: "Blocked",
    message: "Update retry limit",
  });

  // 3. ACP Done -> lands in Done with unread=true; markRead triggers onMarkSeen -> view returns to Idle while Inbox keeps Done history
  clock += 10_000;
  viewAct.set({ 1: "Done" });
  viewMsg.set({ 1: "Worked for 15s" });
  store.sync();
  expect(store.doneCount()).toBe(1);
  expect(store.unreadCount()).toBe(1);

  store.markRead(1);
  expect(seenCalls).toEqual([1]);
  expect(viewAct()[1]).toBe("Idle");
  store.sync();
  expect(store.doneCount()).toBe(1);
  expect(store.unreadCount()).toBe(0);
  expect(store.sections().find((s) => s.bucket === "done")?.items[0]?.title).toBe("Review retry policy");

  // 4. Repeated ACP Done with a new message produces a distinct signature and marks unread again
  clock += 15_000;
  viewAct.set({ 1: "Done" });
  viewMsg.set({ 1: "SECRET_FOLLOWUP_42" });
  store.sync();
  expect(store.unreadCount()).toBe(1);
  // Ephemeral ACP message must never be persisted to disk in plaintext
  expect(storage.data[INBOX_STORAGE_KEY] ?? "").not.toContain("SECRET_FOLLOWUP_42");

  // 5. ACP Error -> dismissing from Inbox also calls onMarkSeen so Dock/Sidebar error dot clears
  clock += 10_000;
  viewAct.set({ 1: "Error" });
  viewMsg.set({ 1: "Rate limit exceeded" });
  store.sync();
  expect(store.attentionCount()).toBe(1);
  store.dismiss(1);
  expect(seenCalls).toEqual([1, 1]);
  expect(viewAct()[1]).toBe("Idle");
});

test("Inbox keeps identical requests distinct and an old completion never follows a replacement view", () => {
  const pane = makePane(41);
  const live: Model = { version: 1, panes: [pane], sessions: [makeSession(1, "dev", [makeTab(2, [pane.id])])] };
  let key = 1, activityId = 7;
  let activity: PaneInfo["activity"] = "Blocked";
  const jumps: string[] = [];
  const seen: string[] = [];
  const store = createInboxStore({
    model: () => live, focusedPaneId: () => null,
    viewReport: () => ({ key, activityId, activity, title: "Agent " + key, message: "Review" }),
    onJumpToPane: (_id, _where, source) => jumps.push(source ?? "default"),
    onMarkSeen: (_id, source) => seen.push(source),
  });
  store.sync();
  store.markRead(pane.id);
  store.sync();
  expect(store.unreadCount()).toBe(0);
  activityId++;
  store.sync();
  expect(store.unreadCount()).toBe(1);
  activity = "Done";
  store.sync();
  expect(store.doneCount()).toBe(1);
  key++;
  store.jumpTo(pane.id);
  expect(jumps).toEqual([]);
  expect(seen).toEqual([]);
  activity = "Idle";
  store.sync();
  expect(store.doneCount()).toBe(0);
  expect(store.items()[0]).toMatchObject({ state: "Idle", title: "Agent 2" });
});

test("jumping to one split cannot read the hidden report in another split", () => {
  const tab = makeTab(10, [1, 2]);
  const live = signal<Model>({ version: 1, panes: [makePane(1, { activity: "Blocked" }), makePane(2)],
    sessions: [makeSession(1, "dev", [tab])] });
  const seen: number[] = [];
  const jumped: number[] = [];
  const store = createInboxStore({
    model: live, focusedPaneId: () => null,
    viewReport: id => id === 2 ? { key: 7, activity: "Done", visible: false } : undefined,
    onMarkSeen: id => seen.push(id), onJumpToPane: id => jumped.push(id),
  });
  store.sync();
  store.jumpToTab(10);
  expect(jumped).toEqual([1]);
  expect(seen).toEqual([]);
  // The tab shows the highest priority bucket. Resolve the CLI prompt to
  // expose the unacknowledged completion from the other split.
  live.set({ ...live(), panes: [makePane(1), makePane(2)] });
  store.sync();
  expect(store.items()[0]).toMatchObject({ source: "view", state: "Done", unread: true });
  store.markTabRead(10);
  expect(seen).toEqual([2]);
});

test("only visible splits and floating panes count as viewed when their tab is focused", () => {
  const tab = makeTab(10, [1, 2], { zoomed: 1, floats: [{ pane: 3, bounds: [0, 0, 1, 1], minimized: true }] });
  const model = signal<Model>({ version: 1, panes: [makePane(1), makePane(2), makePane(3, { activity: "Done" })],
    sessions: [makeSession(1, "dev", [tab])] });
  const store = createInboxStore({ model, focusedPaneId: () => 1,
    viewReport: id => id === 2 ? { key: 12, activity: "Done", visible: true } : undefined });
  store.sync();
  expect(store.items()[0].unread).toBe(true);
  model.set({ ...model(), sessions: [makeSession(1, "dev", [{ ...tab, zoomed: null }])] });
  store.sync();
  expect(store.items()[0].unread).toBe(true);
  model.set({ ...model(), sessions: [makeSession(1, "dev", [{ ...tab, floats: [{ ...tab.floats[0]!, minimized: false }] }])] });
  store.sync();
  expect(store.items()[0].unread).toBe(false);
});
