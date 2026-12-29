// Default Nex host adapters and injectable in-memory / mock adapters for
// OMG 1.x AI Rename.
//
// Host wiring notes:
// - `createNexWorkspaceHost()` reads Nex's live signals/events strictly
//   read-only from `src/nex/client.ts` and `nex-native`.
// - `createInMemoryTitleSlotHost()` provides clean 4-slot separation in memory
//   until the host wires dedicated AI display slots into `src/workspace/titles.ts`
//   and `crates/nex-core/src/proto.rs`.
// - `createNullAgentSessionHost()` conservatively returns an `unknown` scope
//   and `null` seed until real OMG agent-history + remote-runtime host hooks
//   are exposed to extensions.

import { effect, signal, untracked } from "nsh";
import { Nex } from "nex-native";
import { focusedPaneId, model, onPaneEvent, paneInfo, status, tabOfPane } from "../../nex/client";
import { emptyModel, tabPanes, type Model, type PaneEvent, type PaneInfo, type TabInfo } from "../../nex/types";
import { showToast } from "../../state/toasts";
import {
  serializeConversationKey,
  type AgentConversationKey,
  type AgentSessionHost,
  type ConversationTitleSeed,
  type HttpHost,
  type PaneAgentBinding,
  type TitleChangeNotification,
  type TitleSlotHost,
  type WorkspaceHost,
  type WorkspaceToast,
} from "./types";

// ---------------------------------------------------------------------------
// 1. Default Nex Workspace Host (Read-Only Core Integration)
// ---------------------------------------------------------------------------

// Single lazily initialized reactive bridge so `subscribeModel` can return an
// idempotent `unsubscribe()` that drops tracking on `model()` when no listeners
// remain (NSH `effect()` returns void and does not provide a standalone root).
const nexModelListeners = new Set<(m: Model) => void>();
const nexModelTracking = signal(false);
let nexModelEffectStarted = false;

function ensureNexModelEffect() {
  if (nexModelEffectStarted) return;
  nexModelEffectStarted = true;
  effect(() => {
    if (!nexModelTracking()) return;
    // A dropped connection can invalidate a binding before a new model arrives.
    status();
    const current = model();
    untracked(() => {
      for (const listener of [...nexModelListeners]) {
        try {
          listener(current);
        } catch {
          // Isolate subscriber errors.
        }
      }
    });
  });
}

export interface NexWorkspaceHostOptions {
  /** Read scrollback/screen text via `Nex.paneText` when available (default `true`). */
  includePaneText?: boolean;
  /** Route toast notifications to `src/state/toasts.ts` (default `true`). */
  useToasts?: boolean;
}

