// Comprehensive deterministic unit & integration tests for OMG 1.x AI Rename:
// - `store.ts`: strict scope isolation, 4-slot separation, rank monotonicity,
//   supersededNativeTitle, mode visibility, normalization on write & reload,
//   persistence, 90d/2000 pruning, corrupt record tolerance, version > 1 read-only guard.
// - `resolver.ts`: 5-tier precedence, 4-slot isolation, mode gating, agent-decorated
//   terminal title fallback, split-tab sibling fallback, remote/local subtitles.
// - `coordinator.ts`: enable/disable/dispose teardown (zero listeners/timers/aborted flights),
//   retry backoff & nativeGraceAttempts, per-host seed serialization, multi-pane coalescing,
//   settle cooldown & rejected_or_cancelled exemption, alwaysUseAI & CLI /rename precedence,
//   language switch localization, manual lock & late AI response race guard, forced regenerate
//   coalescing & offline safety, restore automatic naming, tab/pane close cancellation,
//   agent switch/restart/restore, local vs remote vs unknown scope isolation, and
//   model error/timeout/disabled/unconfigured local fallback + status telemetry.

import { computed } from "nsh";
import { describe, expect, test } from "nsh/test";
import type { Layout, Model, PaneEvent, PaneInfo, SessionInfo, TabInfo } from "../src/nex/types";
import {
  createAiRenameConfigStore,
  createMemorySecretStoreHost,
  createMemoryStorageHost,
  type AiRenameConfigStore,
} from "../src/extensions/ai-rename/config";
import {
  createAiRenameCoordinator,
  type AiRenameCoordinator,
} from "../src/extensions/ai-rename/coordinator";
import {
  formatScopeLocation,
  resolvePaneTitle,
  resolveTabTitle,
} from "../src/extensions/ai-rename/resolver";
import {
  AI_RENAME_TITLE_STORE_STORAGE_KEY,
  DEFAULT_TITLE_RETENTION_MS,
  createTitleStore,
  isRecordVisibleInMode,
  type TitleStore,
} from "../src/extensions/ai-rename/store";
import {
  serializeConversationKey,
  type AgentConversationKey,
  type AgentSessionHost,
  type AiRenameConfig,
  type ClockHost,
  type ConversationTitleSeed,
  type ModelTitleGenerator,
  type PaneAgentBinding,
  type TimerHandle,
  type TitleChangeNotification,
  type TitleGenerationOutcome,
  type TitleGenerationRequest,
  type TitleSlotHost,
  type WorkspaceHost,
} from "../src/extensions/ai-rename/types";

// ---------------------------------------------------------------------------
// Deterministic Test Infrastructure (Fake Clock + Mock Hosts)
// ---------------------------------------------------------------------------

interface ScheduledTimer {
  id: number;
  runAt: number;
  fn: () => void;
}

