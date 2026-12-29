// Injectable host adapters for OMG 1.x Quick Input:
// 1. `createNexQuickInputHost`: dual-branch adapter supporting both `nex/main`
//    and `nex/remote-runtime` (`PaneContext`/`PaneLocation`/`generation`).
//    Routes interactive PTY input ONLY via terminal `paste()` / `sendText()`
//    — NEVER non-interactive `runPaneCommand` (`ExecPane`).
// 2. `createMockQuickInputHost`: deterministic in-memory test host with virtual
//    clock/timers, listener/timer accounting, and full state injection helpers.

import type {
  AgentActivityPhase,
  AgentLifecycleEvent,
  AgentSessionInfo,
  DeliveryOptions,
  DeliveryResult,
  DeliveryTargetRequest,
  PaneActivity,
  PaneConnectionState,
  PaneLocation,
  PaneSnapshot,
  QuickInputHost,
  QuickInputStorage,
  QuickInputTimerApi,
  QuickInputTimerId,
  ServerConnectionState,
} from "./types";
import { isPanePasswordLocked, verifyTargetBindingSnapshot } from "./safety";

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
        bracketed: deliveryOptions.useBracketedPaste,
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
// Live Nex Host Adapter (Dual `nex/main` + `nex/remote-runtime` Compatible)
// ---------------------------------------------------------------------------

/** Structural shape matching `nex/remote-runtime`'s `PaneContext` without hard branch imports. */
export interface NexPaneContextLike {
  readonly location: PaneLocation;
  readonly state: PaneConnectionState;
  readonly generation: string;
}

/** Structural shape matching `PaneInfo` on both `nex/main` and `nex/remote-runtime`. */
export interface NexPaneInfoLike {
  readonly id: number;
  readonly name: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly program: string;
  readonly pid: number | null;
  readonly exited: number | null;
  readonly readonly?: boolean;
  readonly activity: PaneActivity;
  readonly activity_message: string | null;
  readonly last_output_ms: number;
  readonly at_prompt: boolean;
  /** Present on `nex/remote-runtime`; absent on `nex/main`. */
  readonly context?: NexPaneContextLike | null;
}

export interface NexLayoutLike {
  readonly Pane?: number;
  readonly Split?: { readonly children: readonly (readonly [number, NexLayoutLike])[] };
}

export interface NexTabInfoLike {
  readonly id: number;
  readonly focused: number;
  readonly layout: NexLayoutLike;
  readonly floats?: readonly { readonly pane: number }[];
}

export interface NexSessionInfoLike {
  readonly id: number;
  readonly tabs: readonly NexTabInfoLike[];
}

export interface NexModelLike {
  readonly sessions: readonly NexSessionInfoLike[];
  readonly panes: readonly NexPaneInfoLike[];
}

export interface NexStatusLike {
  readonly state: ServerConnectionState;
  readonly generation: number;
}

export type NexPaneEventLike =
  | { readonly type: "activity"; readonly pane: number; readonly activity: string; readonly message: string | null }
  | { readonly type: "exited"; readonly pane: number; readonly code: number }
  | { readonly type: "commandFinished"; readonly pane: number; readonly code: number | null; readonly millis: number }
  | { readonly type: string; readonly pane?: number };

export interface NexTerminalRefLike {
  paste(text: string): void;
  sendText(text: string): void;
  focus(): void;
}

export interface NexQuickInputHostDeps {
  readonly getModel: () => NexModelLike;
  readonly getStatus: () => NexStatusLike;
  readonly getFocusedPaneId: () => number | null;
  readonly subscribeStateChanges: (listener: () => void) => () => void;
  readonly subscribePaneEvents: (listener: (event: NexPaneEventLike) => void) => () => void;
  /** Mounted terminal view ref (`terminalRef(paneId)`). Supports bracketed paste & focus. */
  readonly getTerminalRef: (paneId: number) => NexTerminalRefLike | undefined;
  /**
   * Optional raw interactive PTY input fallback (`Nex.sendText`) for unmounted panes.
   * NEVER wire `runPaneCommand` (`ExecPane`) here.
   */
  readonly sendRawText?: (paneId: number, text: string) => void;
  /** Optional host password / no-echo detector (when runtime exposes PTY echo state). */
  readonly isPasswordInput?: (paneId: number) => boolean;
  /** Optional foreground agent liveness check before auto-delivery. */
  readonly verifyAgentForeground?: (paneId: number, expectedAgentId: string | null) => Promise<boolean>;
  /** Optional hook to acknowledge terminal agent Done/Error state (e.g. `markSeen`). */
  readonly acknowledgeAgentState?: (paneId: number) => void;
  /** Optional hook notified when Quick Input gains/loses keyboard focus (e.g. `panesCovered`). */
  readonly onFocusChange?: (focused: boolean) => void;
  readonly storage: QuickInputStorage;
  readonly now?: () => number;
  readonly timers?: QuickInputTimerApi;
  readonly createId?: () => string;
  readonly onAttachmentPaste?: QuickInputHost["onAttachmentPaste"];
  readonly importExternalDraft?: QuickInputHost["importExternalDraft"];
}

