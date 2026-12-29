// End-to-end integration tests for `createAiRenameExtension` (`index.ts`),
// host adapters (`host-adapters.ts`), and legacy OMG / Rex config importers
// (`config.ts`).
//
//   NEX_HOME=<temp dir> XDG_CONFIG_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/ai-rename-extension.test.ts

import { describe, expect, test } from "nsh/test";
import type { Model, PaneInfo, TabInfo } from "../src/nex/types";
import {
  AI_RENAME_CONFIG_STORAGE_KEY,
  AI_RENAME_TITLE_STORE_STORAGE_KEY,
  LEGACY_OMG_V1_PROVIDER_ID,
  LEGACY_REX_PROVIDER_ID,
  clampMaxWidth,
  createAiRenameConfigStore,
  createAiRenameExtension,
  createInMemoryTitleSlotHost,
  createMemorySecretStoreHost,
  createMemoryStorageHost,
  createMockAgentSessionHost,
  createMockWorkspaceHost,
  createNullAgentSessionHost,
  importLegacyOmgConfig,
  importLegacyRexConfig,
  parseTokenLimit,
  secretKeyForProvider,
  type ClockHost,
  type HttpHost,
  type HttpRequestInit,
  type HttpResponseLike,
  type PaneAgentBinding,
  type TimerHandle,
} from "../src/extensions/ai-rename";

// ---------------------------------------------------------------------------
// Deterministic Fake Clock & Mock HTTP Helpers
// ---------------------------------------------------------------------------

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
}

class FakeClock implements ClockHost {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, ScheduledTimer>();

  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.currentMs + Math.max(0, ms), fn });
    return id as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers.delete(handle as unknown as number);
  }

  activeTimerCount(): number {
    return this.timers.size;
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let next: ScheduledTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) {
          next = timer;
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.currentMs = next.at;
      next.fn();
      await flushMicrotasks();
    }
    this.currentMs = target;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id: 1,
    name: null,
    title: "claude",
    cwd: "/Users/dev/work/oh-my-ghostty",
    program: "claude",
    pid: 1234,
    cols: 120,
    rows: 40,
    exited: null,
    activity: "Working",
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: false,
    context: { location: "Local", state: "Ready", generation: "test" },
    ...overrides,
  };
}

function makeTab(id: number, paneIds: number[], focused = paneIds[0]!): TabInfo {
  const layout =
    paneIds.length === 1
      ? ({ Pane: paneIds[0]! } as const)
      : ({
          Split: {
            axis: "Horizontal" as const,
            children: paneIds.map((pid): [number, { Pane: number }] => [1 / paneIds.length, { Pane: pid }]),
          },
        } as const);
  return {
    id,
    name: null,
    layout,
    focused,
    zoomed: null,
    muted: false,
    floats: [],
  };
}

function makeModel(tabs: TabInfo[], panes: PaneInfo[], activeTab = tabs[0]?.id ?? 1): Model {
  return {
    version: 1,
    sessions: [
      {
        id: 1,
        name: "main",
        tabs,
        active_tab: activeTab,
        created_at: 100,
        last_active_at: 100,
        hidden: [],
      },
    ],
    panes,
  };
}