interface FakeClock extends ClockHost {
  activeTimerCount(): number;
  setNow(ms: number): void;
  advanceBy(ms: number): Promise<void>;
  runAllTimers(maxSteps?: number): Promise<void>;
}

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createFakeClock(initialNow = 1_700_000_000_000): FakeClock {
  let current = initialNow;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  function setTimeoutFn(fn: () => void, ms: number): TimerHandle {
    const id = nextId++;
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    timers.set(id, { id, runAt: current + delay, fn });
    return id as unknown as TimerHandle;
  }

  function clearTimeoutFn(handle: TimerHandle): void {
    timers.delete(handle as unknown as number);
  }

  async function advanceBy(ms: number): Promise<void> {
    const target = current + Math.max(0, ms);
    await flushMicrotasks();
    while (true) {
      let next: ScheduledTimer | null = null;
      for (const t of timers.values()) {
        if (t.runAt <= target && (!next || t.runAt < next.runAt || (t.runAt === next.runAt && t.id < next.id))) {
          next = t;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      current = next.runAt;
      next.fn();
      await flushMicrotasks();
    }
    current = target;
    await flushMicrotasks();
  }

  async function runAllTimers(maxSteps = 50): Promise<void> {
    await flushMicrotasks();
    for (let step = 0; step < maxSteps; step += 1) {
      let next: ScheduledTimer | null = null;
      for (const t of timers.values()) {
        if (!next || t.runAt < next.runAt || (t.runAt === next.runAt && t.id < next.id)) {
          next = t;
        }
      }
      if (!next) break;
      timers.delete(next.id);
      current = Math.max(current, next.runAt);
      next.fn();
      await flushMicrotasks();
    }
  }

  return {
    now: () => current,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    activeTimerCount: () => timers.size,
    setNow: (ms) => {
      current = ms;
    },
    advanceBy,
    runAllTimers,
  };
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id: 1,
    name: null,
    title: "zsh",
    cwd: "/Users/dev/work/app",
    program: "zsh",
    pid: 100,
    cols: 120,
    rows: 40,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: true,
    context: { location: "Local", state: "Ready", generation: "test" },
    ...overrides,
  };
}

function makeTab(id: number, paneIds: number[], overrides: Partial<TabInfo> = {}): TabInfo {
  const layout: Layout =
    paneIds.length <= 1
      ? { Pane: paneIds[0] ?? 1 }
      : {
          Split: {
            axis: "Horizontal",
            children: paneIds.map((pid) => [1 / paneIds.length, { Pane: pid }] as [number, Layout]),
          },
        };
  return {
    id,
    name: null,
    layout,
    focused: paneIds[0] ?? 1,
    zoomed: null,
    muted: false,
    floats: [],
    ...overrides,
  };
}

function makeModel(tabs: TabInfo[], panes: PaneInfo[]): Model {
  const session: SessionInfo = {
    id: 1,
    name: "default",
    tabs,
    active_tab: tabs[0]?.id ?? 1,
    created_at: 0,
    last_active_at: 0,
    hidden: [],
  };
  return {
    version: 1,
    sessions: [session],
    panes,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MockWorkspaceHost implements WorkspaceHost {
  private model: Model;
  private focusedPaneId: number | null;
  readonly modelListeners = new Set<(model: Model) => void>();
  readonly paneEventListeners = new Set<(event: PaneEvent) => void>();

  constructor(model: Model, focusedPaneId?: number | null) {
    this.model = model;
    this.focusedPaneId = focusedPaneId ?? model.panes[0]?.id ?? null;
  }

  setModel(model: Model, emit = true) {
    this.model = model;
    if (emit) {
      for (const l of [...this.modelListeners]) l(model);
    }
  }

  setFocusedPaneId(paneId: number | null) {
    this.focusedPaneId = paneId;
  }

  emitPaneEvent(event: PaneEvent) {
    for (const l of [...this.paneEventListeners]) l(event);
  }

  getModel(): Model {
    return this.model;
  }

  getPane(paneId: number): PaneInfo | undefined {
    return this.model.panes.find((p) => p.id === paneId);
  }

  getTab(tabId: number): { sessionId: number; tab: TabInfo } | undefined {
    for (const s of this.model.sessions) {
      for (const t of s.tabs) {
        if (t.id === tabId) return { sessionId: s.id, tab: t };
      }
    }
    return undefined;
  }

  getTabOfPane(paneId: number): { sessionId: number; tab: TabInfo } | undefined {
    for (const s of this.model.sessions) {
      for (const t of s.tabs) {
        const ids = collectTabPaneIds(t);
        if (ids.includes(paneId)) return { sessionId: s.id, tab: t };
      }
    }
    return undefined;
  }

  getFocusedPaneId(): number | null {
    return this.focusedPaneId;
  }

  subscribeModel(listener: (model: Model) => void): () => void {
    this.modelListeners.add(listener);
    return () => {
      this.modelListeners.delete(listener);
    };
  }

  subscribePaneEvents(listener: (event: PaneEvent) => void): () => void {
    this.paneEventListeners.add(listener);
    return () => {
      this.paneEventListeners.delete(listener);
    };
  }
}

function collectTabPaneIds(tab: TabInfo): number[] {
  const walk = (layout: Layout): number[] =>
    "Pane" in layout ? [layout.Pane] : layout.Split.children.flatMap(([, child]) => walk(child));
  return [...walk(tab.layout), ...tab.floats.map((f) => f.pane)];
}

class MockTitleSlotHost implements TitleSlotHost {
  readonly tabManual = new Map<number, string>();
  readonly paneManual = new Map<number, string>();
  readonly tabLocked = new Set<number>();
  readonly focusOrder = new Map<number, number[]>();
  readonly notifications: TitleChangeNotification[] = [];

  getTabManualTitle(tabId: number): string | null {
    return this.tabManual.get(tabId) ?? null;
  }

  getPaneManualTitle(paneId: number): string | null {
    return this.paneManual.get(paneId) ?? null;
  }

  hasPaneManualTitle(paneId: number): boolean {
    const t = this.paneManual.get(paneId);
    return typeof t === "string" && t.trim().length > 0;
  }

  setTabManualTitle(tabId: number, title: string | null): void {
    if (!title || !title.trim()) this.tabManual.delete(tabId);
    else this.tabManual.set(tabId, title.trim());
  }

  setPaneManualTitle(paneId: number, title: string | null): void {
    if (!title || !title.trim()) this.paneManual.delete(paneId);
    else this.paneManual.set(paneId, title.trim());
  }

  getFocusOrderedPaneIds(tabId: number): number[] {
    return this.focusOrder.get(tabId) ?? [];
  }

  isTabManualLocked(tabId: number): boolean {
    return this.tabLocked.has(tabId) || this.tabManual.has(tabId);
  }

  setTabManualLocked(tabId: number, locked: boolean): void {
    if (locked) this.tabLocked.add(tabId);
    else this.tabLocked.delete(tabId);
  }

  onDisplayTitleChanged(notification: TitleChangeNotification): void {
    this.notifications.push(notification);
  }
}

class MockAgentSessionHost implements AgentSessionHost {
  readonly bindings = new Map<number, PaneAgentBinding | null>();
  readonly bindingListeners = new Set<(paneId: number) => void>();
  readonly fetchCalls: Array<{ key: AgentConversationKey; canonical: string; paneId?: number; signal?: AbortSignal }> = [];
  seedHandler: (
    key: AgentConversationKey,
    options?: { paneId?: number; signal?: AbortSignal },
  ) => Promise<ConversationTitleSeed | null> = async () => null;

  setBinding(paneId: number, binding: PaneAgentBinding | null, emit = false) {
    if (binding === null) this.bindings.delete(paneId);
    else this.bindings.set(paneId, binding);
    if (emit) {
      for (const l of [...this.bindingListeners]) l(paneId);
    }
  }

  resolvePaneBinding(paneId: number): PaneAgentBinding | null {
    return this.bindings.get(paneId) ?? null;
  }

  subscribeBindings(listener: (paneId: number) => void): () => void {
    this.bindingListeners.add(listener);
    return () => {
      this.bindingListeners.delete(listener);
    };
  }

  async fetchTitleSeed(
    key: AgentConversationKey,
    options?: { paneId?: number; signal?: AbortSignal },
  ): Promise<ConversationTitleSeed | null> {
    this.fetchCalls.push({
      key,
      canonical: serializeConversationKey(key),
      paneId: options?.paneId,
      signal: options?.signal,
    });
    return this.seedHandler(key, options);
  }
}

class MockModelGenerator implements ModelTitleGenerator {
  readonly requests: TitleGenerationRequest[] = [];
  configChangedCalls = 0;
  handler: (request: TitleGenerationRequest) => Promise<TitleGenerationOutcome> = async () => ({
    status: "ok",
    title: "Generated Title",
  });

  async generateTitle(request: TitleGenerationRequest): Promise<TitleGenerationOutcome> {
    this.requests.push(request);
    return this.handler(request);
  }

  onConfigChanged(): void {
    this.configChangedCalls += 1;
  }
}

function makeBinding(
  paneId: number,
  tabId: number,
  conversationId: string | null,
  overrides: Partial<PaneAgentBinding> = {},
): PaneAgentBinding {
  return {
    paneId,
    tabId,
    sessionId: 1,
    scope: { kind: "local" },
    agent: "claude",
    conversationId,
    activity: "Idle",
    ...overrides,
  };
}

interface TestHarness {
  clock: FakeClock;
  workspace: MockWorkspaceHost;
  titleSlots: MockTitleSlotHost;
  agentSessions: MockAgentSessionHost;
  configStore: AiRenameConfigStore;
  titleStore: TitleStore;
  model: MockModelGenerator;
  coordinator: AiRenameCoordinator;
  storage: ReturnType<typeof createMemoryStorageHost>;
}

function createHarness(opts?: {
  tabs?: TabInfo[];
  panes?: PaneInfo[];
  config?: Partial<AiRenameConfig>;
  locale?: string;
  homeDir?: string;
}): TestHarness {
  const clock = createFakeClock();
  const storage = createMemoryStorageHost();
  const secrets = createMemorySecretStoreHost();
  const panes = opts?.panes ?? [makePane({ id: 1, program: "claude", title: "Claude Code" })];
  const tabs = opts?.tabs ?? [makeTab(10, panes.map((p) => p.id))];
  const workspace = new MockWorkspaceHost(makeModel(tabs, panes), panes[0]?.id ?? null);
  const titleSlots = new MockTitleSlotHost();
  const agentSessions = new MockAgentSessionHost();
  const configStore = createAiRenameConfigStore({
    storage,
    secrets,
    clock,
    persistDelayMs: 0,
    initialConfig: {
      enabled: true,
      mode: "generate",
      alwaysUseAI: false,
      language: "en",
      allowExternalRequests: true,
      ...opts?.config,
    },
  });
  const titleStore = createTitleStore({
    storage,
    clock,
    persistDelayMs: 0,
  });
  const model = new MockModelGenerator();
  const coordinator = createAiRenameCoordinator({
    workspace,
    titleSlots,
    agentSessions,
    configStore,
    titleStore,
    modelGenerator: model,
    clock,
    locale: opts?.locale ?? "en-US",
    homeDir: opts?.homeDir ?? "/Users/dev",
  });
  return { clock, workspace, titleSlots, agentSessions, configStore, titleStore, model, coordinator, storage };
}

// ---------------------------------------------------------------------------
// 1. TitleStore Tests
// ---------------------------------------------------------------------------

describe("TitleStore: isolation, rank monotonicity, mode visibility, persistence & pruning", () => {
  test("strictly isolates local, remote:hostA, and remote:hostB with identical conversationId", async () => {
    const clock = createFakeClock();
    const storage = createMemoryStorageHost();
    const store = createTitleStore({ storage, clock });

    const localKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "sess-1" };
    const remoteAKey: AgentConversationKey = { scope: { kind: "remote", host: "hostA" }, agent: "claude", conversationId: "sess-1" };
    const remoteBKey: AgentConversationKey = { scope: { kind: "remote", host: "hostB" }, agent: "claude", conversationId: "sess-1" };
    const codexLocalKey: AgentConversationKey = { scope: { kind: "local" }, agent: "codex", conversationId: "sess-1" };

    expect(store.set(localKey, "Local Claude Task", "generated")?.key).toBe("local::claude::sess-1");
    expect(store.set(remoteAKey, "HostA Claude Task", "generated")?.key).toBe("remote:hostA::claude::sess-1");
    expect(store.set(remoteBKey, "HostB Claude Task", "generated")?.key).toBe("remote:hostB::claude::sess-1");
    expect(store.set(codexLocalKey, "Local Codex Task", "generated")?.key).toBe("local::codex::sess-1");

    expect(store.get(localKey)?.title).toBe("Local Claude Task");
    expect(store.get(remoteAKey)?.title).toBe("HostA Claude Task");
    expect(store.get(remoteBKey)?.title).toBe("HostB Claude Task");
    expect(store.get(codexLocalKey)?.title).toBe("Local Codex Task");

    // Rejects unknown scope, blank remote host, and invalid conversationId cleanly.
    expect(store.set({ scope: { kind: "unknown", reason: "disconnected" }, agent: "claude", conversationId: "sess-1" }, "Bad", "generated")).toBeNull();
    expect(store.set({ scope: { kind: "remote", host: "   " }, agent: "claude", conversationId: "sess-1" }, "Bad", "generated")).toBeNull();
    expect(store.set({ scope: { kind: "local" }, agent: "claude", conversationId: "bad id!" }, "Bad", "generated")).toBeNull();
    expect(store.get({ scope: { kind: "unknown" }, agent: "claude", conversationId: "sess-1" })).toBeNull();

    // Persistence round-trip preserves all isolated entries.
    await store.flush();
    const reloaded = createTitleStore({ storage, clock });
    await reloaded.load();
    expect(reloaded.get(localKey)?.title).toBe("Local Claude Task");
    expect(reloaded.get(remoteAKey)?.title).toBe("HostA Claude Task");
    expect(reloaded.get(remoteBKey)?.title).toBe("HostB Claude Task");
    expect(reloaded.get(codexLocalKey)?.title).toBe("Local Codex Task");
  });

  test("enforces rank monotonicity, supersededNativeTitle, allowGeneratedOverNative, and mode visibility", () => {
    const clock = createFakeClock();
    const store = createTitleStore({ storage: createMemoryStorageHost(), clock });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "rank-1" };

    // prompt (0) < generated (1) < native (2)
    expect(store.set(key, "Raw prompt...", "prompt")?.title).toBe("Raw prompt");
    // Prompt cannot overwrite prompt without force
    expect(store.set(key, "Other prompt", "prompt")).toBeNull();
    // Generated upgrades prompt
    expect(store.set(key, "**Title:** Fix auth…", "generated")?.title).toBe("Fix auth");
    // Prompt cannot downgrade generated
    expect(store.set(key, "Downgrade", "prompt")).toBeNull();
    // Generated cannot overwrite generated without force
    expect(store.set(key, "Another gen", "generated")).toBeNull();

    // Mode visibility for background generated record
    expect(store.getVisibleTitle(key, "generate")).toBe("Fix auth");
    expect(store.getVisibleTitle(key, "native")).toBeNull();
    expect(store.getVisibleTitle(key, "off")).toBeNull();

    // Native upgrades generated, and native can rename to a new native title
    expect(store.set(key, "Verbose Native Session Name", "native")?.source).toBe("native");
    expect(store.set(key, "Verbose Native Session Name", "native")).toBeNull(); // unchanged native rejected
    expect(store.set(key, "Updated Native Name", "native")?.title).toBe("Updated Native Name");
    expect(store.getVisibleTitle(key, "native")).toBe("Updated Native Name");
    expect(store.getVisibleTitle(key, "off")).toBeNull();

    // allowGeneratedOverNative rewrites native + records supersededNativeTitle
    expect(store.set(key, "Short AI", "generated")).toBeNull();
    const rewritten = store.set(key, "Short AI", "generated", {
      allowGeneratedOverNative: true,
      supersededNativeTitle: "Updated Native Name",
    });
    expect(rewritten?.source).toBe("generated");
    expect(rewritten?.supersededNativeTitle).toBe("Updated Native Name");

    // Unchanged superseded native title is rejected; genuine new native title succeeds
    expect(store.set(key, "Updated Native Name", "native")).toBeNull();
    const genuineNew = store.set(key, "Brand New CLI Name", "native");
    expect(genuineNew?.source).toBe("native");
    expect(genuineNew?.title).toBe("Brand New CLI Name");
    expect(genuineNew?.supersededNativeTitle).toBeUndefined();

    // User-requested generated title stays visible in native and off modes
    const forced = store.set(key, "Manual Auto Title", "generated", {
      force: true,
      isUserRequested: true,
    });
    expect(forced?.isUserRequested).toBe(true);
    expect(isRecordVisibleInMode(forced, "off")).toBe(true);
    expect(store.getVisibleTitle(key, "off")).toBe("Manual Auto Title");
    expect(store.getVisibleTitle(key, "native")).toBe("Manual Auto Title");
  });

  test("normalizes titles on reload, tolerates corrupt records, prunes 90d/2000 cap, and guards version > 1", async () => {
    const clock = createFakeClock(1_800_000_000_000);
    const storage = createMemoryStorageHost();

    // Seed archive with valid, trailing-ellipsis, expired (>90d), and corrupt records
    const archivePayload = {
      version: 1,
      records: [
        {
          key: "local::claude::valid-gen",
          scope: { kind: "local" },
          agent: "claude",
          conversationId: "valid-gen",
          title: '"Legacy title..."',
          source: "generated",
          updatedAt: clock.now() - 1000,
        },
        {
          key: "local::claude::valid-native",
          scope: { kind: "local" },
          agent: "claude",
          conversationId: "valid-native",
          title: "Line1\nLine2",
          source: "native",
          updatedAt: clock.now() - 2000,
        },
        {
          key: "local::claude::expired-old",
          scope: { kind: "local" },
          agent: "claude",
          conversationId: "expired-old",
          title: "Too Old",
          source: "generated",
          updatedAt: clock.now() - DEFAULT_TITLE_RETENTION_MS - 10_000,
        },
        {
          key: "unknown::claude::bad-scope",
          scope: { kind: "unknown" },
          agent: "claude",
          conversationId: "bad-scope",
          title: "Should Skip",
          source: "generated",
          updatedAt: clock.now(),
        },
        {
          key: "local::claude::bad id!",
          scope: { kind: "local" },
          agent: "claude",
          conversationId: "bad id!",
          title: "Bad ID",
          source: "generated",
          updatedAt: clock.now(),
        },
        {
          key: "local::claude::bad-source",
          scope: { kind: "local" },
          agent: "claude",
          conversationId: "bad-source",
          title: "Bad Source",
          source: "manual",
          updatedAt: clock.now(),
        },
      ],
    };
    await storage.setItem(AI_RENAME_TITLE_STORE_STORAGE_KEY, JSON.stringify(archivePayload));

    const store = createTitleStore({ storage, clock });
    const loaded = await store.load();
    expect(loaded).toHaveLength(2);
    expect(store.get({ scope: { kind: "local" }, agent: "claude", conversationId: "valid-gen" })?.title).toBe("Legacy title");
    expect(store.get({ scope: { kind: "local" }, agent: "claude", conversationId: "valid-native" })?.title).toBe("Line1");
    expect(store.get({ scope: { kind: "local" }, agent: "claude", conversationId: "expired-old" })).toBeNull();

    // Test maxRecords cap eviction (keeps newest by updatedAt)
    const capped = createTitleStore({ storage: createMemoryStorageHost(), clock, maxRecords: 3 });
    for (let i = 1; i <= 5; i += 1) {
      capped.set(
        { scope: { kind: "local" }, agent: "claude", conversationId: `cap-${i}` },
        `Title ${i}`,
        "generated",
        { updatedAt: clock.now() + i * 1000 },
      );
    }
    expect(capped.list().map((r) => r.conversationId)).toEqual(["cap-5", "cap-4", "cap-3"]);

    // Test removeAll() deletes persisted storage item
    await store.removeAll();
    expect(store.list()).toHaveLength(0);
    expect(await storage.getItem(AI_RENAME_TITLE_STORE_STORAGE_KEY)).toBeNull();

    // Test archive version > 1 opens strictly read-only without clobbering newer archive!
    const futureRaw = JSON.stringify({
      version: 2,
      records: [{ key: "local::claude::future", scope: { kind: "local" }, agent: "claude", conversationId: "future", title: "Future", source: "native", updatedAt: clock.now() }],
    });
    await storage.setItem(AI_RENAME_TITLE_STORE_STORAGE_KEY, futureRaw);

    const readOnlyStore = createTitleStore({ storage, clock });
    await readOnlyStore.load();
    expect(readOnlyStore.writesArchive()).toBe(false);
    expect(readOnlyStore.readOnly()).toBe(true);
    expect(readOnlyStore.list()).toHaveLength(0);

    readOnlyStore.set({ scope: { kind: "local" }, agent: "claude", conversationId: "local-write" }, "Should Not Clobber", "generated");
    await readOnlyStore.flush();
    await readOnlyStore.removeAll();
    expect(await storage.getItem(AI_RENAME_TITLE_STORE_STORAGE_KEY)).toBe(futureRaw);
  });

  test("preserves valid wider (>36 col) persisted titles on reload and supports dynamic maxWidth getter", async () => {
    const clock = createFakeClock();
    const storage = createMemoryStorageHost();
    let dynamicWidth = 60;
    const store = createTitleStore({ storage, clock, maxWidth: () => dynamicWidth });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "wide-1" };

    const wideTitle = "Distributed Raft Consensus Log Compaction Fix"; // 45 cols (> 36, <= 60)
    expect(store.set(key, `${wideTitle}...`, "generated")?.title).toBe(wideTitle);
    await store.flush();

    // Reload into a store whose default maxWidth is 36: must NOT truncate valid 45-col title (<= 80)
    const reloaded = createTitleStore({ storage, clock });
    await reloaded.load();
    expect(reloaded.get(key)?.title).toBe(wideTitle);

    // Dynamic getter applies to subsequent writes
    dynamicWidth = 20;
    const key2: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "wide-2" };
    const written = store.set(key2, "Refactor Distributed Queue", "generated");
    expect(written?.title).toBe("Refactor Distributed");
  });
});

