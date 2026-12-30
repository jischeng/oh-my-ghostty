// The live adapter sends one checked submission to the interactive PTY.
// Deterministic fixtures use the same controller contract.
import { tabPanes, type Model, type PaneEvent, type PaneInfo, type Status } from "../../nex/types";
import type { submitPaneInput } from "../../nex/actions";
import type { PaneTarget } from "../../nex/target";
import type {
  AgentActivityPhase,
  AgentLifecycleEvent,
  DeliveryOptions,
  DeliveryResult,
  DeliveryTargetRequest,
  PaneActivity,
  PaneSnapshot,
  QuickInputHost,
  QuickInputStorage,
  QuickInputTimerApi,
  QuickInputTimerId,
} from "./types";
import { paneKey, validatePayload, verifyTargetBindingSnapshot } from "./safety";

// ---------------------------------------------------------------------------
// Mock Host (Deterministic Unit & UI Testing Fixture)
// ---------------------------------------------------------------------------

export interface MockDeliveryRecord {
  target: DeliveryTargetRequest;
  text: string;
  options: DeliveryOptions;
  timestamp: number;
}

export interface MockQuickInputHostOptions {
  initialPanes?: PaneSnapshot[];
  focusedPaneId?: number | null;
  initialStorage?: Record<string, string>;
  initialNow?: number;
  deliverHandler?: (
    target: DeliveryTargetRequest,
    text: string,
    options: DeliveryOptions,
  ) => Promise<DeliveryResult> | DeliveryResult;
}

export interface MockQuickInputHost extends QuickInputHost {
  setPanes(panes: PaneSnapshot[]): void;
  updatePane(paneId: number, patch: Partial<PaneSnapshot>): void;
  removePane(paneId: number): void;
  setFocusedPane(paneId: number | null): void;
  emitAgentEvent(event: AgentLifecycleEvent): void;
  setPasswordInput(paneId: number, active: boolean): void;
  setDeliverHandler(
    handler:
      | ((
          target: DeliveryTargetRequest,
          text: string,
          options: DeliveryOptions,
        ) => Promise<DeliveryResult> | DeliveryResult)
      | null,
  ): void;
  readonly deliveries: MockDeliveryRecord[];
  readonly focusRestores: number[];
  readonly focusChanges: boolean[];
  advanceTime(ms: number): void;
  getStorageSnapshot(): Record<string, string>;
  getListenerCount(): { pane: number; agent: number };
  getActiveTimerCount(): number;
}

/** Convenience factory for building valid `PaneSnapshot` objects in tests. */
export function createMockPane(overrides: Partial<PaneSnapshot> = {}): PaneSnapshot {
  const paneId = overrides.paneId ?? 1;
  return {
    paneId,
    serverInstance: overrides.serverInstance,
    privateInput: overrides.privateInput,
    tabId: overrides.tabId !== undefined ? overrides.tabId : 1,
    sessionId: overrides.sessionId !== undefined ? overrides.sessionId : 1,
    cwd: overrides.cwd ?? "/Users/dev/project",
    title: overrides.title ?? "zsh",
    name: overrides.name ?? null,
    program: overrides.program ?? "zsh",
    pid: overrides.pid !== undefined ? overrides.pid : 1000 + paneId,
    exited: overrides.exited !== undefined ? overrides.exited : null,
    readonly: overrides.readonly ?? false,
    location: overrides.location ?? "Local",
    connectionState: overrides.connectionState ?? "Ready",
    contextGeneration: overrides.contextGeneration ?? `ctx-1-${paneId}`,
    serverStatus: overrides.serverStatus ?? "connected",
    serverGeneration: overrides.serverGeneration ?? 1,
    activity: overrides.activity ?? "Idle",
    activityMessage: overrides.activityMessage ?? null,
    atPrompt: overrides.atPrompt ?? true,
    isPasswordInput: overrides.isPasswordInput ?? false,
    agentSession: overrides.agentSession !== undefined ? overrides.agentSession : null,
    lastOutputMs: overrides.lastOutputMs ?? 0,
  };
}

interface ScheduledTimer {
  readonly id: number;
  readonly runAt: number;
  readonly callback: () => void;
}