export function createNexWorkspaceHost(options: NexWorkspaceHostOptions = {}): WorkspaceHost {
  const includePaneText = options.includePaneText !== false;
  const useToasts = options.useToasts !== false;

  return {
    getModel(): Model {
      return model();
    },

    getPane(paneId: number): PaneInfo | undefined {
      return paneInfo(paneId);
    },

    getTab(tabId: number): { sessionId: number; tab: TabInfo } | undefined {
      const m = model();
      for (const s of m.sessions) {
        const tab = s.tabs.find((t) => t.id === tabId);
        if (tab) return { sessionId: s.id, tab };
      }
      return undefined;
    },

    getTabOfPane(paneId: number): { sessionId: number; tab: TabInfo } | undefined {
      const where = tabOfPane(paneId);
      return where ? { sessionId: where.session.id, tab: where.tab } : undefined;
    },

    getFocusedPaneId(): number | null {
      return focusedPaneId();
    },

    subscribeModel(listener: (m: Model) => void): () => void {
      let active = true;
      nexModelListeners.add(listener);
      nexModelTracking.set(true);
      ensureNexModelEffect();
      return () => {
        if (!active) return;
        active = false;
        nexModelListeners.delete(listener);
        if (nexModelListeners.size === 0) {
          nexModelTracking.set(false);
        }
      };
    },

    subscribePaneEvents(listener: (event: PaneEvent) => void): () => void {
      let active = true;
      const off = onPaneEvent((event) => {
        if (!active) return;
        listener(event);
      });
      return () => {
        if (!active) return;
        active = false;
        off();
      };
    },

    getPaneText(paneId: number): string | null {
      if (!includePaneText) return null;
      try {
        return typeof Nex?.paneText === "function" ? Nex.paneText(paneId) : null;
      } catch {
        return null;
      }
    },

    notify(toast: WorkspaceToast): void {
      if (!useToasts) return;
      try {
        showToast({
          kind: toast.kind === "warning" ? "blocked" : toast.kind,
          title: toast.title,
          body: toast.body,
          pane: toast.paneId,
        });
      } catch {
        // Ignore toast errors outside an active UI host.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Default HTTP Host
// ---------------------------------------------------------------------------

export function createDefaultHttpHost(): HttpHost {
  return {
    fetch: (url, init) => fetch(url, init),
  };
}

// ---------------------------------------------------------------------------
// 3. In-Memory 4-Slot Title Host (Injectable Adapter)
// ---------------------------------------------------------------------------

export interface InMemoryTitleSlotHostOptions {
  initialTabManualTitles?: Record<number, string>;
  initialPaneManualTitles?: Record<number, string>;
  initialLockedTabs?: readonly number[];
  initialFocusOrder?: Record<number, readonly number[]>;
  onDisplayTitleChanged?: (notification: TitleChangeNotification) => void;
}

export interface InMemoryTitleSlotHost extends TitleSlotHost {
  setFocusOrderedPaneIds(tabId: number, paneIds: readonly number[]): void;
  getDisplayNotification(tabId: number): TitleChangeNotification | null;
  getChangeHistory(): readonly TitleChangeNotification[];
  subscribeDisplayChanges(listener: (notification: TitleChangeNotification) => void): () => void;
  clear(): void;
}

/** Injectable in-memory `TitleSlotHost` keeping Slot 1 (manual user titles and
 * locks) strictly isolated from Slot 2 (AI display title notifications).
 *
 * NOTE: Real host 4-slot rendering/persistence in `src/workspace/titles.ts` and
 * `crates/nex-core/src/proto.rs` is not yet wired; host integration replaces or
 * wraps this adapter with the real tab/pane slot bridge. */
export function createInMemoryTitleSlotHost(
  options: InMemoryTitleSlotHostOptions = {},
): InMemoryTitleSlotHost {
  const tabManual = new Map<number, string>();
  const paneManual = new Map<number, string>();
  const tabLocked = new Set<number>(options.initialLockedTabs ?? []);
  const focusOrder = new Map<number, number[]>();
  const displayByTab = new Map<number, TitleChangeNotification>();
  const history: TitleChangeNotification[] = [];
  const listeners = new Set<(notification: TitleChangeNotification) => void>();

  if (options.initialTabManualTitles) {
    for (const [k, v] of Object.entries(options.initialTabManualTitles)) {
      const id = Number(k);
      const trimmed = v.trim();
      if (Number.isFinite(id) && trimmed) {
        tabManual.set(id, trimmed);
        tabLocked.add(id);
      }
    }
  }
  if (options.initialPaneManualTitles) {
    for (const [k, v] of Object.entries(options.initialPaneManualTitles)) {
      const id = Number(k);
      const trimmed = v.trim();
      if (Number.isFinite(id) && trimmed) {
        paneManual.set(id, trimmed);
      }
    }
  }
  if (options.initialFocusOrder) {
    for (const [k, list] of Object.entries(options.initialFocusOrder)) {
      const id = Number(k);
      if (Number.isFinite(id)) focusOrder.set(id, [...list]);
    }
  }

  return {
    getTabManualTitle(tabId: number): string | null {
      return tabManual.get(tabId) ?? null;
    },

    getPaneManualTitle(paneId: number): string | null {
      return paneManual.get(paneId) ?? null;
    },

    hasPaneManualTitle(paneId: number): boolean {
      const title = paneManual.get(paneId);
      return typeof title === "string" && title.length > 0;
    },

    setTabManualTitle(tabId: number, title: string | null): void {
      const trimmed = typeof title === "string" ? title.trim() : "";
      if (!trimmed) {
        tabManual.delete(tabId);
        tabLocked.delete(tabId);
      } else {
        tabManual.set(tabId, trimmed);
        tabLocked.add(tabId);
      }
    },

    setPaneManualTitle(paneId: number, title: string | null): void {
      const trimmed = typeof title === "string" ? title.trim() : "";
      if (!trimmed) {
        paneManual.delete(paneId);
      } else {
        paneManual.set(paneId, trimmed);
      }
    },

    getFocusOrderedPaneIds(tabId: number): number[] {
      return [...(focusOrder.get(tabId) ?? [])];
    },

    isTabManualLocked(tabId: number): boolean {
      return tabLocked.has(tabId) || tabManual.has(tabId);
    },

    setTabManualLocked(tabId: number, locked: boolean): void {
      if (locked) {
        tabLocked.add(tabId);
      } else {
        tabLocked.delete(tabId);
      }
    },

    onDisplayTitleChanged(notification: TitleChangeNotification): void {
      // Never mutate Slot 1 (`tabManual` / `paneManual`) from display updates.
      history.push(notification);
      if (notification.tabId != null) {
        displayByTab.set(notification.tabId, notification);
      }
      options.onDisplayTitleChanged?.(notification);
      for (const listener of [...listeners]) {
        try {
          listener(notification);
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    setFocusOrderedPaneIds(tabId: number, paneIds: readonly number[]): void {
      focusOrder.set(tabId, [...paneIds]);
    },

    getDisplayNotification(tabId: number): TitleChangeNotification | null {
      return displayByTab.get(tabId) ?? null;
    },

    getChangeHistory(): readonly TitleChangeNotification[] {
      return [...history];
    },

    subscribeDisplayChanges(listener: (notification: TitleChangeNotification) => void): () => void {
      let active = true;
      listeners.add(listener);
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },

    clear(): void {
      tabManual.clear();
      paneManual.clear();
      tabLocked.clear();
      focusOrder.clear();
      displayByTab.clear();
      history.length = 0;
      listeners.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Conservative Null Agent Session Host (Default Until Host Wired)
// ---------------------------------------------------------------------------

/** Conservative default `AgentSessionHost` returning an `unknown` scope and
 * `null` seed so the coordinator never guesses session identity or cross-reads
 * local/remote history until real OMG agent-history & remote-runtime hooks are wired. */
export function createNullAgentSessionHost(): AgentSessionHost {
  return {
    resolvePaneBinding(paneId: number): PaneAgentBinding {
      return {
        paneId,
        tabId: null,
        sessionId: null,
        scope: { kind: "unknown", reason: "agent_session_host_not_wired" },
        agent: null,
        conversationId: null,
        activity: "Idle",
      };
    },

    subscribeBindings(): () => void {
      return () => {};
    },

    async fetchTitleSeed(): Promise<ConversationTitleSeed | null> {
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Test-Friendly Mock Host Builders
// ---------------------------------------------------------------------------

export interface MockWorkspaceHost extends WorkspaceHost {
  setModel(next: Model): void;
  setFocusedPaneId(paneId: number | null): void;
  setPaneText(paneId: number, text: string | null): void;
  emitPaneEvent(event: PaneEvent): void;
  getNotifications(): readonly WorkspaceToast[];
  clearNotifications(): void;
  listenerCounts(): { model: number; paneEvents: number };
}

export function createMockWorkspaceHost(initialModel: Model = emptyModel): MockWorkspaceHost {
  let currentModel: Model = initialModel;
  let focusedOverride: number | null | undefined = undefined;
  const paneTexts = new Map<number, string>();
  const modelSubs = new Set<(m: Model) => void>();
  const eventSubs = new Set<(e: PaneEvent) => void>();
  const notifications: WorkspaceToast[] = [];

  function findTabOfPane(paneId: number): { sessionId: number; tab: TabInfo } | undefined {
    for (const s of currentModel.sessions) {
      for (const tab of s.tabs) {
        if (tabPanes(tab).includes(paneId)) {
          return { sessionId: s.id, tab };
        }
      }
    }
    return undefined;
  }

  return {
    getModel: () => currentModel,
    getPane: (paneId) => currentModel.panes.find((p) => p.id === paneId),
    getTab: (tabId) => {
      for (const s of currentModel.sessions) {
        const tab = s.tabs.find((t) => t.id === tabId);
        if (tab) return { sessionId: s.id, tab };
      }
      return undefined;
    },
    getTabOfPane: findTabOfPane,
    getFocusedPaneId: () => {
      if (focusedOverride !== undefined) return focusedOverride;
      const firstSession = currentModel.sessions[0];
      const activeTab =
        firstSession?.tabs.find((t) => t.id === firstSession.active_tab) ?? firstSession?.tabs[0];
      return activeTab?.focused ?? null;
    },
    subscribeModel(listener) {
      let active = true;
      modelSubs.add(listener);
      return () => {
        if (!active) return;
        active = false;
        modelSubs.delete(listener);
      };
    },
    subscribePaneEvents(listener) {
      let active = true;
      eventSubs.add(listener);
      return () => {
        if (!active) return;
        active = false;
        eventSubs.delete(listener);
      };
    },
    getPaneText: (paneId) => paneTexts.get(paneId) ?? null,
    notify: (toast) => {
      notifications.push(toast);
    },

    setModel(next: Model) {
      currentModel = next;
      for (const listener of [...modelSubs]) listener(next);
    },
    setFocusedPaneId(paneId: number | null) {
      focusedOverride = paneId;
    },
    setPaneText(paneId: number, text: string | null) {
      if (text == null) paneTexts.delete(paneId);
      else paneTexts.set(paneId, text);
    },
    emitPaneEvent(event: PaneEvent) {
      for (const listener of [...eventSubs]) listener(event);
    },
    getNotifications: () => [...notifications],
    clearNotifications: () => {
      notifications.length = 0;
    },
    listenerCounts: () => ({ model: modelSubs.size, paneEvents: eventSubs.size }),
  };
}

export type MockSeedResolver = (
  key: AgentConversationKey,
  options?: { paneId?: number; signal?: AbortSignal },
) => Promise<ConversationTitleSeed | null> | ConversationTitleSeed | null;

export interface MockAgentSessionHost extends AgentSessionHost {
  setBinding(paneId: number, binding: PaneAgentBinding | null): void;
  setSeed(key: AgentConversationKey | string, seed: ConversationTitleSeed | null): void;
  setSeedResolver(resolver: MockSeedResolver | null): void;
  notifyBindingChanged(paneId: number): void;
  listenerCount(): number;
}

export function createMockAgentSessionHost(): MockAgentSessionHost {
  const bindings = new Map<number, PaneAgentBinding>();
  const seeds = new Map<string, ConversationTitleSeed>();
  const listeners = new Set<(paneId: number) => void>();
  let customResolver: MockSeedResolver | null = null;

  return {
    resolvePaneBinding(paneId: number): PaneAgentBinding | null {
      return bindings.get(paneId) ?? null;
    },

    subscribeBindings(listener: (paneId: number) => void): () => void {
      let active = true;
      listeners.add(listener);
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },

    async fetchTitleSeed(
      key: AgentConversationKey,
      options?: { paneId?: number; signal?: AbortSignal },
    ): Promise<ConversationTitleSeed | null> {
      if (options?.signal?.aborted) return null;
      if (customResolver) {
        return await customResolver(key, options);
      }
      const canonical = serializeConversationKey(key);
      return seeds.get(canonical) ?? null;
    },

    setBinding(paneId: number, binding: PaneAgentBinding | null): void {
      if (binding == null) bindings.delete(paneId);
      else bindings.set(paneId, binding);
    },

    setSeed(key: AgentConversationKey | string, seed: ConversationTitleSeed | null): void {
      const canonical = typeof key === "string" ? key : serializeConversationKey(key);
      if (seed == null) seeds.delete(canonical);
      else seeds.set(canonical, seed);
    },

    setSeedResolver(resolver: MockSeedResolver | null): void {
      customResolver = resolver;
    },

    notifyBindingChanged(paneId: number): void {
      for (const listener of [...listeners]) listener(paneId);
    },

    listenerCount(): number {
      return listeners.size;
    },
  };
}