// ---------------------------------------------------------------------------
// 2. Title Resolver Tests (5 Tiers + 4-Slot Isolation)
// ---------------------------------------------------------------------------

describe("TitleResolver: exact 4-slot separation & 5-tier precedence", () => {
  test("enforces Slot 1 manual > Slot 2/3 store > Fallback 3b agent terminal > Fallback 4 split sibling > Fallback 5", () => {
    const store = createTitleStore({ storage: createMemoryStorageHost(), clock: createFakeClock() });
    const localKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "conv-1" };
    store.set(localKey, "Fix OAuth Flow", "generated");

    const pane1 = makePane({
      id: 1,
      name: "Stale Pane Name Should Not Be Treated As Manual",
      program: "claude",
      title: "✳ Terminal Claude Topic",
      cwd: "/Users/dev/projects/api",
      at_prompt: false,
    });
    const tab = makeTab(10, [1], { name: "Stale Tab Name Should Not Be Manual" });

    // Slot 1a: tabManualTitle beats paneManualTitle and store
    const rTabManual = resolveTabTitle(
      {
        tab,
        tabManualTitle: "My Pinned Tab",
        panes: [{ pane: pane1, manualTitle: "My Pinned Pane", binding: makeBinding(1, 10, "conv-1") }],
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(rTabManual.title).toBe("My Pinned Tab");
    expect(rTabManual.source).toBe("manual");
    expect(rTabManual.isLocked).toBe(true);
    expect(rTabManual.subtitle).toBe("~/projects/api");

    // Slot 1b: focused paneManualTitle beats store when tabManualTitle is null
    const rPaneManual = resolveTabTitle(
      {
        tab,
        tabManualTitle: null,
        panes: [{ pane: pane1, manualTitle: "My Pinned Pane", binding: makeBinding(1, 10, "conv-1") }],
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(rPaneManual.title).toBe("My Pinned Pane");
    expect(rPaneManual.source).toBe("manual");
    expect(rPaneManual.isLocked).toBe(true);

    // Slot 2/3: Stored conversation title wins when no manual title (even though pane.name/tab.name are non-null!)
    const rStore = resolveTabTitle(
      {
        tab,
        tabManualTitle: null,
        panes: [{ pane: pane1, manualTitle: null, binding: makeBinding(1, 10, "conv-1") }],
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(rStore.title).toBe("Fix OAuth Flow");
    expect(rStore.source).toBe("generated");
    expect(rStore.isLocked).toBe(false);
    expect(rStore.subtitle).toBe("~/projects/api");

    // Fallback 3b: Agent-decorated terminal title when store has no visible title (e.g. mode=native hides background .generated)
    const rAgentTerm = resolveTabTitle(
      {
        tab,
        tabManualTitle: null,
        panes: [{ pane: pane1, binding: makeBinding(1, 10, "conv-1") }],
      },
      { store, mode: "native", homeDir: "/Users/dev" },
    );
    expect(rAgentTerm.title).toBe("Terminal Claude Topic");
    expect(rAgentTerm.source).toBe("terminal");
    expect(rAgentTerm.isNamed).toBe(true);

    // Mode off skips Fallback 3b (falls back to raw terminal program title)
    const rOff = resolveTabTitle(
      {
        tab,
        tabManualTitle: null,
        panes: [{ pane: pane1, binding: makeBinding(1, 10, "conv-1") }],
      },
      { store, mode: "off", homeDir: "/Users/dev" },
    );
    expect(rOff.title).toBe("✳ Terminal Claude Topic");
    expect(rOff.isNamed).toBe(false);

    // Unknown scope skips BOTH Slot 2/3 store AND Fallback 3b
    const rUnknown = resolvePaneTitle(
      {
        pane: pane1,
        binding: makeBinding(1, 10, "conv-1", { scope: { kind: "unknown", reason: "reconnecting" } }),
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(rUnknown.title).toBe("✳ Terminal Claude Topic");
    expect(rUnknown.isNamed).toBe(false);
  });

  test("supports split-tab sibling fallback (skipping manually named siblings) and remote/local fallbacks", () => {
    const store = createTitleStore({ storage: createMemoryStorageHost(), clock: createFakeClock() });
    const siblingKey: AgentConversationKey = {
      scope: { kind: "remote", host: "gpu-box" },
      agent: "codex",
      conversationId: "sib-1",
    };
    store.set(siblingKey, "Train Vision Model", "generated");

    const focusedShell = makePane({ id: 1, program: "zsh", title: "zsh", cwd: "/Users/dev/work", at_prompt: true });
    const pinnedSibling = makePane({ id: 2, program: "claude", title: "✳ Ignored", cwd: "/Users/dev/pinned", at_prompt: false });
    const agentSibling = makePane({ id: 3, program: "codex", title: "codex", cwd: "/home/ubuntu/vision", at_prompt: false });
    const tab = makeTab(20, [1, 2, 3]);

    const resolved = resolveTabTitle(
      {
        tab,
        panes: [
          { pane: focusedShell },
          { pane: pinnedSibling, manualTitle: "Pinned Sibling", binding: makeBinding(2, 20, "pinned-id") },
          { pane: agentSibling, binding: makeBinding(3, 20, "sib-1", { scope: { kind: "remote", host: "gpu-box" }, agent: "codex" }) },
        ],
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(resolved.title).toBe("Train Vision Model");
    expect(resolved.source).toBe("generated");
    expect(resolved.sourcePaneId).toBe(3);
    expect(resolved.subtitle).toBe("gpu-box › ~/vision");

    // Fallback 5: remote directory -> local directory -> process name -> "Terminal"
    const remoteDir = resolvePaneTitle(
      {
        pane: makePane({ id: 4, program: "zsh", title: "zsh", cwd: "/home/alice/service", at_prompt: true }),
        binding: makeBinding(4, 20, null, { scope: { kind: "remote", host: "prod-1" }, agent: null }),
      },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(remoteDir.title).toBe("prod-1 › ~/service");
    expect(remoteDir.subtitle).toBe("zsh");
    expect(remoteDir.source).toBe("fallback");

    const localDir = resolvePaneTitle(
      { pane: makePane({ id: 5, program: "zsh", title: "alice@mac:~/work/repo", cwd: "/Users/dev/work/repo", at_prompt: true }) },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(localDir.title).toBe("repo");
    expect(localDir.subtitle).toBe("zsh");

    const procOnly = resolvePaneTitle(
      { pane: makePane({ id: 6, program: "htop", title: "htop", cwd: "", at_prompt: false }) },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(procOnly.title).toBe("htop");
    expect(procOnly.subtitle).toBe("htop");

    const bareFallback = resolvePaneTitle(
      { pane: makePane({ id: 7, program: "", title: "", cwd: "", at_prompt: false }) },
      { store, mode: "generate", homeDir: "/Users/dev" },
    );
    expect(bareFallback.title).toBe("Terminal");
    expect(bareFallback.subtitle).toBe("Terminal");
    expect(formatScopeLocation("/home/bob/app", { kind: "remote", host: "box" })).toBe("box › ~/app");
  });
});

// ---------------------------------------------------------------------------
// 3. Coordinator Lifecycle: Grace Window, Retries, Coalescing & Throttling
// ---------------------------------------------------------------------------

describe("AiRenameCoordinator: triggers, grace window, coalescing, seed lanes & settle cooldown", () => {
  test("native title wins during working grace window without flashing .prompt or calling LLM; updates live on done", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Working" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "grace-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "grace-1", { activity: "Working" }));

    let reads = 0;
    h.agentSessions.seedHandler = async () => {
      reads += 1;
      if (reads <= 2) {
        return { firstPrompt: "Investigate slow SQL query on orders table", nativeTitle: null };
      }
      if (reads === 3) {
        return { firstPrompt: "Investigate slow SQL query on orders table", nativeTitle: "Orders SQL Perf" };
      }
      return { firstPrompt: "Investigate slow SQL query on orders table", nativeTitle: "CLI Renamed SQL", isUserRenamed: true };
    };

    h.coordinator.enable();
    // Attempt 1 at 1s: prompt seen, native null -> grace window holds off .prompt & LLM!
    await h.clock.advanceBy(1_000);
    expect(reads).toBe(1);
    expect(h.titleStore.get(key)).toBeNull();
    expect(h.model.requests).toHaveLength(0);

    // Attempt 2 at +2s: still in grace window (attempt 1 - 0 = 1 < 2) -> still no .prompt flash or LLM
    await h.clock.advanceBy(2_000);
    expect(reads).toBe(2);
    expect(h.titleStore.get(key)).toBeNull();
    expect(h.model.requests).toHaveLength(0);

    // Attempt 3 at +4s: native title arrives -> stored as native, zero LLM calls!
    await h.clock.advanceBy(4_000);
    expect(reads).toBe(3);
    expect(h.titleStore.get(key)?.title).toBe("Orders SQL Perf");
    expect(h.titleStore.get(key)?.source).toBe("native");
    expect(h.model.requests).toHaveLength(0);

    // Later `.done` turn picks up live CLI `/rename` immediately at [0s]
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();
    expect(reads).toBe(4);
    expect(h.titleStore.get(key)?.title).toBe("CLI Renamed SQL");
    expect(h.titleStore.get(key)?.source).toBe("native");
    expect(h.model.requests).toHaveLength(0);
  });

  test("summarizes opening prompt once after grace window, ignores later done without native, upgrades on /rename", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Working" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "once-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "once-1", { activity: "Working" }));

    let seed: ConversationTitleSeed = { firstPrompt: "Refactor Redis cache invalidation logic" };
    h.agentSessions.seedHandler = async () => seed;
    h.model.handler = async () => ({ status: "ok", title: "Redis Cache Refactor" });

    h.coordinator.enable();
    // 1s + 2s + 4s -> 3rd attempt exhausts nativeGraceAttempts=2 and invokes LLM once
    await h.clock.advanceBy(7_000);
    expect(h.model.requests).toHaveLength(1);
    expect(h.titleStore.get(key)?.title).toBe("Redis Cache Refactor");
    expect(h.titleStore.get(key)?.source).toBe("generated");

    // Later `.done` turn with no native title does NOT regenerate via LLM
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();
    expect(h.model.requests).toHaveLength(1);

    // Later `.done` turn WITH CLI `/rename` upgrades `.generated` -> `.native`
    seed = { firstPrompt: "Refactor Redis cache invalidation logic", nativeTitle: "Redis v2 Cleanup", isUserRenamed: true };
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();
    expect(h.titleStore.get(key)?.title).toBe("Redis v2 Cleanup");
    expect(h.titleStore.get(key)?.source).toBe("native");
    expect(h.model.requests).toHaveLength(1);
  });

  test("coalesces same conversation across multiple panes/tabs, and cancels only when LAST owner closes", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Done" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2])],
      panes: [p1, p2],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "shared-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "shared-1", { activity: "Done" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "shared-1", { activity: "Done" }));

    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Debug websocket reconnect backoff" });
    const llmGate = createDeferred<TitleGenerationOutcome>();
    let capturedSignal: AbortSignal | undefined;
    h.model.handler = async (req) => {
      capturedSignal = req.signal;
      return llmGate.promise;
    };

    h.coordinator.enable();
    await flushMicrotasks();

    // ONE seed fetch + ONE LLM call serves both panes!
    expect(h.agentSessions.fetchCalls).toHaveLength(1);
    expect(h.model.requests).toHaveLength(1);
    expect(h.coordinator.status().generatingCount).toBe(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Closing pane 1 (1 of 2 owners) MUST NOT abort the shared flight!
    h.coordinator.releaseOwner(1);
    expect(capturedSignal?.aborted).toBe(false);
    expect(h.coordinator.status().generatingCount).toBe(1);

    // Closing pane 2 (LAST owner) via workspace model removal IMMEDIATELY aborts the shared flight!
    h.workspace.setModel(makeModel([], []));
    await h.clock.advanceBy(0);
    expect(capturedSignal?.aborted).toBe(true);
    expect(h.coordinator.status().generatingCount).toBe(0);

    // Resolving late promise after abort does NOT write to store!
    llmGate.resolve({ status: "ok", title: "Should Not Write" });
    await flushMicrotasks();
    expect(h.titleStore.get(key)).toBeNull();
  });

  test("serializes seed reads per host (`seedLanes`) while running different hosts concurrently", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Done" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const p3 = makePane({ id: 3, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2]), makeTab(30, [3])],
      panes: [p1, p2, p3],
    });
    h.agentSessions.setBinding(1, makeBinding(1, 10, "a1", { scope: { kind: "remote", host: "hostA" }, activity: "Done" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "a2", { scope: { kind: "remote", host: "hostA" }, activity: "Done" }));
    h.agentSessions.setBinding(3, makeBinding(3, 30, "b1", { scope: { kind: "remote", host: "hostB" }, activity: "Done" }));

    const activePerHost = new Map<string, number>();
    const maxPerHost = new Map<string, number>();
    const gates = new Map<string, Deferred<ConversationTitleSeed | null>>();
    const started: string[] = [];

    h.agentSessions.seedHandler = async (key) => {
      const host = key.scope.kind === "remote" ? key.scope.host : "local";
      const cur = (activePerHost.get(host) ?? 0) + 1;
      activePerHost.set(host, cur);
      maxPerHost.set(host, Math.max(maxPerHost.get(host) ?? 0, cur));
      started.push(key.conversationId);

      const gate = createDeferred<ConversationTitleSeed | null>();
      gates.set(key.conversationId, gate);
      try {
        return await gate.promise;
      } finally {
        activePerHost.set(host, (activePerHost.get(host) ?? 1) - 1);
      }
    };

    h.coordinator.enable();
    await flushMicrotasks();

    // `a1` (hostA) and `b1` (hostB) start concurrently; `a2` (hostA) waits behind `a1`!
    expect(started).toContain("a1");
    expect(started).toContain("b1");
    expect(started).not.toContain("a2");
    expect(maxPerHost.get("hostA")).toBe(1);

    gates.get("a1")!.resolve({ nativeTitle: "HostA First" });
    await flushMicrotasks();
    expect(started).toContain("a2");
    expect(maxPerHost.get("hostA")).toBe(1);

    gates.get("a2")!.resolve({ nativeTitle: "HostA Second" });
    gates.get("b1")!.resolve({ nativeTitle: "HostB First" });
    await flushMicrotasks();

    expect(h.titleStore.get({ scope: { kind: "remote", host: "hostA" }, agent: "claude", conversationId: "a1" })?.title).toBe("HostA First");
    expect(h.titleStore.get({ scope: { kind: "remote", host: "hostA" }, agent: "claude", conversationId: "a2" })?.title).toBe("HostA Second");
    expect(h.titleStore.get({ scope: { kind: "remote", host: "hostB" }, agent: "claude", conversationId: "b1" })?.title).toBe("HostB First");
  });

  test("schedules [0s] follow-up when .done arrives mid-flight, and rejected_or_cancelled never sets settledAt", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "mid-done" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "mid-done", { activity: "Done" }));

    let seedReads = 0;
    h.agentSessions.seedHandler = async () => {
      seedReads += 1;
      if (seedReads === 1) return { firstPrompt: "Build payment retry queue" };
      return { firstPrompt: "Build payment retry queue", nativeTitle: "Payment Retry Queue", isUserRenamed: true };
    };

    const llmGate = createDeferred<TitleGenerationOutcome>();
    h.model.handler = async () => llmGate.promise;

    h.coordinator.enable();
    await flushMicrotasks();
    expect(seedReads).toBe(1);
    expect(h.model.requests).toHaveLength(1);

    // `.done` arrives while LLM is in-flight -> sets sawCompletedTurn = true
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();

    // First flight resolves with `rejected_or_cancelled` (e.g. queue shed):
    // MUST NOT set settledAt AND follow-up [0s] `.done` pass immediately picks up native title!
    llmGate.resolve({ status: "rejected_or_cancelled", reason: "queue full" });
    await flushMicrotasks();

    expect(seedReads).toBe(2);
    expect(h.titleStore.get(key)?.title).toBe("Payment Retry Queue");
    expect(h.titleStore.get(key)?.source).toBe("native");

    // Also verify settle cooldown blocks repeat bound reads after `error`, but NOT after `rejected_or_cancelled`
    const h2 = createHarness({
      panes: [makePane({ id: 2, program: "claude", activity: "Idle" })],
    });
    h2.agentSessions.setBinding(2, makeBinding(2, 10, "settle-1", { activity: "Idle" }));
    h2.agentSessions.seedHandler = async () => ({ firstPrompt: "Debug crash on startup" });

    let modeOutcome: TitleGenerationOutcome = { status: "rejected_or_cancelled", reason: "shed" };
    h2.model.handler = async () => modeOutcome;

    h2.coordinator.enable();
    await h2.clock.advanceBy(1_000);
    expect(h2.model.requests).toHaveLength(1);

    // Because outcome was `rejected_or_cancelled`, settledAt was NOT set -> next trigger retries!
    modeOutcome = { status: "error", reason: "HTTP 500" };
    h2.workspace.emitPaneEvent({ type: "activity", pane: 2, activity: "Working", message: null });
    await h2.clock.advanceBy(1_000);
    expect(h2.model.requests).toHaveLength(2);

    // Now `error` DID set settledAt (600s) -> another `.working` within cooldown is throttled!
    h2.workspace.emitPaneEvent({ type: "activity", pane: 2, activity: "Idle", message: null });
    h2.workspace.emitPaneEvent({ type: "activity", pane: 2, activity: "Working", message: null });
    await h2.clock.advanceBy(30_000);
    expect(h2.model.requests).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 4. Manual Lock, Late AI Race Guard, Forced Regenerate & Restore Auto-Naming
// ---------------------------------------------------------------------------

describe("AiRenameCoordinator: manual lock, late AI race, forced regenerate & restore auto-naming", () => {
  test("drops late background AI response when user manually renames tab mid-flight", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "race-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "race-1", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Migrate database to Postgres 17" });

    const llmGate = createDeferred<TitleGenerationOutcome>();
    h.model.handler = async () => llmGate.promise;

    h.coordinator.enable();
    await flushMicrotasks();
    expect(h.model.requests).toHaveLength(1);

    // User manually renames/locks tab WHILE LLM request is still in-flight!
    await h.coordinator.lockManualTitle(10, "Pinned DB Migration");

    // Late AI response arrives after manual lock -> MUST be dropped and never overwrite manual title!
    llmGate.resolve({ status: "ok", title: "Late AI Title" });
    await flushMicrotasks();

    expect(h.titleStore.get(key)).toBeNull();
    const resolved = h.coordinator.resolveTabTitle(10);
    expect(resolved.title).toBe("Pinned DB Migration");
    expect(resolved.source).toBe("manual");
    expect(resolved.isLocked).toBe(true);
  });

  test("manual lock skips LLM (stores .prompt fallback only) until restoreAutoNaming unlocks and re-evaluates", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "unlock-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "unlock-1", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Please help me fix CI flakiness in webkit tests" });
    h.model.handler = async () => ({ status: "ok", title: "Fix WebKit CI Flake" });

    // Lock before enabling
    h.titleSlots.setTabManualTitle(10, "User Custom Name");
    h.titleSlots.setTabManualLocked(10, true);

    h.coordinator.enable();
    await flushMicrotasks();

    // Skips LLM while locked, stores sanitized `.prompt` fallback, displays manual title
    expect(h.model.requests).toHaveLength(0);
    expect(h.titleStore.get(key)?.source).toBe("prompt");
    expect(h.coordinator.resolveTabTitle(10).title).toBe("User Custom Name");

    // Restore automatic naming via focused-tab helper clears manual override, unlocks, notifies host, and upgrades `.prompt` -> `.generated`!
    const restored = await h.coordinator.restoreAutoNamingFocusedTab();
    await flushMicrotasks();

    expect(restored.ok).toBe(true);
    expect(restored.clearedManualTitle).toBe(true);
    expect(restored.unlocked).toBe(true);
    expect(restored.triggeredRegenerate).toBe(true);
    expect(h.titleSlots.getTabManualTitle(10)).toBeNull();
    expect(h.titleSlots.isTabManualLocked(10)).toBe(false);
    expect(h.titleSlots.notifications.some((n) => n.reason === "restored_auto")).toBe(true);

    expect(h.model.requests).toHaveLength(1);
    expect(h.titleStore.get(key)?.title).toBe("Fix WebKit CI Flake");
    expect(h.coordinator.resolveTabTitle(10).title).toBe("Fix WebKit CI Flake");
    expect(h.coordinator.resolveTabTitle(10).isLocked).toBe(false);
  });

  test("coalesced forced regenerate retries once when the underlying in-flight background call fails", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "retry-force" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "retry-force", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Implement streaming diff viewer" });

    const bgGate = createDeferred<TitleGenerationOutcome>();
    let call = 0;
    h.model.handler = async (req) => {
      call += 1;
      if (call === 1) return bgGate.promise;
      expect(req.force).toBe(true);
      return { status: "ok", title: "Streaming Diff Viewer" };
    };

    h.coordinator.enable();
    await flushMicrotasks();
    expect(call).toBe(1);

    const forcedPromise = h.coordinator.regenerateFocusedTab();
    await flushMicrotasks();
    // Coalesced onto in-flight call #1
    expect(call).toBe(1);

    // Background call #1 fails -> pendingForcedRetry automatically fires forced retry #2 and succeeds!
    bgGate.resolve({ status: "rejected_or_cancelled", reason: "background shed" });
    const res = await forcedPromise;

    expect(call).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.title).toBe("Streaming Diff Viewer");
    expect(h.titleSlots.getTabManualTitle(10)).toBeNull();
    expect(h.titleStore.get(key)?.title).toBe("Streaming Diff Viewer");
  });

  test("coalesces manual regenerateTab onto in-flight LLM call, tracks manualRenamingTabIds separately, and preserves manual override on failure", async () => {
    const p1 = makePane({ id: 1, program: "zsh", activity: "Idle" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1, 2])],
      panes: [p1, p2],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "split-1" };
    // Focused pane 1 is an unbound shell; sibling pane 2 is a bound agent
    h.agentSessions.setBinding(2, makeBinding(2, 10, "split-1", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Add dark theme tokens to settings page" });

    const llmGate = createDeferred<TitleGenerationOutcome>();
    h.model.handler = async () => llmGate.promise;

    h.coordinator.enable();
    await flushMicrotasks();

    // Background sibling generation tracks `generatingKeys` WITHOUT setting `manualRenamingTabIds`!
    expect(h.model.requests).toHaveLength(1);
    expect(h.coordinator.status().generatingCount).toBe(1);
    expect(h.coordinator.status().manualRenamingTabIds).toEqual([]);

    // Trigger manual regeneration while the background call is in flight.
    const regenPromise = h.coordinator.regenerateTab(10);
    await flushMicrotasks();

    // Coalesced onto existing in-flight LLM call (ZERO duplicate LLM calls!), and `manualRenamingTabIds` includes 10
    expect(h.model.requests).toHaveLength(1);
    expect(h.coordinator.status().manualRenamingTabIds).toEqual([10]);

    // One response updates the display title only.
    llmGate.resolve({ status: "ok", title: "Settings Dark Tokens" });
    const regenResult = await regenPromise;
    expect(regenResult.ok).toBe(true);
    expect(regenResult.title).toBe("Settings Dark Tokens");
    expect(regenResult.processedPaneIds).toEqual([2]);
    expect(h.titleSlots.getTabManualTitle(10)).toBeNull();
    expect(h.coordinator.status().manualRenamingTabIds).toEqual([]);
    expect(h.titleStore.get(key)?.isUserRequested).toBe(true);

    // Now test FAILED forced rename preserves both tabManualTitle AND paneManualTitle intact!
    h.titleSlots.setTabManualTitle(10, "Keep Tab Manual");
    h.titleSlots.setPaneManualTitle(2, "Keep Pane Manual");
    h.model.handler = async () => ({ status: "unconfigured", reason: "No route" });

    const failResult = await h.coordinator.regenerateTab(10);
    expect(failResult.ok).toBe(false);
    expect(failResult.processedPaneIds).toEqual([]);
    expect(h.model.requests).toHaveLength(1);
    expect(h.titleSlots.getTabManualTitle(10)).toBe("Keep Tab Manual");
    expect(h.titleSlots.getPaneManualTitle(2)).toBe("Keep Pane Manual");
  });

  test("regenerate never clears a manual name, including one set while awaiting the model", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "codex", activity: "Idle" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "codex", conversationId: "forced-late" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "forced-late", { agent: "codex" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Review cache" });
    const gate = createDeferred<TitleGenerationOutcome>();
    h.model.handler = async () => gate.promise;
    h.coordinator.enable();
    const pending = h.coordinator.regenerateFocusedTab();
    await flushMicrotasks();
    expect(h.model.requests).toHaveLength(1);
    h.titleSlots.setTabManualTitle(10, "Pinned tab");
    h.titleSlots.setPaneManualTitle(1, "Pinned pane");
    gate.resolve({ status: "ok", title: "Late model title" });
    expect((await pending).ok).toBe(false);
    expect(h.titleStore.get(key)).toBeNull();
    expect(h.coordinator.resolveTabTitle(10).title).toBe("Pinned tab");
    expect(h.coordinator.resolvePaneTitle(1).title).toBe("Pinned pane");
    expect((await h.coordinator.regenerateFocusedTab()).ok).toBe(false);
    expect(h.model.requests).toHaveLength(1);
    await h.coordinator.restoreAutoNamingFocusedTab();
    expect(h.titleSlots.getTabManualTitle(10)).toBeNull();
    expect(h.titleSlots.getPaneManualTitle(1)).toBe("Pinned pane");
    await h.coordinator.restoreAutoNamingFocusedTab();
    expect(h.titleSlots.getPaneManualTitle(1)).toBeNull();
    h.coordinator.dispose();
  });

  test("offline forced rename (seed === null) never feeds existing .generated back to LLM or clobbers it", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Idle" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "offline-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "offline-1"));
    h.titleStore.set(key, "Existing Good AI Title", "generated");
    h.agentSessions.seedHandler = async () => null;

    h.coordinator.enable();
    const res = await h.coordinator.regenerateTab(10);

    expect(res.ok).toBe(false);
    expect(h.model.requests).toHaveLength(0);
    expect(h.titleStore.get(key)?.title).toBe("Existing Good AI Title");
    expect(h.titleStore.get(key)?.source).toBe("generated");
  });

  test("batch regenerateAllTabs skips manually named tabs and preserves pinned pane titles; canAutoRenameTab rejects shells/unknown", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Idle" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Idle" });
    const p3 = makePane({ id: 3, program: "claude", activity: "Idle" });
    const p4 = makePane({ id: 4, program: "zsh", activity: "Idle" });
    const p5 = makePane({ id: 5, program: "claude", activity: "Idle" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2, 3]), makeTab(30, [4]), makeTab(40, [5])],
      panes: [p1, p2, p3, p4, p5],
    });

    h.agentSessions.setBinding(1, makeBinding(1, 10, "t1"));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "t2-pinned"));
    h.agentSessions.setBinding(3, makeBinding(3, 20, "t2-free"));
    h.agentSessions.setBinding(5, makeBinding(5, 40, "t4-unknown", { scope: { kind: "unknown" } }));

    h.titleSlots.setTabManualTitle(10, "Pinned Tab 10");
    h.titleSlots.setPaneManualTitle(2, "Pinned Pane 2");

    h.agentSessions.seedHandler = async (k) => ({ firstPrompt: `Prompt for ${k.conversationId}` });
    h.model.handler = async (req) => ({ status: "ok", title: `AI ${req.firstPrompt?.slice(-7)}` });

    expect(h.coordinator.canAutoRenameTab(10)).toBe(true);
    expect(h.coordinator.canAutoRenameTab(20)).toBe(true);
    expect(h.coordinator.canAutoRenameTab(30)).toBe(false); // plain shell
    expect(h.coordinator.canAutoRenameTab(40)).toBe(false); // unknown scope

    h.coordinator.enable();
    const results = await h.coordinator.regenerateAllTabs();

    // Only Tab 20 ran, and ONLY its unpinned sibling pane 3 was processed!
    expect(results).toHaveLength(1);
    expect(results[0]?.tabId).toBe(20);
    expect(results[0]?.processedPaneIds).toEqual([3]);
    expect(h.titleSlots.getTabManualTitle(10)).toBe("Pinned Tab 10");
    expect(h.titleSlots.getPaneManualTitle(2)).toBe("Pinned Pane 2");
  });
});