export function createMockQuickInputHost(
  options: MockQuickInputHostOptions = {},
): MockQuickInputHost {
  let currentTime = options.initialNow ?? 1_700_000_000_000;
  let panes: PaneSnapshot[] = (options.initialPanes ?? [createMockPane()]).map((p) => ({ ...p }));
  let focusedPaneId: number | null =
    options.focusedPaneId !== undefined ? options.focusedPaneId : (panes[0]?.paneId ?? null);

  let deliverHandler: MockQuickInputHostOptions["deliverHandler"] | null =
    options.deliverHandler ?? null;

  const storageMap = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  const passwordMap = new Map<number, boolean>();
  for (const pane of panes) {
    if (pane.isPasswordInput) passwordMap.set(pane.paneId, true);
  }

  const paneListeners = new Set<() => void>();
  const agentListeners = new Set<(event: AgentLifecycleEvent) => void>();

  const deliveries: MockDeliveryRecord[] = [];
  const focusRestores: number[] = [];
  const focusChanges: boolean[] = [];

  let nextTimerId = 1;
  const activeTimers = new Map<number, ScheduledTimer>();

  const timers: QuickInputTimerApi = {
    setTimeout(callback: () => void, ms: number): QuickInputTimerId {
      const id = nextTimerId++;
      const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
      activeTimers.set(id, { id, runAt: currentTime + delay, callback });
      return id as unknown as QuickInputTimerId;
    },
    clearTimeout(id: QuickInputTimerId): void {
      activeTimers.delete(id as unknown as number);
    },
  };

  const storage: QuickInputStorage = {
    async getItem(key: string): Promise<string | null> {
      return storageMap.has(key) ? storageMap.get(key)! : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      storageMap.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      storageMap.delete(key);
    },
  };

  function notifyPaneChange(): void {
    for (const listener of [...paneListeners]) {
      listener();
    }
  }

  let idCounter = 0;

  return {
    getFocusedPane(): PaneSnapshot | null {
      if (focusedPaneId === null) return null;
      return panes.find((p) => p.paneId === focusedPaneId) ?? null;
    },

    getPane(paneId: number): PaneSnapshot | null {
      return panes.find((p) => p.paneId === paneId) ?? null;
    },

    listPanes(): readonly PaneSnapshot[] {
      return panes;
    },

    subscribePaneChanges(listener: () => void): () => void {
      paneListeners.add(listener);
      return () => {
        paneListeners.delete(listener);
      };
    },

    subscribeAgentEvents(listener: (event: AgentLifecycleEvent) => void): () => void {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    },

    async deliverText(
      target: DeliveryTargetRequest,
      payload: string,
      deliveryOptions: DeliveryOptions,
    ): Promise<DeliveryResult> {
      deliveries.push({
        target,
        text: payload,
        options: deliveryOptions,
        timestamp: currentTime,
      });
      if (deliverHandler) {
        return await deliverHandler(target, payload, deliveryOptions);
      }
      return {
        ok: true,
        deliveredAt: currentTime,
      };
    },

    isPasswordInput(paneId: number): boolean {
      const pane = panes.find((p) => p.paneId === paneId);
      return Boolean(pane?.isPasswordInput || passwordMap.get(paneId));
    },

    restoreTerminalFocus(paneId: number | null): void {
      const target = paneId ?? focusedPaneId;
      if (target !== null) {
        focusRestores.push(target);
      }
    },

    onFocusChange(focused: boolean): void {
      focusChanges.push(focused);
    },

    storage,
    timers,
    now: () => currentTime,
    createId: () => `mock-id-${++idCounter}`,

    // Test mutation helpers
    setPanes(nextPanes: PaneSnapshot[]): void {
      panes = nextPanes.map((p) => ({ ...p }));
      if (focusedPaneId !== null && !panes.some((p) => p.paneId === focusedPaneId)) {
        focusedPaneId = panes[0]?.paneId ?? null;
      }
      notifyPaneChange();
    },

    updatePane(paneId: number, patch: Partial<PaneSnapshot>): void {
      let updated = false;
      panes = panes.map((p) => {
        if (p.paneId !== paneId) return p;
        updated = true;
        return { ...p, ...patch };
      });
      if (patch.isPasswordInput !== undefined) {
        if (patch.isPasswordInput) passwordMap.set(paneId, true);
        else passwordMap.delete(paneId);
      }
      if (updated) notifyPaneChange();
    },

    removePane(paneId: number): void {
      const before = panes.length;
      panes = panes.filter((p) => p.paneId !== paneId);
      passwordMap.delete(paneId);
      if (focusedPaneId === paneId) {
        focusedPaneId = panes[0]?.paneId ?? null;
      }
      if (panes.length !== before) notifyPaneChange();
    },

    setFocusedPane(paneId: number | null): void {
      if (focusedPaneId === paneId) return;
      focusedPaneId = paneId;
      notifyPaneChange();
    },

    emitAgentEvent(event: AgentLifecycleEvent): void {
      for (const listener of [...agentListeners]) {
        listener(event);
      }
    },

    setPasswordInput(paneId: number, active: boolean): void {
      if (active) passwordMap.set(paneId, true);
      else passwordMap.delete(paneId);
      panes = panes.map((p) => (p.paneId === paneId ? { ...p, isPasswordInput: active } : p));
      notifyPaneChange();
    },

    setDeliverHandler(handler): void {
      deliverHandler = handler;
    },

    deliveries,
    focusRestores,
    focusChanges,

    advanceTime(ms: number): void {
      const targetTime = currentTime + Math.max(0, ms);
      while (true) {
        let nextTimer: ScheduledTimer | null = null;
        for (const t of activeTimers.values()) {
          if (t.runAt <= targetTime) {
            if (!nextTimer || t.runAt < nextTimer.runAt || (t.runAt === nextTimer.runAt && t.id < nextTimer.id)) {
              nextTimer = t;
            }
          }
        }
        if (!nextTimer) break;
        activeTimers.delete(nextTimer.id);
        currentTime = Math.max(currentTime, nextTimer.runAt);
        nextTimer.callback();
      }
      currentTime = Math.max(currentTime, targetTime);
    },

    getStorageSnapshot(): Record<string, string> {
      return Object.fromEntries(storageMap.entries());
    },

    getListenerCount(): { pane: number; agent: number } {
      return { pane: paneListeners.size, agent: agentListeners.size };
    },

    getActiveTimerCount(): number {
      return activeTimers.size;
    },
  };
}