function collectLayoutPanes(layout: NexLayoutLike | undefined, out: number[]): void {
  if (!layout) return;
  if (typeof layout.Pane === "number") {
    out.push(layout.Pane);
    return;
  }
  if (layout.Split && Array.isArray(layout.Split.children)) {
    for (const [, child] of layout.Split.children) {
      collectLayoutPanes(child, out);
    }
  }
}

function findPaneOwnership(
  model: NexModelLike,
  paneId: number,
): { readonly tabId: number | null; readonly sessionId: number | null } {
  for (const session of model.sessions) {
    for (const tab of session.tabs) {
      const ids: number[] = [];
      collectLayoutPanes(tab.layout, ids);
      if (tab.floats) {
        for (const f of tab.floats) ids.push(f.pane);
      }
      if (ids.includes(paneId)) {
        return { tabId: tab.id, sessionId: session.id };
      }
    }
  }
  return { tabId: null, sessionId: null };
}

function fallbackConnectionState(serverState: ServerConnectionState): PaneConnectionState {
  switch (serverState) {
    case "connected":
      return "Ready";
    case "connecting":
      return "Connecting";
    case "disconnected":
    case "idle":
      return "Disconnected";
  }
}

function activityToPhase(activity: PaneActivity): AgentActivityPhase {
  switch (activity) {
    case "Working":
      return "working";
    case "Blocked":
      return "blocked";
    case "Error":
      return "error";
    case "Done":
      return "done";
    default:
      return "idle";
  }
}

function normalizeNexEventKind(activity: string): AgentLifecycleEvent["kind"] | null {
  switch (activity) {
    case "Working":
      return "working";
    case "Blocked":
      return "blocked";
    case "Done":
      return "completed";
    case "Error":
      return "error";
    default:
      return null;
  }
}

/**
 * Adapts a live Nex host (`nex/main` or `nex/remote-runtime`) to `QuickInputHost`.
 *
 * Interactive delivery safety:
 * - Re-verifies target identity, connection readiness, generations, and password lock
 *   BOTH before pasting text AND after the pre-Enter settle delay before sending `\r`.
 * - Delivers ONLY via interactive PTY methods (`terminalRef.paste`/`sendText` or
 *   `deps.sendRawText`), NEVER non-interactive `runPaneCommand`.
 */