// ---------------------------------------------------------------------------
// 5. AlwaysUseAI, Mode/Language Switch, Epoch Guard & Agent Switch/Restore
// ---------------------------------------------------------------------------

describe("AiRenameCoordinator: alwaysUseAI, language switch, epoch guard & agent lifecycle", () => {
  test("alwaysUseAI rewrites auto-native titles while CLI /rename (isUserRenamed) still wins, and native mode restores .native", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Done" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2])],
      panes: [p1, p2],
      config: { mode: "generate", alwaysUseAI: true },
    });
    const autoKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "auto-nat" };
    const cliKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "cli-nat" };

    h.agentSessions.setBinding(1, makeBinding(1, 10, "auto-nat", { activity: "Done" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "cli-nat", { activity: "Done" }));

    h.agentSessions.seedHandler = async (k) => {
      if (k.conversationId === "auto-nat") {
        return {
          firstPrompt: "Build streaming markdown renderer",
          nativeTitle: "Very Long Automatic Native Title From Agent",
          isUserRenamed: false,
        };
      }
      return {
        firstPrompt: "Fix auth",
        nativeTitle: "User Explicit CLI Rename",
        isUserRenamed: true,
      };
    };
    h.model.handler = async () => ({ status: "ok", title: "Markdown Streamer" });

    h.coordinator.enable();
    await flushMicrotasks();

    // Auto-native was shortened via AI (with firstPrompt preferred & supersededNativeTitle recorded)
    expect(h.model.requests).toHaveLength(1);
    expect(h.model.requests[0]?.firstPrompt).toBe("Build streaming markdown renderer");
    expect(h.model.requests[0]?.nativeTitle).toBe("Very Long Automatic Native Title From Agent");
    expect(h.titleStore.get(autoKey)?.title).toBe("Markdown Streamer");
    expect(h.titleStore.get(autoKey)?.supersededNativeTitle).toBe("Very Long Automatic Native Title From Agent");

    // Explicit CLI `/rename` bypassed AI completely and won as `.native`!
    expect(h.titleStore.get(cliKey)?.title).toBe("User Explicit CLI Rename");
    expect(h.titleStore.get(cliKey)?.source).toBe("native");

    // Later `.done` turn with unchanged auto-native neither calls LLM nor reverts
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();
    expect(h.model.requests).toHaveLength(1);
    expect(h.titleStore.get(autoKey)?.title).toBe("Markdown Streamer");

    // Switching mode back to `native` immediately hides background `.generated` and restores `.native`!
    h.configStore.setMode("native");
    await flushMicrotasks();
    expect(h.titleStore.get(autoKey)?.source).toBe("native");
    expect(h.titleStore.get(autoKey)?.title).toBe("Very Long Automatic Native Title From Agent");

    // Enabling `alwaysUseAI` upgrades cached `.native` even when transcript is unreachable (`seed === null`)!
    h.agentSessions.seedHandler = async () => null;
    h.model.handler = async (req) => ({ status: "ok", title: `Short: ${req.nativeTitle?.slice(0, 9)}` });
    h.configStore.setMode("generate");
    await flushMicrotasks();
    expect(h.titleStore.get(autoKey)?.source).toBe("generated");
    expect(h.titleStore.get(autoKey)?.title).toBe("Short: Very Long");
  });

  test("language switch localizes non-CJK .generated to zh-CN and avoids looping on ASCII-only results like OAuth2 PKCE", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
      config: { language: "en" },
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "lang-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "lang-1", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Implement OAuth2 PKCE login flow" });

    let callNum = 0;
    h.model.handler = async (req) => {
      callNum += 1;
      if (req.language === "en") return { status: "ok", title: "OAuth2 Login" };
      // Chinese localization returns ASCII-only technical title
      return { status: "ok", title: "OAuth2 PKCE" };
    };

    h.coordinator.enable();
    await flushMicrotasks();
    expect(h.titleStore.get(key)?.title).toBe("OAuth2 Login");
    expect(callNum).toBe(1);

    // Switch to zh-CN -> invalidates settledAt, calls modelGenerator.onConfigChanged, localizes!
    h.configStore.setLanguage("zh-CN");
    await flushMicrotasks();
    expect(h.model.configChangedCalls).toBe(1);
    expect(callNum).toBe(2);
    expect(h.titleStore.get(key)?.title).toBe("OAuth2 PKCE");

    // Subsequent `.done` turn MUST NOT loop on ASCII-only `"OAuth2 PKCE"`!
    h.workspace.emitPaneEvent({ type: "activity", pane: 1, activity: "Done", message: null });
    await flushMicrotasks();
    expect(callNum).toBe(2);
  });

  test("mid-flight config switch drops stale epoch completion and runs one fresh pass on new config", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
      config: { language: "en" },
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "epoch-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "epoch-1", { activity: "Done" }));
    h.agentSessions.seedHandler = async () => ({ firstPrompt: "Optimize bundle tree shaking" });

    const firstGate = createDeferred<TitleGenerationOutcome>();
    h.model.handler = async (req) => {
      if (req.language === "en") return firstGate.promise;
      return { status: "ok", title: "优化打包裁剪" };
    };

    h.coordinator.enable();
    await flushMicrotasks();
    expect(h.model.requests).toHaveLength(1);

    // Switch language mid-flight -> increments configurationEpoch!
    h.configStore.setLanguage("zh-CN");
    await flushMicrotasks();

    // First (stale epoch) response arrives -> MUST be dropped, triggering one fresh zh-CN pass!
    firstGate.resolve({ status: "ok", title: "Stale English Title" });
    await flushMicrotasks();

    expect(h.model.requests).toHaveLength(2);
    expect(h.model.requests[1]?.language).toBe("zh-CN");
    expect(h.titleStore.get(key)?.title).toBe("优化打包裁剪");
  });

  test("handles agent switch, restart, and restored old session cleanly", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const oldKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "old-sess" };
    const newKey: AgentConversationKey = { scope: { kind: "local" }, agent: "codex", conversationId: "new-sess" };
    const restoredKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "ancient-2024" };

    h.agentSessions.setBinding(1, makeBinding(1, 10, "old-sess", { activity: "Done" }));
    h.agentSessions.seedHandler = async (k) => {
      if (k.conversationId === "old-sess") return { firstPrompt: "Old session work" };
      if (k.conversationId === "new-sess") return { nativeTitle: "Fresh Codex Session" };
      return { nativeTitle: "Restored 60-Day Session" };
    };

    const oldGate = createDeferred<TitleGenerationOutcome>();
    let oldSignal: AbortSignal | undefined;
    h.model.handler = async (req) => {
      oldSignal = req.signal;
      return oldGate.promise;
    };

    h.coordinator.enable();
    await flushMicrotasks();
    expect(oldSignal?.aborted).toBe(false);

    // Agent switches/restarts on pane 1 -> aborts old flight and resolves new conversation!
    h.agentSessions.setBinding(1, makeBinding(1, 10, "new-sess", { agent: "codex", activity: "Done" }), true);
    await flushMicrotasks();

    expect(oldSignal?.aborted).toBe(true);
    oldGate.resolve({ status: "ok", title: "Late Old Title" });
    await flushMicrotasks();
    expect(h.titleStore.get(oldKey)).toBeNull();
    expect(h.titleStore.get(newKey)?.title).toBe("Fresh Codex Session");

    // Restored session of any age (`restored: true`) resolves immediately at [0s]!
    h.agentSessions.setBinding(1, makeBinding(1, 10, "ancient-2024", { restored: true, activity: "Idle" }), true);
    await flushMicrotasks();
    expect(h.titleStore.get(restoredKey)?.title).toBe("Restored 60-Day Session");
  });

  test("cancels forcedWaiters for a pane switching conversations even while another owner stays on the old flight", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Done" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2])],
      panes: [p1, p2],
    });
    const sharedKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "shared-wait" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "shared-wait", { activity: "Done" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "shared-wait", { activity: "Done" }));

    h.agentSessions.seedHandler = async (k) =>
      k.conversationId === "shared-wait"
        ? { firstPrompt: "Shared session work" }
        : { nativeTitle: "Switched New Session" };

    const gate = createDeferred<TitleGenerationOutcome>();
    let sharedSignal: AbortSignal | undefined;
    h.model.handler = async (req) => {
      sharedSignal = req.signal;
      return gate.promise;
    };

    h.coordinator.enable();
    await flushMicrotasks();

    // Pane 1 starts a forced regenerate (coalesces onto shared flight owned by panes 1 and 2)
    const regenP1 = h.coordinator.regenerateTab(10);
    await flushMicrotasks();

    // Pane 1 switches to a brand-new conversation while Pane 2 still owns `shared-wait`!
    h.agentSessions.setBinding(1, makeBinding(1, 10, "new-conv", { activity: "Done" }), true);

    // Pane 1's forced waiter resolves cleanly as cancelled (no hung promise!), while shared flight keeps running for Pane 2!
    const p1Result = await regenP1;
    expect(p1Result.ok).toBe(false);
    expect(p1Result.outcome).toBe("rejected_or_cancelled");
    expect(sharedSignal?.aborted).toBe(false);

    // Completing the shared flight still populates Pane 2's conversation!
    gate.resolve({ status: "ok", title: "Shared Completed" });
    await flushMicrotasks();
    expect(h.titleStore.get(sharedKey)?.title).toBe("Shared Completed");
  });
});