function makeJsonResponse(body: unknown, status = 200): HttpResponseLike {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (n) => (n.toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => text,
    arrayBuffer: async (): Promise<ArrayBuffer> => {
      const bytes = new TextEncoder().encode(text);
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      return buf;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. End-to-End `createAiRenameExtension` Lifecycle, Reload, Actions & Teardown
// ---------------------------------------------------------------------------

describe("createAiRenameExtension end-to-end", () => {
  test("start() loads config before titles so wider persisted maxWidth titles survive reload intact", async () => {
    const wideTitle = "Refactor SSH handoff and remote Git inspector"; // 45 cols (> default 36, <= 50)
    const storage = createMemoryStorageHost({
      [AI_RENAME_CONFIG_STORAGE_KEY]: JSON.stringify({
        enabled: true,
        mode: "generate",
        maxWidth: 50,
        allowExternalRequests: false,
      }),
      [AI_RENAME_TITLE_STORE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        records: [
          {
            key: "local::claude::conv-wide",
            scope: { kind: "local" },
            agent: "claude",
            conversationId: "conv-wide",
            title: wideTitle,
            source: "generated",
            updatedAt: 1_700_000_000_000,
          },
        ],
      }),
    });
    const clock = new FakeClock(1_700_000_001_000);
    const pane = makePane({ id: 10, activity: "Idle" });
    const tab = makeTab(100, [10]);
    const workspace = createMockWorkspaceHost(makeModel([tab], [pane]));
    const agentSessions = createMockAgentSessionHost();
    agentSessions.setBinding(10, {
      paneId: 10,
      tabId: 100,
      sessionId: 1,
      scope: { kind: "local" },
      agent: "claude",
      conversationId: "conv-wide",
      activity: "Idle",
    });

    const ext = createAiRenameExtension({
      host: {
        workspace,
        titleSlots: createInMemoryTitleSlotHost(),
        agentSessions,
        storage,
        secrets: createMemorySecretStoreHost(),
        clock,
      },
      persistDelayMs: 0,
    });

    try {
      await ext.start();
      expect(ext.configStore.config().maxWidth).toBe(50);
      expect(ext.resolveTabTitle(100).title).toBe(wideTitle);
      expect(ext.resolvePaneTitle(10).title).toBe(wideTitle);
      expect(ext.isEnabled()).toBe(true);
    } finally {
      ext.dispose();
    }
  });

  test("calling disable() mid-start() prevents coordinator from auto-enabling after async load", async () => {
    let releaseConfigLoad: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseConfigLoad = resolve;
    });
    const backing = createMemoryStorageHost({
      [AI_RENAME_CONFIG_STORAGE_KEY]: JSON.stringify({ enabled: true }),
    });
    const slowStorage = {
      async getItem(key: string): Promise<string | null> {
        if (key === AI_RENAME_CONFIG_STORAGE_KEY) await gate;
        return backing.getItem(key);
      },
      setItem: (k: string, v: string) => backing.setItem(k, v),
      removeItem: (k: string) => backing.removeItem(k),
    };

    const workspace = createMockWorkspaceHost(makeModel([makeTab(1, [1])], [makePane({ id: 1 })]));
    const agentSessions = createMockAgentSessionHost();
    const ext = createAiRenameExtension({
      host: {
        workspace,
        titleSlots: createInMemoryTitleSlotHost(),
        agentSessions,
        storage: slowStorage,
        secrets: createMemorySecretStoreHost(),
        clock: new FakeClock(),
      },
    });

    try {
      const starting = ext.start();
      ext.disable();
      releaseConfigLoad!();
      await starting;

      expect(ext.isEnabled()).toBe(false);
      expect(workspace.listenerCounts()).toEqual({ model: 0, paneEvents: 0 });
      expect(agentSessions.listenerCount()).toBe(0);
      expect(ext.getActionsProps().enabled()).toBe(false);

      // Re-enabling explicitly activates cleanly.
      ext.enable();
      expect(ext.isEnabled()).toBe(true);
      expect(ext.getActionsProps().enabled()).toBe(true);
      expect(workspace.listenerCounts()).toEqual({ model: 1, paneEvents: 1 });
    } finally {
      ext.dispose();
    }
  });

  test("testConnection() gates on opt-in privacy and succeeds with mocked OpenAI HTTP response", async () => {
    const requests: Array<{ url: string; init?: HttpRequestInit }> = [];
    const http: HttpHost = {
      fetch: async (url, init) => {
        requests.push({ url, init });
        return makeJsonResponse({
          choices: [{ message: { content: "Endpoint Check" }, finish_reason: "stop" }],
        });
      },
    };
    const secrets = createMemorySecretStoreHost();
    await secrets.set(secretKeyForProvider({ id: "p-openai", kind: "openai", baseURL: "https://api.openai.com/v1" }), "sk-live-test-key-1234567890");

    const ext = createAiRenameExtension({
      host: {
        workspace: createMockWorkspaceHost(),
        titleSlots: createInMemoryTitleSlotHost(),
        agentSessions: createNullAgentSessionHost(),
        storage: createMemoryStorageHost(),
        secrets,
        http,
        clock: new FakeClock(),
      },
      initialConfig: {
        enabled: true,
        allowExternalRequests: false,
        providers: [
          {
            id: "p-openai",
            name: "OpenAI",
            kind: "openai",
            baseURL: "https://api.openai.com/v1",
            enabled: true,
            models: [{ id: "gpt-4o-mini" }],
          },
        ],
        route: { kind: "provider", providerId: "p-openai", model: "gpt-4o-mini" },
      },
      persistDelayMs: 0,
    });

    try {
      // Opt-in off -> zero outbound HTTP requests.
      const blocked = await ext.testConnection();
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("opt-in");
      expect(requests).toHaveLength(0);

      // Opt-in on -> calls endpoint and returns sanitized sample title.
      ext.configStore.setAllowExternalRequests(true);
      const ok = await ext.testConnection();
      expect(ok.ok).toBe(true);
      expect(ok.message).toContain("Endpoint Check");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    } finally {
      ext.dispose();
    }
  });

  test("end-to-end regenerateFocusedTab, restoreAutoNamingFocusedTab, settings/actions props, and clean dispose", async () => {
    const clock = new FakeClock();
    const httpCalls: string[] = [];
    const http: HttpHost = {
      fetch: async (url) => {
        httpCalls.push(url);
        return makeJsonResponse({
          choices: [{ message: { content: "SSH 断线重连修复" }, finish_reason: "stop" }],
        });
      },
    };

    const pane = makePane({ id: 5, activity: "Done" });
    const tab = makeTab(50, [5]);
    const workspace = createMockWorkspaceHost(makeModel([tab], [pane]));
    const titleSlots = createInMemoryTitleSlotHost({
      initialTabManualTitles: { 50: "User Custom Tab" },
    });
    const agentSessions = createMockAgentSessionHost();
    const binding: PaneAgentBinding = {
      paneId: 5,
      tabId: 50,
      sessionId: 1,
      scope: { kind: "remote", host: "build-01" },
      agent: "claude",
      conversationId: "sess-remote-5",
      activity: "Done",
    };
    agentSessions.setBinding(5, binding);
    agentSessions.setSeed("remote:build-01::claude::sess-remote-5", {
      firstPrompt: "帮我排查 SSH 断线后无法自动重连的问题",
      cwd: "/srv/app/oh-my-ghostty",
    });

    const secrets = createMemorySecretStoreHost();
    await secrets.set(secretKeyForProvider({ id: "p1", kind: "openai", baseURL: "https://api.openai.com/v1" }), "sk-test-token-abcdef1234567890");

    const ext = createAiRenameExtension({
      host: {
        workspace,
        titleSlots,
        agentSessions,
        storage: createMemoryStorageHost(),
        secrets,
        http,
        clock,
      },
      initialConfig: {
        enabled: true,
        mode: "generate",
        language: "zh-CN",
        allowExternalRequests: true,
        providers: [
          {
            id: "p1",
            name: "OpenAI",
            kind: "openai",
            baseURL: "https://api.openai.com/v1",
            enabled: true,
            models: [{ id: "gpt-4o-mini" }],
          },
        ],
        route: { kind: "provider", providerId: "p1", model: "gpt-4o-mini" },
      },
      persistDelayMs: 0,
    });

    await ext.start();
    const settingsProps = ext.getSettingsProps();
    const actionsProps = ext.getActionsProps({ compact: true });

    // Locked manual title wins initially.
    expect(settingsProps.currentTabLabel?.()).toBe("User Custom Tab");
    expect(settingsProps.isCurrentTabLocked?.()).toBe(true);
    expect(actionsProps.enabled()).toBe(true);
    expect(httpCalls).toHaveLength(0);

    // No request can clear a manual title. Only explicit restoration unlocks it.
    expect((await ext.regenerateFocusedTab()).ok).toBe(false);
    expect(settingsProps.currentTabLabel?.()).toBe("User Custom Tab");
    expect(httpCalls).toHaveLength(0);
    expect((await ext.restoreAutoNamingFocusedTab()).ok).toBe(true);
    const regen = await ext.regenerateFocusedTab();
    expect(regen.ok).toBe(true);
    expect(regen.title).toBe("SSH 断线重连修复");
    expect(settingsProps.currentTabLabel?.()).toBe("SSH 断线重连修复");
    expect(settingsProps.isCurrentTabLocked?.()).toBe(false);
    expect(httpCalls).toHaveLength(1);

    // Re-lock manually, then restore auto-naming via focused tab helper.
    await ext.coordinator.lockManualTitle(50, "Pinned Again");
    expect(actionsProps.currentTabLabel?.()).toBe("Pinned Again");
    expect(actionsProps.isCurrentTabLocked?.()).toBe(true);

    const restored = await ext.restoreAutoNamingFocusedTab();
    expect(restored.ok).toBe(true);
    expect(restored.clearedManualTitle).toBe(true);
    expect(restored.unlocked).toBe(true);
    expect(actionsProps.isCurrentTabLocked?.()).toBe(false);
    expect(actionsProps.currentTabLabel?.()).toBe("SSH 断线重连修复");

    // Disable reactively disables actions props and detaches listeners.
    ext.disable();
    expect(actionsProps.enabled()).toBe(false);
    expect(workspace.listenerCounts()).toEqual({ model: 0, paneEvents: 0 });
    expect(agentSessions.listenerCount()).toBe(0);

    // Dispose tears down completely with zero leaked timers/listeners.
    ext.dispose();
    expect(clock.activeTimerCount()).toBe(0);
    expect(workspace.listenerCounts()).toEqual({ model: 0, paneEvents: 0 });
    expect(agentSessions.listenerCount()).toBe(0);
    ext.enable();
    expect(ext.isEnabled()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Host Adapters (`createInMemoryTitleSlotHost` & `createNullAgentSessionHost`)
// ---------------------------------------------------------------------------

describe("host-adapters", () => {
  test("createInMemoryTitleSlotHost isolates Slot 1 manual titles from Slot 2 display updates", () => {
    const received: string[] = [];
    const slots = createInMemoryTitleSlotHost({
      initialTabManualTitles: { 1: "My Pinned Tab" },
      initialPaneManualTitles: { 2: "My Pane" },
      initialFocusOrder: { 1: [2, 3] },
    });

    const unsub = slots.subscribeDisplayChanges((n) => {
      received.push(`${n.tabId}:${n.nextTitle}:${n.reason}`);
    });

    slots.onDisplayTitleChanged?.({
      tabId: 1,
      paneId: 2,
      conversationKey: "local::claude::c1",
      nextTitle: "AI Generated Title",
      source: "generated",
      reason: "auto_generated",
    });

    // Slot 1 manual titles remain untouched by Slot 2 display updates.
    expect(slots.getTabManualTitle(1)).toBe("My Pinned Tab");
    expect(slots.isTabManualLocked?.(1)).toBe(true);
    expect(slots.getPaneManualTitle(2)).toBe("My Pane");
    expect(slots.hasPaneManualTitle?.(2)).toBe(true);
    expect(slots.getFocusOrderedPaneIds?.(1)).toEqual([2, 3]);
    expect(slots.getDisplayNotification(1)?.nextTitle).toBe("AI Generated Title");
    expect(received).toEqual(["1:AI Generated Title:auto_generated"]);

    // Unsubscribe is idempotent and stops further notifications.
    unsub();
    unsub();
    slots.onDisplayTitleChanged?.({
      tabId: 1,
      nextTitle: "Second Update",
      source: "native",
      reason: "native_updated",
    });
    expect(received).toHaveLength(1);
    expect(slots.getChangeHistory()).toHaveLength(2);

    slots.setTabManualTitle(1, null);
    expect(slots.getTabManualTitle(1)).toBeNull();
    expect(slots.isTabManualLocked?.(1)).toBe(false);

    slots.clear();
    expect(slots.getChangeHistory()).toHaveLength(0);
    expect(slots.getPaneManualTitle(2)).toBeNull();
  });

  test("createNullAgentSessionHost conservatively returns unknown scope and null seed", async () => {
    const host = createNullAgentSessionHost();
    const binding = host.resolvePaneBinding(42);
    expect(binding).toEqual({
      paneId: 42,
      tabId: null,
      sessionId: null,
      scope: { kind: "unknown", reason: "agent_session_host_not_wired" },
      agent: null,
      conversationId: null,
      activity: "Idle",
    });
    const seed = await host.fetchTitleSeed({
      scope: { kind: "local" },
      agent: "claude",
      conversationId: "conv-1",
    });
    expect(seed).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Legacy OMG & Rex Config Importers + Config Validation (`config.ts`)
// ---------------------------------------------------------------------------

describe("config.ts legacy importers & validation", () => {
  test("importLegacyOmgConfig parses providers, case-insensitive UUID route, strips plaintext keys, and keeps opt-in off", () => {
    const result = importLegacyOmgConfig({
      general: { language: "Simplified Chinese" },
      agents: { sessionTitle: { mode: "generate", alwaysUseAI: true } },
      ai: {
        providers: [
          {
            id: "11111111-2222-3333-4444-555555555555",
            name: "Proxy OpenAI",
            kind: "openai",
            baseURL: "https://proxy.example.com/v1",
            enabled: true,
            apiKey: "sk-plaintext-should-be-ignored-999999",
            models: [{ id: "gpt-4o-mini", contextWindow: "128k", maxOutputTokens: "2,048" }],
          },
        ],
        routes: {
          title: {
            kind: "provider",
            provider: "11111111-2222-3333-4444-555555555555".toUpperCase(),
            model: "gpt-4o-mini",
          },
        },
      },
    });

    expect(result.patch.allowExternalRequests).toBe(false);
    expect(result.patch.language).toBe("zh-CN");
    expect(result.patch.mode).toBe("generate");
    expect(result.patch.alwaysUseAI).toBe(true);
    expect(result.importedProviderIds).toEqual(["11111111-2222-3333-4444-555555555555"]);
    expect(result.patch.route).toEqual({
      kind: "provider",
      providerId: "11111111-2222-3333-4444-555555555555",
      model: "gpt-4o-mini",
    });
    expect(result.patch.providers?.[0]?.models[0]).toEqual({
      id: "gpt-4o-mini",
      contextWindow: 128_000,
      maxOutputTokens: 2048,
    });
    // Plaintext key must never appear in imported patch and emits a warning.
    expect(JSON.stringify(result.patch)).not.toContain("sk-plaintext");
    expect(result.warnings.some((w) => w.includes("Ignored plaintext apiKey"))).toBe(true);
  });

  test("importLegacyOmgConfig migrates v1 ai.endpoint and skips agent CLI routes with warning", () => {
    const v1 = importLegacyOmgConfig({
      ai: {
        endpoint: {
          protocol: "anthropic",
          baseURL: "https://api.anthropic.com",
          model: "claude-3-5-haiku-latest",
          apiKey: "sk-ant-legacy-plain-key",
        },
      },
    });
    expect(v1.importedProviderIds).toEqual([LEGACY_OMG_V1_PROVIDER_ID]);
    expect(v1.patch.providers?.[0]?.kind).toBe("anthropic");
    expect(v1.patch.route).toEqual({
      kind: "provider",
      providerId: LEGACY_OMG_V1_PROVIDER_ID,
      model: "claude-3-5-haiku-latest",
    });
    expect(v1.patch.allowExternalRequests).toBe(false);
    expect(JSON.stringify(v1.patch)).not.toContain("sk-ant-legacy");

    const agentRoute = importLegacyOmgConfig({
      ai: { routes: { title: { kind: "agent", agent: "claude", model: "haiku" } } },
    });
    expect(agentRoute.patch.route).toBeUndefined();
    expect(agentRoute.warnings.some((w) => w.includes("agent CLI route"))).toBe(true);
  });

  test("importLegacyRexConfig parses timings, auto_rename, structured ai.json routes, and strips secrets", () => {
    const res = importLegacyRexConfig({
      enabled: true,
      auto_rename: false,
      language: "zh",
      max_width: 44,
      custom_prompt: "Prefer concise module nouns",
      max_in_flight: 3,
      max_queue: 32,
      debounce_done: 2.0,
      debounce_working: 4.5,
      settle_cooldown: 300,
      breaker_failures: 4,
      breaker_pause: 180,
      max_output_tokens: "512",
      async_timeout: 25,
      routes: {
        title: {
          protocol: "openai",
          base_url: "https://openrouter.ai/api/v1",
          model: "openai/gpt-4o-mini",
          api_key: "sk-rex-secret-should-strip",
        },
      },
    });

    expect(res.patch.allowExternalRequests).toBe(false);
    expect(res.patch.mode).toBe("off");
    expect(res.patch.language).toBe("zh-CN");
    expect(res.patch.maxWidth).toBe(44);
    expect(res.patch.customPrompt).toBe("Prefer concise module nouns");
    expect(res.patch.maxInFlight).toBe(3);
    expect(res.patch.maxQueueDepth).toBe(32);
    expect(res.patch.debounceDoneMs).toBe(2000);
    expect(res.patch.debounceWorkingMs).toBe(4500);
    expect(res.patch.settleIntervalMs).toBe(300_000);
    expect(res.patch.breakerFailures).toBe(4);
    expect(res.patch.breakerPauseMs).toBe(180_000);
    expect(res.patch.maxOutputTokens).toBe(512);
    expect(res.patch.requestTimeoutMs).toBe(25_000);
    expect(res.importedProviderIds).toEqual([LEGACY_REX_PROVIDER_ID]);
    expect(res.patch.route).toEqual({
      kind: "provider",
      providerId: LEGACY_REX_PROVIDER_ID,
      model: "openai/gpt-4o-mini",
    });
    expect(JSON.stringify(res.patch)).not.toContain("sk-rex-secret");
    expect(res.warnings.some((w) => w.includes("Ignored plaintext apiKey"))).toBe(true);
  });

  test("parseTokenLimit, clampMaxWidth, and SecretStoreHost key handling enforce safety bounds", async () => {
    expect(parseTokenLimit("128k")).toBe(128_000);
    expect(parseTokenLimit("1.5m")).toBe(1_500_000);
    expect(parseTokenLimit("2,048")).toBe(2048);
    expect(parseTokenLimit(-5)).toBeNull();
    expect(parseTokenLimit("not-a-number")).toBeNull();

    expect(clampMaxWidth(4)).toBe(12);
    expect(clampMaxWidth(200)).toBe(80);
    expect(clampMaxWidth(42)).toBe(42);

    const storage = createMemoryStorageHost();
    const secrets = createMemorySecretStoreHost();
    const store = createAiRenameConfigStore({ storage, secrets, persistDelayMs: 0 });
    try {
      store.upsertProvider({
        id: "p-sec",
        name: "Sec",
        kind: "openai",
        baseURL: "https://api.openai.com/v1",
        enabled: true,
        models: [{ id: "gpt-4o-mini" }],
      });
      await store.setProviderApiKey("p-sec", "sk-secret-key-0001");
      expect(await store.hasProviderApiKey("p-sec")).toBe(true);
      expect(await store.getProviderApiKey("p-sec")).toBe("sk-secret-key-0001");
      await store.flush();
      expect((await storage.getItem(AI_RENAME_CONFIG_STORAGE_KEY)) ?? "").not.toContain("sk-secret-key-0001");

      await expect(store.setProviderApiKey("p-sec", "sk-bad\nkey")).rejects.toThrow("control characters");

      await store.removeProvider("p-sec");
      expect(await store.hasProviderApiKey("p-sec")).toBe(false);
    } finally {
      store.dispose();
    }
  });
});