export function createNexQuickInputHost(deps: NexQuickInputHostDeps): QuickInputHost {
  const getNow = () => (deps.now ? deps.now() : Date.now());
  const setTimer = (fn: () => void, ms: number): QuickInputTimerId =>
    deps.timers ? deps.timers.setTimeout(fn, ms) : setTimeout(fn, ms);
  const clearTimer = (id: QuickInputTimerId): void => {
    if (deps.timers) deps.timers.clearTimeout(id);
    else clearTimeout(id);
  };

  let eventSeq = 0;
  const epochByPane = new Map<number, number>();
  const lastProgramByPane = new Map<number, string>();

  function getAgentEpoch(paneId: number, program: string): number {
    const prevProgram = lastProgramByPane.get(paneId);
    let epoch = epochByPane.get(paneId) ?? 1;
    if (prevProgram !== undefined && prevProgram !== program) {
      epoch += 1;
    }
    epochByPane.set(paneId, epoch);
    lastProgramByPane.set(paneId, program);
    return epoch;
  }

  function toSnapshot(pane: NexPaneInfoLike, model: NexModelLike, status: NexStatusLike): PaneSnapshot {
    const ownership = findPaneOwnership(model, pane.id);
    const ctx = pane.context;
    const location: PaneLocation = ctx ? ctx.location : "Local";
    const connectionState: PaneConnectionState = ctx
      ? ctx.state
      : fallbackConnectionState(status.state);
    const contextGeneration = ctx
      ? ctx.generation
      : `main:${status.generation}:${pane.id}`;

    const passwordActive = deps.isPasswordInput ? Boolean(deps.isPasswordInput(pane.id)) : false;
    const agentEpoch = getAgentEpoch(pane.id, pane.program);
    const agentSession: AgentSessionInfo | null =
      pane.activity !== "Idle"
        ? {
            agentId: `nex-pane-${pane.id}:${pane.program || "agent"}`,
            agentEpoch,
            source: pane.program || null,
            phase: activityToPhase(pane.activity),
            foregroundPid: pane.pid,
            tier: "detector",
            message: pane.activity_message,
            updatedAt: getNow(),
          }
        : null;

    return {
      paneId: pane.id,
      tabId: ownership.tabId,
      sessionId: ownership.sessionId,
      cwd: pane.cwd,
      title: pane.title,
      name: pane.name,
      program: pane.program,
      pid: pane.pid,
      exited: pane.exited,
      readonly: pane.readonly ?? false,
      location,
      connectionState,
      contextGeneration,
      serverStatus: status.state,
      serverGeneration: status.generation,
      activity: pane.activity,
      activityMessage: pane.activity_message,
      atPrompt: pane.at_prompt,
      isPasswordInput: passwordActive,
      agentSession,
      lastOutputMs: pane.last_output_ms,
    };
  }

  function getPane(paneId: number): PaneSnapshot | null {
    const model = deps.getModel();
    const raw = model.panes.find((p) => p.id === paneId);
    if (!raw) return null;
    return toSnapshot(raw, model, deps.getStatus());
  }

  function listPanes(): readonly PaneSnapshot[] {
    const model = deps.getModel();
    const status = deps.getStatus();
    return model.panes.map((p) => toSnapshot(p, model, status));
  }

  function getFocusedPane(): PaneSnapshot | null {
    const id = deps.getFocusedPaneId();
    return id === null ? null : getPane(id);
  }

  function sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      setTimer(resolve, ms);
    });
  }

  let pendingFocusTimer: QuickInputTimerId | null = null;

  return {
    getFocusedPane,
    getPane,
    listPanes,

    subscribePaneChanges(listener: () => void): () => void {
      return deps.subscribeStateChanges(listener);
    },

    subscribeAgentEvents(listener: (event: AgentLifecycleEvent) => void): () => void {
      return deps.subscribePaneEvents((raw) => {
        if (typeof raw.pane !== "number") return;
        const paneId = raw.pane;
        const pane = getPane(paneId);
        const program = pane?.program || "agent";
        const epoch = getAgentEpoch(paneId, program);
        const agentId = `nex-pane-${paneId}:${program}`;

        if (raw.type === "activity" && "activity" in raw && typeof raw.activity === "string") {
          const kind = normalizeNexEventKind(raw.activity);
          if (!kind) return;
          listener({
            eventId: `nex-ev-${++eventSeq}`,
            paneId,
            agentId,
            agentEpoch: epoch,
            kind,
            timestamp: getNow(),
            message: "message" in raw ? (raw.message as string | null) : null,
            tier: "detector",
          });
        } else if (raw.type === "exited") {
          epochByPane.set(paneId, epoch + 1);
          listener({
            eventId: `nex-ev-${++eventSeq}`,
            paneId,
            agentId,
            agentEpoch: epoch,
            kind: "exited",
            timestamp: getNow(),
            tier: "detector",
          });
        }
      });
    },

    async deliverText(
      target: DeliveryTargetRequest,
      payload: string,
      options: DeliveryOptions,
    ): Promise<DeliveryResult> {
      const checkBefore = verifyTargetBindingSnapshot(
        target,
        getPane(target.paneId),
        isPanePasswordLocked(getPane(target.paneId), deps),
      );
      if (checkBefore) {
        return { ok: false, reason: checkBefore, message: `Delivery blocked (${checkBefore}).` };
      }

      const ref = deps.getTerminalRef(target.paneId);
      let bracketed = false;
      try {
        if (ref) {
          if (options.useBracketedPaste) {
            ref.paste(payload);
            bracketed = true;
          } else {
            ref.sendText(payload);
          }
        } else if (deps.sendRawText) {
          deps.sendRawText(target.paneId, payload);
        } else {
          return {
            ok: false,
            reason: "no-pane",
            message: "No interactive terminal writer is available for this pane.",
          };
        }

        if (options.appendReturn) {
          if (options.preEnterDelayMs > 0) {
            await sleep(options.preEnterDelayMs);
          }
          // Re-verify live pane readiness, generations, and password mode before sending Enter.
          const liveAfterDelay = getPane(target.paneId);
          const checkAfter = verifyTargetBindingSnapshot(
            target,
            liveAfterDelay,
            isPanePasswordLocked(liveAfterDelay, deps),
          );
          if (checkAfter) {
            return {
              ok: false,
              reason: checkAfter,
              message: `Aborted Enter submission after settle delay (${checkAfter}).`,
            };
          }
          const refAfter = deps.getTerminalRef(target.paneId);
          if (refAfter) {
            refAfter.sendText("\r");
          } else if (deps.sendRawText) {
            deps.sendRawText(target.paneId, "\r");
          } else {
            return {
              ok: false,
              reason: "no-pane",
              message: "Terminal writer disappeared before submitting Return.",
            };
          }
        }

        return { ok: true, deliveredAt: getNow(), bracketed };
      } catch (err) {
        return {
          ok: false,
          reason: "transport-error",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    isPasswordInput: deps.isPasswordInput,
    verifyAgentForeground: deps.verifyAgentForeground,
    acknowledgeAgentState: deps.acknowledgeAgentState,

    restoreTerminalFocus(paneId: number | null): void {
      const targetId = paneId ?? deps.getFocusedPaneId();
      if (targetId === null) return;
      if (pendingFocusTimer !== null) {
        clearTimer(pendingFocusTimer);
        pendingFocusTimer = null;
      }
      pendingFocusTimer = setTimer(() => {
        pendingFocusTimer = null;
        deps.getTerminalRef(targetId)?.focus();
      }, 0);
    },

    onFocusChange: deps.onFocusChange,
    storage: deps.storage,
    now: getNow,
    timers: deps.timers,
    createId: deps.createId,
    onAttachmentPaste: deps.onAttachmentPaste,
    importExternalDraft: deps.importExternalDraft,
  };
}