// ---------------------------------------------------------------------------
// 6. Local vs Remote vs Unknown Scope Isolation, Error Fallbacks & Teardown
// ---------------------------------------------------------------------------

describe("AiRenameCoordinator: scope isolation, error local fallback & clean teardown", () => {
  test("strictly isolates same conversationId across local, remote:hostA, remote:hostB, and stays conservative on unknown scope", async () => {
    const p1 = makePane({ id: 1, program: "claude", cwd: "/Users/dev/local-repo", activity: "Done" });
    const p2 = makePane({ id: 2, program: "claude", cwd: "/home/dev/a-repo", activity: "Done" });
    const p3 = makePane({ id: 3, program: "claude", cwd: "/home/dev/b-repo", activity: "Done" });
    const p4 = makePane({ id: 4, program: "claude", cwd: "/Users/dev/unknown-repo", title: "Claude Code", activity: "Done" });

    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2]), makeTab(30, [3]), makeTab(40, [4])],
      panes: [p1, p2, p3, p4],
    });

    h.agentSessions.setBinding(1, makeBinding(1, 10, "sess-1", { scope: { kind: "local" }, activity: "Done" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "sess-1", { scope: { kind: "remote", host: "hostA" }, activity: "Done" }));
    h.agentSessions.setBinding(3, makeBinding(3, 30, "sess-1", { scope: { kind: "remote", host: "hostB" }, activity: "Done" }));
    h.agentSessions.setBinding(4, makeBinding(4, 40, "sess-1", { scope: { kind: "unknown", reason: "ssh_reconnecting" }, activity: "Done" }));

    h.agentSessions.seedHandler = async (key) => {
      if (key.scope.kind === "local") return { nativeTitle: "Local Task" };
      if (key.scope.host === "hostA") return { nativeTitle: "Host A Task" };
      return { nativeTitle: "Host B Task" };
    };

    h.coordinator.enable();
    await flushMicrotasks();

    // Only 3 verified scopes were fetched; unknown scope NEVER fetched!
    expect(h.agentSessions.fetchCalls).toHaveLength(3);
    expect(h.coordinator.resolveTabTitle(10).title).toBe("Local Task");
    expect(h.coordinator.resolveTabTitle(20).title).toBe("Host A Task");
    expect(h.coordinator.resolveTabTitle(20).subtitle).toBe("hostA › ~/a-repo");
    expect(h.coordinator.resolveTabTitle(30).title).toBe("Host B Task");
    expect(h.coordinator.resolveTabTitle(30).subtitle).toBe("hostB › ~/b-repo");

    // Unknown scope falls back safely to terminal/path without cross-reading local or remote!
    expect(h.coordinator.resolveTabTitle(40).title).toBe("Claude Code");
    expect(h.coordinator.resolveTabTitle(40).isNamed).toBe(false);
  });

  test("falls back to secret-redacted local prompt title and records lastError on timeout, error, disabled, and unconfigured", async () => {
    const outcomes: Array<{ outcome: TitleGenerationOutcome; expectedCode: string }> = [
      { outcome: { status: "timeout", reason: "Timed out after 15s" }, expectedCode: "timeout" },
      { outcome: { status: "error", httpStatus: 500, reason: "Internal Server Error" }, expectedCode: "unknown" },
      { outcome: { status: "disabled", reason: "Service disabled" }, expectedCode: "unconfigured" },
      { outcome: { status: "unconfigured", reason: "No route configured" }, expectedCode: "unconfigured" },
    ];

    for (let i = 0; i < outcomes.length; i += 1) {
      const { outcome, expectedCode } = outcomes[i]!;
      const h = createHarness({
        panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
      });
      const convId = `fallback-${i}`;
      const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: convId };
      h.agentSessions.setBinding(1, makeBinding(1, 10, convId, { activity: "Done" }));
      h.agentSessions.seedHandler = async () => ({
        firstPrompt: "Please help fix token sk-proj-SecretKey1234567890123456 auth bug",
      });
      h.model.handler = async () => outcome;

      h.coordinator.enable();
      await flushMicrotasks();

      const stored = h.titleStore.get(key);
      expect(stored?.source).toBe("prompt");
      expect(stored?.title).toBeDefined();
      expect(stored?.title).not.toContain("sk-proj-SecretKey1234567890123456");
      expect(h.coordinator.status().lastError?.code).toBe(expectedCode);

      // Existing `.generated` is NEVER clobbered when a later failure occurs!
      h.titleStore.set(key, "Preserved AI Title", "generated");
      h.coordinator.invalidateSettledState();
      const manualFail = await h.coordinator.regenerateTab(10);
      expect(manualFail.ok).toBe(false);
      expect(h.titleStore.get(key)?.title).toBe("Preserved AI Title");
      expect(h.titleStore.get(key)?.source).toBe("generated");
      h.coordinator.dispose();
    }

    // Also verify uncaught generator exception never throws and falls back cleanly.
    const hErr = createHarness({
      panes: [makePane({ id: 1, program: "claude", activity: "Done" })],
    });
    const errKey: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "throws-1" };
    hErr.agentSessions.setBinding(1, makeBinding(1, 10, "throws-1", { activity: "Done" }));
    hErr.agentSessions.seedHandler = async () => ({ firstPrompt: "Diagnose memory leak in renderer" });
    hErr.model.handler = async () => {
      throw new Error("boom network crash");
    };
    hErr.coordinator.enable();
    await flushMicrotasks();
    expect(hErr.titleStore.get(errKey)?.source).toBe("prompt");
    expect(hErr.titleStore.get(errKey)?.title).toBe("Diagnose memory leak in renderer");
    expect(hErr.coordinator.status().lastError?.message).toContain("boom network crash");
    hErr.coordinator.dispose();
  });

  test("disable() and dispose() cleanly unsubscribe ALL listeners, clear ALL timers, abort in-flight requests, and allow re-enable after disable()", async () => {
    const p1 = makePane({ id: 1, program: "claude", activity: "Working" });
    const p2 = makePane({ id: 2, program: "claude", activity: "Done" });
    const h = createHarness({
      tabs: [makeTab(10, [1]), makeTab(20, [2])],
      panes: [p1, p2],
    });
    h.agentSessions.setBinding(1, makeBinding(1, 10, "timer-conv", { activity: "Working" }));
    h.agentSessions.setBinding(2, makeBinding(2, 20, "inflight-conv", { activity: "Done" }));

    h.agentSessions.seedHandler = async (k) => ({ firstPrompt: `Work for ${k.conversationId}` });
    const inflightGate = createDeferred<TitleGenerationOutcome>();
    let inflightSignal: AbortSignal | undefined;
    h.model.handler = async (req) => {
      inflightSignal = req.signal;
      return inflightGate.promise;
    };

    // Spy on configStore subscriber count via wrapping subscribe
    let configListenerCount = 0;
    const origSubscribe = h.configStore.subscribe;
    const wrappedConfigStore: AiRenameConfigStore = {
      ...h.configStore,
      subscribe: (listener) => {
        configListenerCount += 1;
        const unsub = origSubscribe(listener);
        let removed = false;
        return () => {
          if (!removed) {
            removed = true;
            configListenerCount -= 1;
          }
          unsub();
        };
      },
    };

    const coordinator = createAiRenameCoordinator({
      workspace: h.workspace,
      titleSlots: h.titleSlots,
      agentSessions: h.agentSessions,
      configStore: wrappedConfigStore,
      titleStore: h.titleStore,
      modelGenerator: h.model,
      clock: h.clock,
      homeDir: "/Users/dev",
    });

    coordinator.enable();
    await flushMicrotasks();

    expect(coordinator.isEnabled()).toBe(true);
    expect(h.workspace.modelListeners.size).toBe(1);
    expect(h.workspace.paneEventListeners.size).toBe(1);
    expect(h.agentSessions.bindingListeners.size).toBe(1);
    expect(configListenerCount).toBe(1);
    expect(h.clock.activeTimerCount()).toBeGreaterThan(0); // pane 1 retry timer active
    expect(inflightSignal?.aborted).toBe(false); // pane 2 LLM in-flight

    // disable() tears down EVERYTHING cleanly!
    coordinator.disable();
    expect(coordinator.isEnabled()).toBe(false);
    expect(h.workspace.modelListeners.size).toBe(0);
    expect(h.workspace.paneEventListeners.size).toBe(0);
    expect(h.agentSessions.bindingListeners.size).toBe(0);
    expect(configListenerCount).toBe(0);
    expect(h.clock.activeTimerCount()).toBe(0);
    expect(inflightSignal?.aborted).toBe(true);
    expect(coordinator.status().enabled).toBe(false);
    expect(coordinator.status().generatingCount).toBe(0);

    // Re-enable cleanly re-subscribes and re-evaluates!
    h.model.handler = async () => ({ status: "ok", title: "Re-enabled Title" });
    coordinator.enable();
    await flushMicrotasks();
    expect(coordinator.isEnabled()).toBe(true);
    expect(h.workspace.modelListeners.size).toBe(1);
    expect(configListenerCount).toBe(1);
    expect(h.titleStore.get({ scope: { kind: "local" }, agent: "claude", conversationId: "inflight-conv" })?.title).toBe("Re-enabled Title");

    // Toggling `config.enabled` to false detaches workspace & agent listeners while keeping configStore listener!
    h.configStore.setEnabled(false);
    expect(coordinator.isEnabled()).toBe(false);
    expect(h.workspace.modelListeners.size).toBe(0);
    expect(h.workspace.paneEventListeners.size).toBe(0);
    expect(h.agentSessions.bindingListeners.size).toBe(0);
    expect(configListenerCount).toBe(1);
    expect(h.clock.activeTimerCount()).toBe(0);

    // Toggling `config.enabled` back to true cleanly re-attaches workspace & agent listeners!
    h.configStore.setEnabled(true);
    await flushMicrotasks();
    expect(coordinator.isEnabled()).toBe(true);
    expect(h.workspace.modelListeners.size).toBe(1);
    expect(h.workspace.paneEventListeners.size).toBe(1);
    expect(h.agentSessions.bindingListeners.size).toBe(1);
    expect(configListenerCount).toBe(1);

    // dispose() permanently tears down everything and blocks re-enable!
    coordinator.dispose();
    expect(coordinator.isEnabled()).toBe(false);
    expect(h.workspace.modelListeners.size).toBe(0);
    expect(h.workspace.paneEventListeners.size).toBe(0);
    expect(h.agentSessions.bindingListeners.size).toBe(0);
    expect(configListenerCount).toBe(0);
    expect(h.clock.activeTimerCount()).toBe(0);

    coordinator.enable();
    expect(coordinator.isEnabled()).toBe(false);
    expect(h.workspace.modelListeners.size).toBe(0);
  });

  test("resolveTabTitle and resolvePaneTitle track titleStore.revision and manual/mode updates reactively in NSH computed", async () => {
    const h = createHarness({
      panes: [makePane({ id: 1, program: "claude", title: "Claude Code", cwd: "/Users/dev/work/app" })],
    });
    const key: AgentConversationKey = { scope: { kind: "local" }, agent: "claude", conversationId: "react-1" };
    h.agentSessions.setBinding(1, makeBinding(1, 10, "react-1"));
    h.coordinator.enable();

    const tabTitleAcc = computed(() => h.coordinator.resolveTabTitle(10));
    const paneTitleAcc = computed(() => h.coordinator.resolvePaneTitle(1));

    expect(tabTitleAcc().title).toBe("Claude Code");
    expect(paneTitleAcc().title).toBe("Claude Code");

    // Store write triggers reactive recomputation via `titleStore.revision()`
    h.titleStore.set(key, "Reactive AI Title", "generated");
    expect(tabTitleAcc().title).toBe("Reactive AI Title");
    expect(paneTitleAcc().title).toBe("Reactive AI Title");

    // Manual tab lock triggers reactive recomputation via `titleRevisionSig()`
    await h.coordinator.lockManualTitle(10, "Manual Tab Lock");
    expect(tabTitleAcc().title).toBe("Manual Tab Lock");
    expect(tabTitleAcc().isLocked).toBe(true);

    // Manual pane lock triggers reactive recomputation for pane accessor
    await h.coordinator.lockPaneManualTitle(1, "Manual Pane Lock");
    expect(paneTitleAcc().title).toBe("Manual Pane Lock");
    expect(paneTitleAcc().isLocked).toBe(true);

    // Restore removes only the visible lock. A nested pane name stays manual.
    await h.coordinator.restoreAutoNaming(10);
    expect(tabTitleAcc().title).toBe("Manual Pane Lock");
    expect(tabTitleAcc().isLocked).toBe(true);
    await h.coordinator.restoreAutoNaming(10);
    expect(tabTitleAcc().title).toBe("Reactive AI Title");
    expect(tabTitleAcc().isLocked).toBe(false);

    // Switching mode to `off` hides background `.generated` reactively
    h.configStore.setMode("off");
    expect(tabTitleAcc().title).toBe("Claude Code");
  });
});