// ---------------------------------------------------------------------------
// Live Nex adapter
// ---------------------------------------------------------------------------

export interface NexQuickInputHostDeps {
  getModel(): Model;
  getStatus(): Status;
  getFocusedPaneId(): number | null;
  getTarget(): PaneTarget | null;
  acceptsInput?(): boolean;
  subscribeStateChanges: QuickInputHost["subscribePaneChanges"];
  subscribePaneEvents(listener: (event: PaneEvent) => void): () => void;
  restoreTerminalFocus: QuickInputHost["restoreTerminalFocus"];
  onFocusChange: QuickInputHost["onFocusChange"];
  acknowledgeAgentState: QuickInputHost["acknowledgeAgentState"];
  storage: QuickInputStorage;
  submit: typeof submitPaneInput;
}

const phases: Record<PaneActivity, AgentActivityPhase> = {
  Working: "working", Done: "done", Idle: "idle", Blocked: "blocked", Error: "error",
};

/** Do not infer a host from a title, cwd or executable. The private server
 * context and focused target are the authority for all built-ins. */
export function createNexQuickInputHost(deps: NexQuickInputHostDeps): QuickInputHost {
  let eventSeq = 0;
  let lastModel: Model | undefined;
  const owners = new Map<number, { sessionId: number; tabId: number }>();

  function snapshot(p: PaneInfo): PaneSnapshot {
    const model = deps.getModel();
    if (model !== lastModel) {
      owners.clear();
      for (const s of model.sessions) for (const t of s.tabs) {
        for (const id of tabPanes(t)) owners.set(id, { sessionId: s.id, tabId: t.id });
      }
      lastModel = model;
    }
    const owner = owners.get(p.id);
    const status = deps.getStatus();
    const server = status.server;
    const ctx = p.context;
    const location = ctx?.location ?? "Unknown";
    const pid = p.foreground_pid;
    // A remote viewer's PID is local. It is never proof of a remote agent.
    const agent = location === "Local" && pid && p.program && p.activity !== "Idle"
      ? { agentId: `${p.program}:${pid}`, agentEpoch: pid, foregroundPid: pid,
          source: p.program, phase: phases[p.activity], updatedAt: Date.now() }
      : null;
    return {
      paneId: p.id, tabId: owner?.tabId ?? null, sessionId: owner?.sessionId ?? null,
      serverInstance: server ? `${server.pid}:${server.started_at}` : undefined,
      cwd: p.cwd, title: p.title, name: p.name, program: p.program,
      pid: p.pid, exited: p.exited, location,
      readonly: !owner || (server?.protocol ?? 0) < 10 ||
        (ctx?.state === "Ready" && (!ctx.generation || !p.cwd || p.password_input == null)),
      connectionState: ctx?.state ?? "Unknown", contextGeneration: ctx?.generation ?? "",
      serverStatus: status.state, serverGeneration: status.generation,
      activity: p.activity, activityMessage: p.activity_message, atPrompt: p.at_prompt,
      isPasswordInput: p.password_input === true,
      privateInput: !server || p.password_input !== false || location === "Unknown" || ctx?.state !== "Ready",
      agentSession: agent, lastOutputMs: p.last_output_ms,
    };
  }

  function getPane(id: number | null) {
    const pane = deps.getModel().panes.find(p => p.id === id);
    return pane ? snapshot(pane) : null;
  }

  return {
    getFocusedPane: () => getPane(deps.getFocusedPaneId()),
    getPane,
    listPanes: () => deps.getModel().panes.map(snapshot),
    subscribePaneChanges(listener) {
      const off = deps.subscribeStateChanges(listener);
      return () => { off(); owners.clear(); lastModel = undefined; };
    },
    subscribeAgentEvents(listener) {
      return deps.subscribePaneEvents((event) => {
        if (event.type !== "activity" && event.type !== "exited") return;
        const pane = getPane(event.pane);
        const agent = pane?.agentSession;
        if (!pane || !agent || deps.getFocusedPaneId() !== pane.paneId) return;
        // The model uses serde enum names ("Done"), while native events
        // carry Activity::word() ("done").
        const word = event.type === "exited" ? "exited" : event.activity.toLowerCase();
        const kind = word === "done" ? "completed" :
          word === "exited" || word === "working" || word === "blocked" || word === "error" ? word : null;
        if (kind) listener({
          kind, eventId: `nex-ev-${++eventSeq}`, paneId: pane.paneId, targetKey: paneKey(pane),
          agentId: agent.agentId, agentEpoch: agent.agentEpoch, timestamp: Date.now(), tier: "detector",
        });
      });
    },
    async verifyAgentForeground(id, expected) {
      const pane = getPane(id);
      return deps.getFocusedPaneId() === id && !!expected && pane?.agentSession?.agentId === expected &&
        pane.agentSession.phase === "done" && !pane.privateInput;
    },
    async deliverText(request, text, options) {
      const pane = getPane(request.paneId);
      const reason = verifyTargetBindingSnapshot(request, pane, !!pane?.isPasswordInput) ?? validatePayload(text);
      if (reason) return { ok: false, reason, message: "Cannot submit this message to the current terminal." };
      const target = deps.getTarget();
      if (deps.acceptsInput?.() === false || !target || !pane || target.pane !== request.paneId || target.generation !== request.contextGeneration ||
          target.serverGeneration !== request.serverGeneration || deps.getFocusedPaneId() !== request.paneId) {
        return { ok: false, reason: "target-mismatch", message: "Select the original terminal to send." };
      }
      const automatic = options.source === "queue-auto";
      const agent = automatic ? pane.agentSession : null;
      if (automatic && (!agent?.foregroundPid || !agent.source || agent.phase !== "done" || pane.privateInput)) {
        return { ok: false, reason: "agent-not-foreground", message: "Check the agent before sending." };
      }
      // The server rechecks the binding at write time. No raw text fallback,
      // client-side delayed Return or retry after an ambiguous reply.
      const result = await deps.submit(target, text, agent?.source ?? undefined, agent?.foregroundPid ?? undefined);
      if (result === "sent") return { ok: true, deliveredAt: Date.now() };
      if (result === "delivery-failed") return {
        ok: false, reason: "transport-error", message: "Delivery unconfirmed. Check the terminal before retrying.",
      };
      const messages = {
        "password-input": "Finish entering the password in the terminal.",
        "target-mismatch": "Terminal changed. Check the target before sending.",
        "unsafe-payload": "This terminal cannot safely paste this message.",
        "agent-not-foreground": "Check the agent before sending.",
      };
      return { ok: false, reason: result, message: messages[result] };
    },
    restoreTerminalFocus: deps.restoreTerminalFocus,
    onFocusChange: deps.onFocusChange,
    acknowledgeAgentState: deps.acknowledgeAgentState,
    storage: deps.storage,
  };
}
