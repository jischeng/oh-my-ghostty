// Lifecycle, trigger, coalescing, race-protection, and title-resolution coordinator
// for OMG 1.x AI Rename.
//
// Core guarantees:
// 1. Clean enable / disable / dispose teardown: unsubscribes ALL listeners
//    (`WorkspaceHost`, `AgentSessionHost`, `configStore`), clears ALL timers,
//    aborts ALL in-flight `AbortController`s, and clears flights cleanly.
// 2. Same-conversation flight coalescing across panes/tabs with per-host seed
//    serialization (`seedLanes` keyed by `scopeKey`) and last-owner cancellation.
// 3. Strict 4-slot isolation, manual rename lock, late AI response race guard
//    (`configurationEpoch` + `flight.token` + live owner/lock re-check),
//    restore automatic naming, and safe offline/failure handling.
// 4. Strict local vs remote session identity isolation; `unknown` scopes never bind.

import { signal, type Accessor } from "nsh";
import { tabPanes, type Activity, type PaneEvent, type PaneInfo, type TabInfo } from "../../nex/types";
import {
  createSystemClockHost,
  isExternalAiReady,
  resolveActiveProvider,
  resolveEffectiveLanguage,
  type AiRenameConfigStore,
  type ConfigChangeMeta,
} from "./config";
import { cleanPromptSeedText, extractProjectName } from "./redactor";
import {
  resolvePaneTitle as resolvePaneTitlePure,
  resolveTabTitle as resolveTabTitlePure,
  type PaneTitleInput,
  type ResolvedTitleResult,
} from "./resolver";
import {
  NATIVE_TITLE_MAX_WIDTH,
  containsCJK,
  extractLocalFallbackTitle,
  normalizeDisplayTitle,
  sanitizeTitle,
} from "./sanitizer";
import type { TitleStore } from "./store";
import {
  makeConversationKey,
  serializeConversationKey,
  serializeScopeKey,
  type AgentConversationKey,
  type AgentSessionHost,
  type AiRenameCircuitState,
  type AiRenameConfig,
  type AiRenameErrorCode,
  type AiRenameErrorInfo,
  type AiRenameRuntimeStatus,
  type AiRenameTrigger,
  type ClockHost,
  type ManualRenameResult,
  type ModelTitleGenerator,
  type PaneAgentBinding,
  type RestoreAutoResult,
  type StoredTitleRecord,
  type StoredTitleSource,
  type TimerHandle,
  type TitleChangeReason,
  type TitleGenerationOutcome,
  type TitleGenerationRequest,
  type TitleSlotHost,
  type WorkspaceHost,
} from "./types";

// ---------------------------------------------------------------------------
// Public Interfaces
// ---------------------------------------------------------------------------

export interface AiRenameCoordinatorOptions {
  readonly workspace: WorkspaceHost;
  readonly titleSlots: TitleSlotHost;
  readonly agentSessions: AgentSessionHost;
  readonly configStore: AiRenameConfigStore;
  readonly titleStore: TitleStore;
  readonly modelGenerator: ModelTitleGenerator;
  readonly clock?: ClockHost;
  /** Locale used when `config.language === "auto"` (string or getter). */
  readonly locale?: string | (() => string | null | undefined);
  /** Local home directory for `extractProjectName` and path abbreviation. */
  readonly homeDir?: string | null;
}

export interface RegenerateTabOptions {
  /** Clear Slot 1 tab manual title AFTER forced generation succeeds (default `true`). */
  readonly clearTabManual?: boolean;
  /** Clear Slot 1 pane manual title AFTER forced generation succeeds (default `true`). */
  readonly clearPaneManual?: boolean;
}

export interface AiRenameCoordinator {
  /** Reactive runtime status signal for Settings UI and quick-action views. */
  readonly status: Accessor<AiRenameRuntimeStatus>;

  /** Starts listening to hosts and evaluating bound conversations (idempotent). */
  enable(): void;
  /** Stops ALL listeners, clears ALL timers, aborts ALL in-flight requests, and clears flights. */
  disable(): void;
  /** Permanently tears down the coordinator (same full cleanup as `disable()`, cannot be re-enabled). */
  dispose(): void;
  /** True when active, not disposed, and `config.enabled === true`. */
  isEnabled(): boolean;

  /** Immediately evaluates all panes/bindings in the current workspace model. */
  evaluateNow(): void;
  /** Explicitly releases one pane owner (cancels its conversation flight iff it was the last owner). */
  releaseOwner(paneId: number): void;
  /** Increments `configurationEpoch` and clears settle cooldowns so eligible conversations re-evaluate. */
  invalidateSettledState(): void;

  /** Locks a tab with a manual user title (Slot 1) and protects it from background/late AI writes. */
  lockManualTitle(tabId: number, title: string): Promise<void>;
  /** Locks a pane with a manual user title (Slot 1). */
  lockPaneManualTitle(paneId: number, title: string): Promise<void>;

  /** Explicitly generates / refreshes AI title(s) for all bound panes in a tab (in focus order). */
  regenerateTab(tabId: number, options?: RegenerateTabOptions): Promise<ManualRenameResult>;
  /** Convenience wrapper running `regenerateTab` on the currently focused tab. */
  regenerateFocusedTab(options?: RegenerateTabOptions): Promise<ManualRenameResult>;
  /** Workspace-wide batch rename skipping manually named tabs and preserving per-pane manual titles. */
  regenerateAllTabs(): Promise<ManualRenameResult[]>;

  /** Unlocks manual lock, clears Slot 1 manual override, notifies host, and triggers re-evaluation. */
  restoreAutoNaming(tabId: number): Promise<RestoreAutoResult>;
  /** Convenience wrapper running `restoreAutoNaming` on the currently focused tab. */
  restoreAutoNamingFocusedTab(): Promise<RestoreAutoResult>;

  /** True iff `tabId` exists and contains at least one pane with a verified agent binding. */
  canAutoRenameTab(tabId: number): boolean;

  /** Resolves the effective display title and subtitle for a tab using 4-slot precedence. */
  resolveTabTitle(tabId: number): ResolvedTitleResult;
  /** Resolves the effective display title and subtitle for a pane using 4-slot precedence. */
  resolvePaneTitle(paneId: number): ResolvedTitleResult;
}

// ---------------------------------------------------------------------------
// Internal Types
// ---------------------------------------------------------------------------

interface PaneTrackState {
  paneId: number;
  tabId: number | null;
  conversationKey: string | null;
  key: AgentConversationKey | null;
  activity: Activity;
  allowsGeneration: boolean;
  programStatusTitle: string | null;
}

interface ForcedPaneOutcome {
  readonly ok: boolean;
  readonly paneId: number;
  readonly title: string | null;
  readonly source: StoredTitleSource | null;
  readonly outcome?: TitleGenerationOutcome["status"];
  readonly error?: string;
}

interface ForcedWaiter {
  readonly paneId: number;
  readonly tabId: number | null;
  readonly clearTabManual: boolean;
  readonly clearPaneManual: boolean;
  readonly resolve: (result: ForcedPaneOutcome) => void;
}

interface TitleFlight {
  readonly token: number;
  readonly canonicalKey: string;
  readonly key: AgentConversationKey;
  readonly abortController: AbortController;
  readonly epoch: number;
  readonly owners: Set<number>;
  readonly generatingOwners: Set<number>;
  readonly manualTabsByOwner: Map<number, number>;
  readonly forcedWaiters: ForcedWaiter[];
  forced: boolean;
  isGenerating: boolean;
  pendingForcedRetry: boolean;
  sawCompletedTurn: boolean;
  needsReevaluation: boolean;
  trigger: AiRenameTrigger;
  retryTimer: TimerHandle | null;
  cancelSleep: (() => void) | null;
}

interface GenerationInput {
  readonly firstPrompt: string | null;
  readonly nativeTitle: string | null;
  readonly cwd: string | null;
  readonly rawPromptForFallback: string | null;
  readonly allowGeneratedOverNative: boolean;
  readonly supersededNativeTitle: string | null;
  readonly forceStoreWrite: boolean;
  readonly preserveUserRequested: boolean;
}

const DEFAULT_CIRCUIT_STATE: AiRenameCircuitState = {
  state: "closed",
  consecutiveFailures: 0,
  pausedUntil: null,
  inFlight: 0,
  queued: 0,
  lastError: null,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeActivity(raw: string | undefined | null): Activity {
  switch (raw) {
    case "Working":
    case "Blocked":
    case "Error":
    case "Done":
    case "Idle":
      return raw;
    default:
      return "Idle";
  }
}

function defaultFocusOrderedPanes(tab: TabInfo): number[] {
  const all = tabPanes(tab);
  if (all.length === 0) return [tab.focused];
  const seen = new Set<number>();
  const out: number[] = [];
  if (all.includes(tab.focused)) {
    seen.add(tab.focused);
    out.push(tab.focused);
  }
  for (const id of all) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function configFingerprint(cfg: AiRenameConfig): string {
  return JSON.stringify({
    enabled: cfg.enabled,
    mode: cfg.mode,
    alwaysUseAI: cfg.alwaysUseAI,
    language: cfg.language,
    maxWidth: cfg.maxWidth,
    customPrompt: cfg.customPrompt,
    allowExternalRequests: cfg.allowExternalRequests,
    route: cfg.route,
    providers: cfg.providers.map((p) => ({
      id: p.id,
      kind: p.kind,
      baseURL: p.baseURL,
      enabled: p.enabled,
      models: p.models.map((m) => ({ id: m.id, maxOutputTokens: m.maxOutputTokens ?? null })),
    })),
  });
}

function mapOutcomeToErrorCode(
  outcome: TitleGenerationOutcome,
  privacyOptInRequired: boolean,
): AiRenameErrorCode {
  switch (outcome.status) {
    case "disabled":
    case "unconfigured":
      return privacyOptInRequired ? "privacy_opt_in_required" : "unconfigured";
    case "auth_blocked":
      return "auth_failed";
    case "timeout":
      return "timeout";
    case "paused":
      return "paused";
    case "empty_output":
      return "empty_output";
    case "truncated_output":
      return "truncated_output";
    case "rejected_or_cancelled":
      return "cancelled";
    case "error":
      if (outcome.httpStatus === 401 || outcome.httpStatus === 403) return "auth_failed";
      if (outcome.httpStatus === 429) return "rate_limited";
      return "unknown";
    default:
      return "unknown";
  }
}

function outcomeErrorMessage(outcome: TitleGenerationOutcome): string {
  if ("reason" in outcome && typeof outcome.reason === "string" && outcome.reason.trim()) {
    return outcome.reason.trim();
  }
  switch (outcome.status) {
    case "disabled":
      return "AI Rename is disabled.";
    case "unconfigured":
      return "AI title model is not configured.";
    case "auth_blocked":
      return "AI provider authentication failed.";
    case "paused":
      return "AI title generation is temporarily paused.";
    case "timeout":
      return "AI title request timed out.";
    case "empty_output":
      return "AI model returned an empty title.";
    case "truncated_output":
      return "AI model output was truncated.";
    case "rejected_or_cancelled":
      return "AI title request was cancelled.";
    default:
      return "AI title generation failed.";
  }
}

function raceWithAbort<T>(promise: Promise<T>, signalObj: AbortSignal): Promise<T | null> {
  if (signalObj.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signalObj.removeEventListener("abort", onAbort);
      resolve(null);
    };
    signalObj.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signalObj.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signalObj.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAiRenameCoordinator(
  options: AiRenameCoordinatorOptions,
): AiRenameCoordinator {
  const { workspace, titleSlots, agentSessions, configStore, titleStore, modelGenerator } = options;
  const clock: ClockHost = options.clock ?? createSystemClockHost();

  function getLocale(): string | null | undefined {
    if (typeof options.locale === "function") return options.locale();
    return options.locale;
  }

  let active = false;
  let disposed = false;
  let configurationEpoch = 0;
  let nextFlightToken = 1;
  let lastConfigFp = configFingerprint(configStore.config());
  let lastMode = configStore.config().mode;
  let lastError: AiRenameErrorInfo | null = null;
  let lastRenamedAt: number | null = null;

  // Subscriptions: runtime workspace/agent listeners detach whenever `config.enabled` is false;
  // `configUnsubscribe` stays active while `enable()`d and detaches on `disable()`/`dispose()`.
  const runtimeUnsubscribes: Array<() => void> = [];
  let configUnsubscribe: (() => void) | null = null;
  /** Internal revision signal bumped on manual lock/unlock & display title updates for NSH UI reactivity. */
  const titleRevisionSig = signal<number>(0);

  function bumpTitleRevision() {
    if (!disposed) {
      titleRevisionSig.update((n) => n + 1);
    }
  }

  // Tracked timers so disable()/dispose() can guarantee zero leaked timers.
  const trackedTimers = new Set<TimerHandle>();
  let evalTimer: TimerHandle | null = null;

  // Lifecycle state tables.
  const paneStates = new Map<number, PaneTrackState>();
  const flights = new Map<string, TitleFlight>();
  const settledAtByKey = new Map<string, number>();
  const seenKeys = new Set<string>();
  /** Tracks explicit CLI user `/rename` titles so `alwaysUseAI` never rewrites them. */
  const userRenamedNativeByKey = new Map<string, string>();
  /** Per-host serialized seed-reading lanes keyed by `serializeScopeKey(scope)`. */
  const seedLanes = new Map<string, Promise<void>>();

  function buildStatus(): AiRenameRuntimeStatus {
    const cfg = configStore.config();
    const activeProvider = resolveActiveProvider(cfg);
    const generatingKeys: string[] = [];
    const manualTabs = new Set<number>();

    for (const flight of flights.values()) {
      if (flight.isGenerating) {
        generatingKeys.push(flight.canonicalKey);
      }
      for (const tabId of flight.manualTabsByOwner.values()) {
        manualTabs.add(tabId);
      }
    }

    const circuit = modelGenerator.getCircuitState?.() ?? {
      ...DEFAULT_CIRCUIT_STATE,
      lastError,
    };

    return {
      enabled: active && !disposed && cfg.enabled,
      mode: cfg.mode,
      externalAiReady: isExternalAiReady(cfg),
      privacyOptInRequired: cfg.enabled && activeProvider !== null && !cfg.allowExternalRequests,
      activeProviderName: activeProvider?.name ?? null,
      activeModel: cfg.route?.model ?? null,
      generatingCount: generatingKeys.length,
      generatingKeys: generatingKeys.sort(),
      manualRenamingTabIds: Array.from(manualTabs).sort((a, b) => a - b),
      circuit,
      lastError,
      lastRenamedAt,
    };
  }

  const statusSig = signal<AiRenameRuntimeStatus>(buildStatus());

  function refreshStatus() {
    if (disposed) {
      statusSig.set({
        ...buildStatus(),
        enabled: false,
        generatingCount: 0,
        generatingKeys: [],
        manualRenamingTabIds: [],
      });
      return;
    }
    statusSig.set(buildStatus());
  }

  function scheduleTrackedTimeout(fn: () => void, ms: number): TimerHandle {
    const handle = clock.setTimeout(() => {
      trackedTimers.delete(handle);
      fn();
    }, ms);
    trackedTimers.add(handle);
    return handle;
  }

  function clearTrackedTimeout(handle: TimerHandle | null) {
    if (handle === null) return;
    trackedTimers.delete(handle);
    clock.clearTimeout(handle);
  }

  function clearAllTimers() {
    if (evalTimer !== null) {
      clearTrackedTimeout(evalTimer);
      evalTimer = null;
    }
    for (const handle of [...trackedTimers]) {
      clock.clearTimeout(handle);
      trackedTimers.delete(handle);
    }
  }

  function isActiveAndEnabled(): boolean {
    return active && !disposed && configStore.config().enabled;
  }

  function isSettled(canonicalKey: string, cfg: AiRenameConfig): boolean {
    const ts = settledAtByKey.get(canonicalKey);
    if (ts == null) return false;
    if (cfg.settleIntervalMs <= 0) return false;
    return clock.now() - ts < cfg.settleIntervalMs;
  }

  function getTabIdOfPane(paneId: number): number | null {
    const info = workspace.getTabOfPane(paneId);
    return info ? info.tab.id : null;
  }

  function isTabLocked(tabId: number | null): boolean {
    if (tabId == null) return false;
    const manualTab = titleSlots.getTabManualTitle(tabId);
    if (typeof manualTab === "string" && manualTab.trim().length > 0) return true;
    if (titleSlots.isTabManualLocked?.(tabId) === true) return true;
    return false;
  }

  function isPaneLocked(paneId: number, tabId?: number | null): boolean {
    const resolvedTabId = tabId !== undefined ? tabId : getTabIdOfPane(paneId);
    if (isTabLocked(resolvedTabId)) return true;
    if (titleSlots.hasPaneManualTitle?.(paneId) === true) return true;
    const manualPane = titleSlots.getPaneManualTitle(paneId);
    if (typeof manualPane === "string" && manualPane.trim().length > 0) return true;
    return false;
  }

  function verifiedBindingKey(binding: PaneAgentBinding | null | undefined): AgentConversationKey | null {
    if (!binding) return null;
    return makeConversationKey(binding.scope, binding.agent, binding.conversationId);
  }

  function cancelPaneWaiters(flight: TitleFlight, paneId: number, reason: string) {
    for (let i = flight.forcedWaiters.length - 1; i >= 0; i -= 1) {
      if (flight.forcedWaiters[i]!.paneId === paneId) {
        const [removed] = flight.forcedWaiters.splice(i, 1);
        removed?.resolve({
          ok: false,
          paneId,
          title: null,
          source: null,
          outcome: "rejected_or_cancelled",
          error: reason,
        });
      }
    }
  }

  function detachOwnerFromFlight(flight: TitleFlight, paneId: number, reason: string) {
    flight.owners.delete(paneId);
    flight.generatingOwners.delete(paneId);
    flight.manualTabsByOwner.delete(paneId);
    cancelPaneWaiters(flight, paneId, reason);
    if (flight.owners.size === 0) {
      cancelFlight(flight, reason, true);
    }
  }

  /** Re-validates live owners of a flight against workspace & bindings; returns
   * whether at least one remaining owner allows background generation. */
  function refreshLiveOwners(flight: TitleFlight): { aliveCount: number; generatingCount: number } {
    for (const ownerPaneId of [...flight.owners]) {
      const pane = workspace.getPane(ownerPaneId);
      const binding = pane ? agentSessions.resolvePaneBinding(ownerPaneId) : null;
      const liveKey = verifiedBindingKey(binding);
      const liveCanonical = liveKey ? serializeConversationKey(liveKey) : null;

      if (!pane || liveCanonical !== flight.canonicalKey) {
        flight.owners.delete(ownerPaneId);
        flight.generatingOwners.delete(ownerPaneId);
        flight.manualTabsByOwner.delete(ownerPaneId);
        cancelPaneWaiters(flight, ownerPaneId, !pane ? "Pane closed." : "binding_changed");
        continue;
      }

      const tabId = binding?.tabId ?? getTabIdOfPane(ownerPaneId);
      if (isPaneLocked(ownerPaneId, tabId)) {
        flight.generatingOwners.delete(ownerPaneId);
      } else {
        flight.generatingOwners.add(ownerPaneId);
      }
    }

    return {
      aliveCount: flight.owners.size,
      generatingCount: flight.generatingOwners.size,
    };
  }

  function notifyDisplayChangeForOwners(
    ownerPaneIds: Iterable<number>,
    canonicalKey: string,
    title: string | null,
    source: StoredTitleSource | null,
    reason: TitleChangeReason,
    optionsNotify?: { includeLocked?: boolean },
  ) {
    bumpTitleRevision();
    if (!titleSlots.onDisplayTitleChanged) return;
    const notifiedTabs = new Set<number>();
    for (const paneId of ownerPaneIds) {
      const tabId = getTabIdOfPane(paneId);
      if (!optionsNotify?.includeLocked && isPaneLocked(paneId, tabId)) {
        continue;
      }
      if (tabId != null && notifiedTabs.has(tabId)) continue;
      if (tabId != null) notifiedTabs.add(tabId);
      try {
        titleSlots.onDisplayTitleChanged({
          tabId,
          paneId,
          conversationKey: canonicalKey,
          nextTitle: title,
          source,
          reason,
        });
      } catch {
        // Isolate host listener exceptions.
      }
    }
  }

  function resolveForcedWaitersWithFailure(
    waiters: ForcedWaiter[],
    outcome: TitleGenerationOutcome["status"],
    error: string,
  ) {
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter.resolve({
        ok: false,
        paneId: waiter.paneId,
        title: null,
        source: null,
        outcome,
        error,
      });
    }
  }

  async function resolveForcedWaitersWithSuccess(
    waiters: ForcedWaiter[],
    title: string,
    source: StoredTitleSource,
  ) {
    const clearedTabs = new Set<number>();
    const clearedPanes = new Set<number>();
    const snapshot = waiters.splice(0, waiters.length);
    for (const waiter of snapshot) {
      // ONLY clear Slot 1 manual overrides AFTER forced generation has succeeded!
      if (waiter.clearTabManual && waiter.tabId != null && !clearedTabs.has(waiter.tabId)) {
        clearedTabs.add(waiter.tabId);
        try {
          await titleSlots.setTabManualTitle(waiter.tabId, null);
          await titleSlots.setTabManualLocked?.(waiter.tabId, false);
        } catch {
          // Ignore host clear errors.
        }
      }
      if (waiter.clearPaneManual && !clearedPanes.has(waiter.paneId)) {
        clearedPanes.add(waiter.paneId);
        try {
          await titleSlots.setPaneManualTitle(waiter.paneId, null);
        } catch {
          // Ignore host clear errors.
        }
      }
      waiter.resolve({
        ok: true,
        paneId: waiter.paneId,
        title,
        source,
        outcome: "ok",
      });
    }
    if (clearedTabs.size > 0 || clearedPanes.size > 0) {
      bumpTitleRevision();
    }
  }

  function cancelFlight(flight: TitleFlight, reason: string, resolveWaiters = true) {
    if (flight.retryTimer !== null) {
      clearTrackedTimeout(flight.retryTimer);
      flight.retryTimer = null;
    }
    if (flight.cancelSleep) {
      const cancel = flight.cancelSleep;
      flight.cancelSleep = null;
      cancel();
    }
    if (!flight.abortController.signal.aborted) {
      flight.abortController.abort(reason);
    }
    if (flights.get(flight.canonicalKey)?.token === flight.token) {
      flights.delete(flight.canonicalKey);
    }
    flight.isGenerating = false;
    if (resolveWaiters) {
      resolveForcedWaitersWithFailure(flight.forcedWaiters, "rejected_or_cancelled", reason);
    }
  }

  function abortAllFlights(reason: string) {
    for (const flight of [...flights.values()]) {
      cancelFlight(flight, reason, true);
    }
    flights.clear();
    seedLanes.clear();
    refreshStatus();
  }

  async function runInSeedLane<T>(
    scopeKey: string,
    abortSignal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T | null> {
    if (abortSignal.aborted) return null;
    const previous = seedLanes.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.catch(() => {}).then(() => gate);
    seedLanes.set(scopeKey, chained);

    try {
      await raceWithAbort(previous.catch(() => {}), abortSignal);
      if (abortSignal.aborted) return null;
      return await work();
    } finally {
      release();
      if (seedLanes.get(scopeKey) === chained) {
        seedLanes.delete(scopeKey);
      }
    }
  }

  function sleepForRetry(flight: TitleFlight, delayMs: number): Promise<boolean> {
    if (delayMs <= 0) return Promise.resolve(!isFlightCancelled(flight));
    if (isFlightCancelled(flight)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        if (flight.retryTimer !== null) {
          clearTrackedTimeout(flight.retryTimer);
          flight.retryTimer = null;
        }
        flight.cancelSleep = null;
        resolve(ok);
      };
      flight.cancelSleep = () => finish(false);
      flight.retryTimer = scheduleTrackedTimeout(() => {
        flight.retryTimer = null;
        finish(!isFlightCancelled(flight));
      }, delayMs);
    });
  }

  function isFlightCancelled(flight: TitleFlight): boolean {
    if (disposed || !active) return true;
    if (flight.abortController.signal.aborted) return true;
    const current = flights.get(flight.canonicalKey);
    return !current || current.token !== flight.token;
  }

  function computeUpgradeFlags(
    canonicalKey: string,
    existing: StoredTitleRecord | null,
    cfg: AiRenameConfig,
    allowsGeneration: boolean,
  ) {
    const effectiveLang = resolveEffectiveLanguage(cfg.language, getLocale());
    const isKnownUserRenamed =
      existing?.source === "native" && userRenamedNativeByKey.get(canonicalKey) === existing.title;

    const canUpgradePrompt =
      cfg.mode === "generate" && existing?.source === "prompt" && allowsGeneration;
    const canUpgradeNative =
      cfg.mode === "generate" &&
      cfg.alwaysUseAI &&
      existing?.source === "native" &&
      !isKnownUserRenamed &&
      allowsGeneration;
    const canRestoreNativeMode =
      cfg.mode === "native" &&
      existing?.source === "generated" &&
      existing.isUserRequested !== true;
    const canLocalizeGenerated =
      cfg.mode === "generate" &&
      effectiveLang === "zh-CN" &&
      existing?.source === "generated" &&
      !containsCJK(existing.title) &&
      allowsGeneration &&
      !isSettled(canonicalKey, cfg);

    return {
      effectiveLang,
      canUpgradePrompt,
      canUpgradeNative,
      canRestoreNativeMode,
      canLocalizeGenerated,
    };
  }

  function launchFlight(params: {
    canonicalKey: string;
    key: AgentConversationKey;
    owners: Set<number>;
    generatingOwners: Set<number>;
    manualTabsByOwner?: Map<number, number>;
    forcedWaiters?: ForcedWaiter[];
    forced: boolean;
    trigger: AiRenameTrigger;
    retryDelays: readonly number[];
    sawCompletedTurn?: boolean;
  }) {
    const flight: TitleFlight = {
      token: nextFlightToken++,
      canonicalKey: params.canonicalKey,
      key: params.key,
      abortController: new AbortController(),
      epoch: configurationEpoch,
      owners: new Set(params.owners),
      generatingOwners: new Set(params.generatingOwners),
      manualTabsByOwner: new Map(params.manualTabsByOwner ?? []),
      forcedWaiters: [...(params.forcedWaiters ?? [])],
      forced: params.forced,
      isGenerating: false,
      pendingForcedRetry: false,
      sawCompletedTurn: params.sawCompletedTurn ?? false,
      needsReevaluation: false,
      trigger: params.trigger,
      retryTimer: null,
      cancelSleep: null,
    };

    flights.set(flight.canonicalKey, flight);
    refreshStatus();
    void runFlight(flight, params.retryDelays);
  }

  function requestForKey(params: {
    paneId: number;
    tabId: number | null;
    key: AgentConversationKey;
    trigger: AiRenameTrigger;
    allowsGeneration: boolean;
    force?: boolean;
    forcedWaiter?: ForcedWaiter;
  }) {
    const force = params.force === true;
    if (!isActiveAndEnabled()) {
      if (params.forcedWaiter) {
        params.forcedWaiter.resolve({
          ok: false,
          paneId: params.paneId,
          title: null,
          source: null,
          outcome: "disabled",
          error: "AI Rename is disabled.",
        });
      }
      return;
    }

    const validated = makeConversationKey(params.key.scope, params.key.agent, params.key.conversationId);
    if (!validated) {
      if (params.forcedWaiter) {
        params.forcedWaiter.resolve({
          ok: false,
          paneId: params.paneId,
          title: null,
          source: null,
          outcome: "empty_output",
          error: "Unverified conversation scope or ID.",
        });
      }
      return;
    }

    const cfg = configStore.config();
    if (!force && cfg.mode === "off") return;

    const canonicalKey = serializeConversationKey(validated);
    const existingFlight = flights.get(canonicalKey);

    if (existingFlight) {
      existingFlight.owners.add(params.paneId);
      if (params.allowsGeneration) {
        existingFlight.generatingOwners.add(params.paneId);
      }

      if (force) {
        if (params.tabId != null) {
          existingFlight.manualTabsByOwner.set(params.paneId, params.tabId);
        }
        if (existingFlight.isGenerating) {
          // Coalesce onto in-flight LLM request (zero duplicate LLM calls!).
          existingFlight.forced = true;
          existingFlight.pendingForcedRetry = true;
          if (params.forcedWaiter) {
            existingFlight.forcedWaiters.push(params.forcedWaiter);
          }
          refreshStatus();
          return;
        }

        // Not yet calling LLM: supersede existing flight at [0] preserving all owners & waiters.
        const inheritedOwners = new Set(existingFlight.owners);
        const inheritedGenerating = new Set(existingFlight.generatingOwners);
        const inheritedManualTabs = new Map(existingFlight.manualTabsByOwner);
        const inheritedWaiters = [...existingFlight.forcedWaiters];
        if (params.forcedWaiter) inheritedWaiters.push(params.forcedWaiter);
        const inheritedDone = existingFlight.sawCompletedTurn;

        cancelFlight(existingFlight, "superseded_by_forced", false);
        launchFlight({
          canonicalKey,
          key: validated,
          owners: inheritedOwners,
          generatingOwners: inheritedGenerating,
          manualTabsByOwner: inheritedManualTabs,
          forcedWaiters: inheritedWaiters,
          forced: true,
          trigger: "manual",
          retryDelays: [0],
          sawCompletedTurn: inheritedDone,
        });
        return;
      }

      if (params.trigger === "done") {
        if (existingFlight.retryTimer !== null && !existingFlight.isGenerating) {
          // Currently sleeping on backoff before next read: jump immediately to [0] done pass.
          const inheritedOwners = new Set(existingFlight.owners);
          const inheritedGenerating = new Set(existingFlight.generatingOwners);
          const inheritedManualTabs = new Map(existingFlight.manualTabsByOwner);
          const inheritedWaiters = [...existingFlight.forcedWaiters];
          const wasForced = existingFlight.forced;

          cancelFlight(existingFlight, "superseded_by_done", false);
          launchFlight({
            canonicalKey,
            key: validated,
            owners: inheritedOwners,
            generatingOwners: inheritedGenerating,
            manualTabsByOwner: inheritedManualTabs,
            forcedWaiters: inheritedWaiters,
            forced: wasForced,
            trigger: "done",
            retryDelays: [0],
          });
          return;
        }
        existingFlight.sawCompletedTurn = true;
      }

      refreshStatus();
      return;
    }

    // No existing flight: check fast-path skip conditions for background triggers.
    const existingRecord = titleStore.get(validated);
    const flags = computeUpgradeFlags(canonicalKey, existingRecord, cfg, params.allowsGeneration);

    if (!force) {
      const settled = isSettled(canonicalKey, cfg);
      if (settled && params.trigger !== "done" && !flags.canRestoreNativeMode) {
        return;
      }

      if (existingRecord) {
        if (existingRecord.source === "native") {
          if (params.trigger !== "done" && !flags.canUpgradeNative) {
            return;
          }
        } else if (existingRecord.source === "generated") {
          if (
            params.trigger !== "done" &&
            !flags.canRestoreNativeMode &&
            !flags.canLocalizeGenerated
          ) {
            return;
          }
        } else if (existingRecord.source === "prompt") {
          if (cfg.mode === "generate" && !params.allowsGeneration && params.trigger !== "done") {
            return;
          }
        }
      }
    }

    // Select retry schedule matching OMG parity.
    let retryDelays: readonly number[];
    if (
      force ||
      params.trigger === "done" ||
      params.trigger === "restored" ||
      params.trigger === "config_changed" ||
      flags.canUpgradePrompt ||
      flags.canUpgradeNative ||
      flags.canRestoreNativeMode ||
      flags.canLocalizeGenerated
    ) {
      retryDelays = [0];
    } else if (params.trigger === "working") {
      retryDelays =
        existingRecord || seenKeys.has(canonicalKey)
          ? [1_000]
          : cfg.retryDelaysMs.length > 0
            ? [...cfg.retryDelaysMs]
            : [1_000, 2_000, 4_000, 8_000, 16_000];
    } else {
      // `bound`
      retryDelays = [1_000];
    }

    const owners = new Set<number>([params.paneId]);
    const generatingOwners = new Set<number>(params.allowsGeneration ? [params.paneId] : []);
    const manualTabsByOwner = new Map<number, number>();
    if (force && params.tabId != null) {
      manualTabsByOwner.set(params.paneId, params.tabId);
    }

    launchFlight({
      canonicalKey,
      key: validated,
      owners,
      generatingOwners,
      manualTabsByOwner,
      forcedWaiters: params.forcedWaiter ? [params.forcedWaiter] : [],
      forced: force,
      trigger: params.trigger,
      retryDelays,
    });
  }

  async function executeModelGeneration(
    flight: TitleFlight,
    genInput: GenerationInput,
  ): Promise<void> {
    if (isFlightCancelled(flight)) return;

    const cfgBefore = configStore.config();
    if (!cfgBefore.enabled) return;
    if (!flight.forced && flight.epoch !== configurationEpoch) {
      flight.needsReevaluation = true;
      return;
    }

    const liveBefore = refreshLiveOwners(flight);
    if (liveBefore.aliveCount === 0) return;

    // If background flight lost all unlocked owners while reading seed, skip LLM (store prompt fallback only).
    if (!flight.forced && liveBefore.generatingCount === 0) {
      if (cfgBefore.mode === "generate" && genInput.rawPromptForFallback) {
        const fallback = extractLocalFallbackTitle(genInput.rawPromptForFallback, cfgBefore.maxWidth);
        if (fallback) {
          titleStore.set(flight.key, fallback, "prompt", { maxWidth: cfgBefore.maxWidth });
        }
      }
      return;
    }

    if (!flight.forced && cfgBefore.mode !== "generate") return;

    const effectiveLang = resolveEffectiveLanguage(cfgBefore.language, getLocale());
    const ownerPaneId = flight.owners.values().next().value as number | undefined;
    const ownerPane = ownerPaneId != null ? workspace.getPane(ownerPaneId) : undefined;
    const effectiveCwd = genInput.cwd ?? ownerPane?.cwd ?? null;
    const projectName = extractProjectName(effectiveCwd, options.homeDir);

    const request: TitleGenerationRequest = {
      firstPrompt: genInput.firstPrompt,
      nativeTitle: genInput.nativeTitle,
      projectName,
      cwd: effectiveCwd,
      language: effectiveLang,
      maxWidth: cfgBefore.maxWidth,
      customPrompt: cfgBefore.customPrompt || undefined,
      force: flight.forced,
      targetKind: "tab",
      signal: flight.abortController.signal,
    };

    flight.isGenerating = true;
    refreshStatus();

    let outcome: TitleGenerationOutcome;
    try {
      outcome = await modelGenerator.generateTitle(request);
    } catch (err) {
      outcome = {
        status: "error",
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (flights.get(flight.canonicalKey)?.token === flight.token) {
        flight.isGenerating = false;
        refreshStatus();
      }
    }

    // ---- Late AI response race guards ----
    // (a) Coordinator still active, not disposed, and enabled.
    if (!isActiveAndEnabled()) return;
    // (b) Flight token still current & not aborted.
    if (isFlightCancelled(flight)) return;
    // (c) Configuration epoch guard.
    if (flight.epoch !== configurationEpoch) {
      if (flight.forced && flight.pendingForcedRetry) {
        // Stale background flight upgraded to forced mid-flight: let finishFlight run one fresh forced retry.
        return;
      }
      if (!flight.forced) {
        flight.needsReevaluation = true;
        return;
      }
    }
    // (d) Live owner & manual-lock re-verification.
    const liveAfter = refreshLiveOwners(flight);
    if (liveAfter.aliveCount === 0) return;

    const cfgAfter = configStore.config();
    if (!flight.forced) {
      if (cfgAfter.mode !== "generate") return;
      // All owners became manually renamed/locked mid-flight -> NEVER overwrite manual title!
      if (liveAfter.generatingCount === 0) return;
    }

    // ---- Handle model outcome ----
    if (outcome.status === "ok") {
      const sanitized = sanitizeTitle(outcome.title, { maxWidth: cfgAfter.maxWidth });
      if (!sanitized) {
        outcome = { status: "empty_output", reason: "Model output was empty after sanitization." };
      } else {
        const stored = titleStore.set(flight.key, sanitized, "generated", {
          force: flight.forced || genInput.forceStoreWrite,
          allowGeneratedOverNative: genInput.allowGeneratedOverNative,
          supersededNativeTitle: genInput.supersededNativeTitle,
          isUserRequested: flight.forced || genInput.preserveUserRequested ? true : undefined,
          maxWidth: cfgAfter.maxWidth,
        });

        lastError = null;
        lastRenamedAt = clock.now();

        // Prevent infinite re-localization loops when Chinese UI receives an ASCII-only
        // technical title such as "OAuth2 PKCE".
        const postLang = resolveEffectiveLanguage(cfgAfter.language, getLocale());
        if (postLang === "zh-CN" && !containsCJK(sanitized)) {
          settledAtByKey.set(flight.canonicalKey, clock.now());
        } else {
          settledAtByKey.delete(flight.canonicalKey);
        }

        flight.pendingForcedRetry = false;

        if (flight.forced) {
          await resolveForcedWaitersWithSuccess(
            flight.forcedWaiters,
            stored?.title ?? sanitized,
            "generated",
          );
          if (stored) {
            notifyDisplayChangeForOwners(
              flight.owners,
              flight.canonicalKey,
              stored.title,
              "generated",
              "manual_regenerate",
              { includeLocked: true },
            );
          }
        } else if (stored) {
          notifyDisplayChangeForOwners(
            flight.generatingOwners,
            flight.canonicalKey,
            stored.title,
            "generated",
            "auto_generated",
          );
        }

        refreshStatus();
        return;
      }
    }

    // ---- Failure / Unavailable / Cancelled handling ----
    const privacyRequired =
      cfgAfter.enabled && resolveActiveProvider(cfgAfter) !== null && !cfgAfter.allowExternalRequests;
    const errorCode = mapOutcomeToErrorCode(outcome, privacyRequired);
    const errorMessage = outcomeErrorMessage(outcome);

    lastError = {
      code: errorCode,
      message: errorMessage,
      httpStatus: "httpStatus" in outcome ? outcome.httpStatus : undefined,
      occurredAt: clock.now(),
    };

    // CRITICAL: `rejected_or_cancelled` MUST NEVER set `settledAt`!
    if (outcome.status !== "rejected_or_cancelled") {
      settledAtByKey.set(flight.canonicalKey, clock.now());
    }

    // Local fallback when model is unavailable/disabled/unconfigured/timeout/error:
    // Store secret-redacted local fallback as `source: "prompt"` (rank 0 never clobbers
    // existing `.generated` or `.native`!) or fallback `.native` when superseding failed.
    if (outcome.status !== "rejected_or_cancelled" && cfgAfter.mode === "generate") {
      let fallbackStored: StoredTitleRecord | null = null;
      let fallbackReason: TitleChangeReason = "prompt_fallback";

      if (genInput.nativeTitle) {
        fallbackStored = titleStore.set(flight.key, genInput.nativeTitle, "native", { force: false });
        fallbackReason = "native_updated";
      }
      if (!fallbackStored && genInput.rawPromptForFallback) {
        const localFallback = extractLocalFallbackTitle(
          genInput.rawPromptForFallback,
          cfgAfter.maxWidth,
        );
        if (localFallback) {
          fallbackStored = titleStore.set(flight.key, localFallback, "prompt", {
            maxWidth: cfgAfter.maxWidth,
          });
          fallbackReason = "prompt_fallback";
        }
      }
      if (fallbackStored) {
        notifyDisplayChangeForOwners(
          flight.generatingOwners,
          flight.canonicalKey,
          fallbackStored.title,
          fallbackStored.source,
          fallbackReason,
        );
      }
    }

    if (flight.forced) {
      if (flight.pendingForcedRetry) {
        // Coalesced background call failed; `finishFlight` will execute one clean forced retry.
        refreshStatus();
        return;
      }
      // Preserve manual override intact on failure!
      resolveForcedWaitersWithFailure(flight.forcedWaiters, outcome.status, errorMessage);
    }

    refreshStatus();
  }

  async function runFlight(flight: TitleFlight, retryDelays: readonly number[]): Promise<void> {
    let firstPromptSeenAttempt: number | null = null;

    try {
      for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
        const delay = retryDelays[attempt] ?? 0;
        if (delay > 0) {
          const ok = await sleepForRetry(flight, delay);
          if (!ok) return;
        }
        if (isFlightCancelled(flight)) return;

        const cfg = configStore.config();
        if (!cfg.enabled) return;
        if (!flight.forced && cfg.mode === "off") return;

        const live = refreshLiveOwners(flight);
        if (live.aliveCount === 0) return;

        const representativePaneId = flight.owners.values().next().value as number;
        const scopeKey = serializeScopeKey(flight.key.scope);

        const seed = await runInSeedLane(scopeKey, flight.abortController.signal, async () => {
          try {
            return await agentSessions.fetchTitleSeed(flight.key, {
              paneId: representativePaneId,
              signal: flight.abortController.signal,
            });
          } catch {
            return null;
          }
        });

        if (isFlightCancelled(flight)) return;

        const cfgPost = configStore.config();
        if (!cfgPost.enabled) return;
        if (!flight.forced && flight.epoch !== configurationEpoch) {
          flight.needsReevaluation = true;
          return;
        }

        const livePost = refreshLiveOwners(flight);
        if (livePost.aliveCount === 0) return;

        const allowsGen = flight.forced || livePost.generatingCount > 0;
        const existing = titleStore.get(flight.key);
        const flags = computeUpgradeFlags(flight.canonicalKey, existing, cfgPost, allowsGen);
        const isLastAttempt = attempt + 1 >= retryDelays.length;

        // ---- Case 0: Unreachable / missing seed ----
        if (!seed) {
          if (!isLastAttempt) continue;

          // `alwaysUseAI` upgrade of cached `.native` when transcript is unreachable.
          if (!flight.forced && flags.canUpgradeNative && existing?.source === "native") {
            await executeModelGeneration(flight, {
              firstPrompt: null,
              nativeTitle: existing.title,
              cwd: null,
              rawPromptForFallback: null,
              allowGeneratedOverNative: true,
              supersededNativeTitle: existing.title,
              forceStoreWrite: true,
              preserveUserRequested: false,
            });
            return;
          }

          // Offline forced rename: NEVER feed existing `.generated` title back to LLM and
          // NEVER clobber `.generated` on failure.
          if (flight.forced) {
            if (existing && existing.source !== "generated") {
              await executeModelGeneration(flight, {
                firstPrompt: existing.source === "prompt" ? existing.title : null,
                nativeTitle: existing.source === "native" ? existing.title : null,
                cwd: null,
                rawPromptForFallback: existing.source === "prompt" ? existing.title : null,
                allowGeneratedOverNative: existing.source === "native",
                supersededNativeTitle: existing.source === "native" ? existing.title : null,
                forceStoreWrite: true,
                preserveUserRequested: true,
              });
              return;
            }
            resolveForcedWaitersWithFailure(
              flight.forcedWaiters,
              "empty_output",
              "Session transcript is unavailable.",
            );
          }
          return;
        }

        seenKeys.add(flight.canonicalKey);

        // Clean and separate `firstPrompt` vs `nativeTitle`.
        const cleanedPrompt = seed.firstPrompt ? cleanPromptSeedText(seed.firstPrompt) : "";
        let normalizedNative = seed.nativeTitle
          ? normalizeDisplayTitle(seed.nativeTitle, NATIVE_TITLE_MAX_WIDTH)
          : null;
        const isUserRenamed = seed.isUserRenamed === true;

        if (normalizedNative && !isUserRenamed && cleanedPrompt) {
          const collapsedPrompt = normalizeDisplayTitle(cleanedPrompt, NATIVE_TITLE_MAX_WIDTH);
          if (collapsedPrompt && normalizedNative === collapsedPrompt) {
            normalizedNative = null;
          }
        }

        const hasPrompt = cleanedPrompt.length > 0;
        const hasNative = normalizedNative !== null;

        if (!hasPrompt && !hasNative) {
          if (!isLastAttempt) continue;
          if (flight.forced) {
            if (existing && existing.source !== "generated") {
              await executeModelGeneration(flight, {
                firstPrompt: existing.source === "prompt" ? existing.title : null,
                nativeTitle: existing.source === "native" ? existing.title : null,
                cwd: seed.cwd ?? null,
                rawPromptForFallback: existing.source === "prompt" ? existing.title : null,
                allowGeneratedOverNative: existing.source === "native",
                supersededNativeTitle: existing.source === "native" ? existing.title : null,
                forceStoreWrite: true,
                preserveUserRequested: true,
              });
              return;
            }
            resolveForcedWaitersWithFailure(
              flight.forcedWaiters,
              "empty_output",
              "Session has no prompt or title yet.",
            );
          }
          return;
        }

        // ---- Case A: Explicit CLI User Rename (`isUserRenamed === true`) ALWAYS wins ----
        if (hasNative && isUserRenamed) {
          userRenamedNativeByKey.set(flight.canonicalKey, normalizedNative!);
          const written = titleStore.set(flight.key, normalizedNative!, "native", {
            force: true,
            isUserRequested: flight.forced ? true : undefined,
          });
          settledAtByKey.delete(flight.canonicalKey);
          if (written) {
            lastRenamedAt = clock.now();
          }

          if (flight.forced) {
            flight.pendingForcedRetry = false;
            await resolveForcedWaitersWithSuccess(
              flight.forcedWaiters,
              written?.title ?? normalizedNative!,
              "native",
            );
            notifyDisplayChangeForOwners(
              flight.owners,
              flight.canonicalKey,
              written?.title ?? normalizedNative!,
              "native",
              "manual_regenerate",
              { includeLocked: true },
            );
          } else if (written) {
            notifyDisplayChangeForOwners(
              flight.generatingOwners,
              flight.canonicalKey,
              written.title,
              "native",
              "native_updated",
            );
          }
          refreshStatus();
          return;
        }

        // ---- Case B: `native` mode (non-forced) ----
        if (!flight.forced && cfgPost.mode === "native") {
          if (hasNative) {
            const restoreOverGenerated =
              existing?.source === "generated" && existing.isUserRequested !== true;
            const written = titleStore.set(flight.key, normalizedNative!, "native", {
              force: restoreOverGenerated,
            });
            settledAtByKey.delete(flight.canonicalKey);
            if (written) {
              notifyDisplayChangeForOwners(
                flight.generatingOwners,
                flight.canonicalKey,
                written.title,
                "native",
                "native_updated",
              );
            }
            return;
          }
          if (!isLastAttempt) continue;
          settledAtByKey.set(flight.canonicalKey, clock.now());
          return;
        }

        // ---- Case C: Auto-native title present (`hasNative && !isUserRenamed`) ----
        if (hasNative) {
          const matchesSuperseded =
            existing?.source === "generated" &&
            existing.supersededNativeTitle === normalizedNative;

          if (!flight.forced && !cfgPost.alwaysUseAI) {
            if (matchesSuperseded) {
              if (flags.canLocalizeGenerated) {
                await executeModelGeneration(flight, {
                  firstPrompt: hasPrompt ? cleanedPrompt : normalizedNative,
                  nativeTitle: normalizedNative,
                  cwd: seed.cwd ?? null,
                  rawPromptForFallback: hasPrompt ? cleanedPrompt : null,
                  allowGeneratedOverNative: true,
                  supersededNativeTitle: normalizedNative,
                  forceStoreWrite: true,
                  preserveUserRequested: existing?.isUserRequested === true,
                });
              }
              return;
            }

            // Native title wins without calling LLM.
            const written = titleStore.set(flight.key, normalizedNative!, "native");
            settledAtByKey.delete(flight.canonicalKey);
            if (written) {
              lastRenamedAt = clock.now();
              notifyDisplayChangeForOwners(
                flight.generatingOwners,
                flight.canonicalKey,
                written.title,
                "native",
                "native_updated",
              );
            }
            return;
          }

          // `flight.forced === true` OR (`mode === "generate" && alwaysUseAI === true`).
          if (!flight.forced) {
            if (matchesSuperseded && !flags.canLocalizeGenerated) {
              return;
            }
            if (!allowsGen) {
              // Manually locked: skip LLM, still store `.native` metadata without overwriting manual title.
              titleStore.set(flight.key, normalizedNative!, "native");
              return;
            }
          }

          await executeModelGeneration(flight, {
            firstPrompt: hasPrompt ? cleanedPrompt : normalizedNative,
            nativeTitle: normalizedNative,
            cwd: seed.cwd ?? null,
            rawPromptForFallback: hasPrompt ? cleanedPrompt : null,
            allowGeneratedOverNative: true,
            supersededNativeTitle: normalizedNative,
            forceStoreWrite: true,
            preserveUserRequested: flight.forced || existing?.isUserRequested === true,
          });
          return;
        }

        // ---- Case D: Prompt only (`!hasNative && hasPrompt`) ----
        if (!flight.forced) {
          if (firstPromptSeenAttempt === null) {
            firstPromptSeenAttempt = attempt;
          }
          // Grace window: wait `nativeGraceAttempts` more retries so native title can arrive
          // without flashing raw `.prompt` or burning an LLM call prematurely.
          if (attempt - firstPromptSeenAttempt < cfgPost.nativeGraceAttempts && !isLastAttempt) {
            continue;
          }

          if (existing?.source === "native") {
            return;
          }
          if (existing?.source === "generated" && !flags.canLocalizeGenerated) {
            return;
          }
          if (!allowsGen) {
            // Manually locked: skip LLM, store sanitized `.prompt` fallback only.
            const fallback = extractLocalFallbackTitle(cleanedPrompt, cfgPost.maxWidth);
            if (fallback) {
              titleStore.set(flight.key, fallback, "prompt", { maxWidth: cfgPost.maxWidth });
            }
            return;
          }
        }

        await executeModelGeneration(flight, {
          firstPrompt: cleanedPrompt,
          nativeTitle: null,
          cwd: seed.cwd ?? null,
          rawPromptForFallback: cleanedPrompt,
          allowGeneratedOverNative: false,
          supersededNativeTitle: null,
          forceStoreWrite: flight.forced || flags.canLocalizeGenerated,
          preserveUserRequested: flight.forced || existing?.isUserRequested === true,
        });
        return;
      }
    } finally {
      finishFlight(flight);
    }
  }

  function finishFlight(flight: TitleFlight) {
    if (flight.retryTimer !== null) {
      clearTrackedTimeout(flight.retryTimer);
      flight.retryTimer = null;
    }
    flight.cancelSleep = null;

    // Token fence: ignore stale completions whose flight was already replaced or cancelled.
    const current = flights.get(flight.canonicalKey);
    if (!current || current.token !== flight.token) {
      return;
    }

    flights.delete(flight.canonicalKey);
    flight.isGenerating = false;

    if (!isActiveAndEnabled()) {
      resolveForcedWaitersWithFailure(
        flight.forcedWaiters,
        "rejected_or_cancelled",
        "AI Rename is disabled.",
      );
      refreshStatus();
      return;
    }

    const live = refreshLiveOwners(flight);

    // 1. Coalesced forced retry takes top priority when an in-flight background LLM failed/shed.
    if (flight.pendingForcedRetry && flight.forcedWaiters.length > 0 && live.aliveCount > 0) {
      launchFlight({
        canonicalKey: flight.canonicalKey,
        key: flight.key,
        owners: flight.owners,
        generatingOwners: flight.generatingOwners,
        manualTabsByOwner: flight.manualTabsByOwner,
        forcedWaiters: flight.forcedWaiters,
        forced: true,
        trigger: "manual",
        retryDelays: [0],
      });
      return;
    }

    // Resolve any remaining forced waiters defensively.
    if (flight.forcedWaiters.length > 0) {
      resolveForcedWaitersWithFailure(
        flight.forcedWaiters,
        "rejected_or_cancelled",
        "Flight completed without generating a title.",
      );
    }

    // 2. Stale configuration epoch follow-up.
    if (flight.needsReevaluation && live.aliveCount > 0) {
      launchFlight({
        canonicalKey: flight.canonicalKey,
        key: flight.key,
        owners: flight.owners,
        generatingOwners: flight.generatingOwners,
        forced: false,
        trigger: "config_changed",
        retryDelays: [0],
      });
      return;
    }

    // 3. `.done` arrived mid-flight -> schedule one immediate [0] follow-up re-read.
    if (flight.sawCompletedTurn && live.aliveCount > 0) {
      launchFlight({
        canonicalKey: flight.canonicalKey,
        key: flight.key,
        owners: flight.owners,
        generatingOwners: flight.generatingOwners,
        forced: false,
        trigger: "done",
        retryDelays: [0],
      });
      return;
    }

    refreshStatus();
  }

  // -------------------------------------------------------------------------
  // Pane / Workspace Evaluation & Owner Release
  // -------------------------------------------------------------------------

  function releaseOwner(paneId: number): void {
    const prev = paneStates.get(paneId);
    paneStates.delete(paneId);

    const keysToCheck = new Set<string>();
    if (prev?.conversationKey) keysToCheck.add(prev.conversationKey);
    for (const [k, f] of flights.entries()) {
      if (f.owners.has(paneId)) keysToCheck.add(k);
    }

    for (const canonicalKey of keysToCheck) {
      const flight = flights.get(canonicalKey);
      if (!flight) continue;
      // Cancel the flight immediately ONLY when the LAST owner leaves!
      detachOwnerFromFlight(flight, paneId, "Pane closed.");
    }

    refreshStatus();
  }

  function evaluatePane(pane: PaneInfo, activityOverride?: Activity, forceTrigger?: AiRenameTrigger) {
    const binding = agentSessions.resolvePaneBinding(pane.id);
    const nextKey = verifiedBindingKey(binding);
    const nextCanonical = nextKey ? serializeConversationKey(nextKey) : null;
    const prev = paneStates.get(pane.id);

    // Binding changed, restarted, switched agent, or became unverified (`unknown`):
    // release old conversation owner & any waiters for this pane cleanly before proceeding.
    if (prev?.conversationKey && prev.conversationKey !== nextCanonical) {
      const oldFlight = flights.get(prev.conversationKey);
      if (oldFlight) {
        detachOwnerFromFlight(oldFlight, pane.id, "binding_changed");
      }
    }

    const tabId = binding?.tabId ?? getTabIdOfPane(pane.id);
    const activity = activityOverride ?? binding?.activity ?? pane.activity;
    const allowsGeneration = !isPaneLocked(pane.id, tabId);
    const programStatusTitle = binding?.programStatusTitle?.trim() || null;

    if (!nextKey || !nextCanonical) {
      // Conservative missing/unreliable identity: never bind, never cross-read.
      paneStates.set(pane.id, {
        paneId: pane.id,
        tabId,
        conversationKey: null,
        key: null,
        activity,
        allowsGeneration,
        programStatusTitle,
      });
      return;
    }

    const newlyBound =
      prev?.conversationKey !== nextCanonical ||
      (prev !== undefined && !prev.allowsGeneration && allowsGeneration);

    let trigger: AiRenameTrigger | null = forceTrigger ?? null;
    if (!trigger) {
      if (newlyBound && binding?.restored) {
        trigger = "restored";
      } else if (activity === "Working" && (newlyBound || prev?.activity !== "Working")) {
        trigger = "working";
      } else if (activity === "Done" && (newlyBound || prev?.activity !== "Done")) {
        trigger = "done";
      } else if (
        programStatusTitle &&
        programStatusTitle !== prev?.programStatusTitle
      ) {
        trigger = "done";
      } else if (newlyBound) {
        trigger = "bound";
      }
    }

    paneStates.set(pane.id, {
      paneId: pane.id,
      tabId,
      conversationKey: nextCanonical,
      key: nextKey,
      activity,
      allowsGeneration,
      programStatusTitle,
    });

    // If manual lock was just enabled on this pane while a flight is active, drop it from generatingOwners.
    const activeFlight = flights.get(nextCanonical);
    if (activeFlight && !allowsGeneration) {
      activeFlight.generatingOwners.delete(pane.id);
    }

    if (trigger) {
      requestForKey({
        paneId: pane.id,
        tabId,
        key: nextKey,
        trigger,
        allowsGeneration,
      });
    }
  }

  function evaluateNow(forceTrigger?: AiRenameTrigger): void {
    if (evalTimer !== null) {
      clearTrackedTimeout(evalTimer);
      evalTimer = null;
    }
    if (!isActiveAndEnabled()) return;

    const model = workspace.getModel();
    const livePaneIds = new Set<number>();
    for (const pane of model.panes) {
      if (pane.exited !== null) continue;
      livePaneIds.add(pane.id);
    }

    // Release any panes that disappeared or exited.
    for (const trackedId of [...paneStates.keys()]) {
      if (!livePaneIds.has(trackedId)) {
        releaseOwner(trackedId);
      }
    }
    // Also prune flights whose owners disappeared even if never in paneStates.
    for (const flight of [...flights.values()]) {
      for (const ownerId of [...flight.owners]) {
        if (!livePaneIds.has(ownerId)) {
          releaseOwner(ownerId);
        }
      }
    }

    for (const pane of model.panes) {
      if (!livePaneIds.has(pane.id)) continue;
      evaluatePane(pane, undefined, forceTrigger);
    }
    refreshStatus();
  }

  function scheduleEvaluation(forceTrigger?: AiRenameTrigger) {
    if (!isActiveAndEnabled()) return;
    if (evalTimer !== null) return;
    evalTimer = scheduleTrackedTimeout(() => {
      evalTimer = null;
      evaluateNow(forceTrigger);
    }, 0);
  }

  function handlePaneEvent(event: PaneEvent) {
    if (!isActiveAndEnabled()) return;
    if (event.type === "exited") {
      releaseOwner(event.pane);
      return;
    }
    if (event.type === "activity") {
      const pane = workspace.getPane(event.pane);
      if (!pane || pane.exited !== null) {
        releaseOwner(event.pane);
        return;
      }
      const nextActivity = normalizeActivity(event.activity);
      evaluatePane(pane, nextActivity, nextActivity === "Done" ? "done" : undefined);
      refreshStatus();
    }
  }

  function invalidateSettledState(): void {
    configurationEpoch += 1;
    settledAtByKey.clear();
    for (const flight of flights.values()) {
      if (!flight.forced) {
        flight.needsReevaluation = true;
      }
    }
  }

  function handleConfigChange(nextConfig: AiRenameConfig, meta: ConfigChangeMeta) {
    if (!active || disposed) return;
    const nextFp = configFingerprint(nextConfig);
    const changed = meta.secretChanged === true || nextFp !== lastConfigFp;
    const modeChanged = nextConfig.mode !== lastMode;
    lastConfigFp = nextFp;
    lastMode = nextConfig.mode;

    if (!changed) {
      refreshStatus();
      return;
    }

    invalidateSettledState();
    modelGenerator.onConfigChanged?.();

    if (!nextConfig.enabled) {
      detachRuntimeListeners();
      clearAllTimers();
      abortAllFlights("config_disabled");
      paneStates.clear();
      bumpTitleRevision();
      refreshStatus();
      return;
    }

    attachRuntimeListeners();

    if (modeChanged) {
      bumpTitleRevision();
      if (titleSlots.onDisplayTitleChanged) {
        for (const state of paneStates.values()) {
          if (!state.conversationKey || !state.key) continue;
          if (isPaneLocked(state.paneId, state.tabId)) continue;
          const visible = titleStore.getVisibleRecord(state.key, nextConfig.mode);
          try {
            titleSlots.onDisplayTitleChanged({
              tabId: state.tabId,
              paneId: state.paneId,
              conversationKey: state.conversationKey,
              nextTitle: visible?.title ?? null,
              source: visible?.source ?? null,
              reason: "mode_changed",
            });
          } catch {
            // Isolate host errors.
          }
        }
      }
    }

    // Re-evaluate all bound panes under the updated configuration without losing active flights.
    evaluateNow("config_changed");
  }

  // -------------------------------------------------------------------------
  // Enable / Disable / Dispose
  // -------------------------------------------------------------------------

  function detachRuntimeListeners() {
    while (runtimeUnsubscribes.length > 0) {
      const unsub = runtimeUnsubscribes.pop();
      try {
        unsub?.();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  function attachRuntimeListeners() {
    if (!active || disposed || !configStore.config().enabled) return;
    if (runtimeUnsubscribes.length > 0) return;

    runtimeUnsubscribes.push(workspace.subscribeModel(() => scheduleEvaluation()));
    runtimeUnsubscribes.push(workspace.subscribePaneEvents((event) => handlePaneEvent(event)));
    if (agentSessions.subscribeBindings) {
      runtimeUnsubscribes.push(
        agentSessions.subscribeBindings((paneId) => {
          if (!isActiveAndEnabled()) return;
          const pane = workspace.getPane(paneId);
          if (!pane || pane.exited !== null) {
            releaseOwner(paneId);
            return;
          }
          evaluatePane(pane);
          refreshStatus();
        }),
      );
    }
  }

  function unsubscribeAll() {
    detachRuntimeListeners();
    if (configUnsubscribe !== null) {
      const unsub = configUnsubscribe;
      configUnsubscribe = null;
      try {
        unsub();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  function enable(): void {
    if (disposed || active) return;
    active = true;
    lastConfigFp = configFingerprint(configStore.config());
    lastMode = configStore.config().mode;

    configUnsubscribe = configStore.subscribe((cfg, meta) => handleConfigChange(cfg, meta));
    if (configStore.config().enabled) {
      attachRuntimeListeners();
    }

    refreshStatus();
    if (configStore.config().enabled) {
      evaluateNow();
    }
  }

  function disable(): void {
    if (
      !active &&
      runtimeUnsubscribes.length === 0 &&
      configUnsubscribe === null &&
      trackedTimers.size === 0 &&
      flights.size === 0
    ) {
      refreshStatus();
      return;
    }
    active = false;
    unsubscribeAll();
    clearAllTimers();
    abortAllFlights("disabled");
    paneStates.clear();
    refreshStatus();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    active = false;
    unsubscribeAll();
    clearAllTimers();
    abortAllFlights("disposed");
    paneStates.clear();
    settledAtByKey.clear();
    seenKeys.clear();
    userRenamedNativeByKey.clear();
    refreshStatus();
  }

  // -------------------------------------------------------------------------
  // User Actions: Manual Lock, Regenerate, Batch Rename, Restore Auto-Naming
  // -------------------------------------------------------------------------

  async function lockManualTitle(tabId: number, title: string): Promise<void> {
    const trimmed = title.trim();
    await titleSlots.setTabManualTitle(tabId, trimmed || null);
    await titleSlots.setTabManualLocked?.(tabId, trimmed.length > 0);
    bumpTitleRevision();

    const tabEntry = workspace.getTab(tabId);
    if (tabEntry) {
      const paneIds = tabPanes(tabEntry.tab);
      for (const paneId of paneIds) {
        const state = paneStates.get(paneId);
        if (state) {
          state.allowsGeneration = trimmed.length === 0 && !isPaneLocked(paneId, tabId);
          if (state.conversationKey && !state.allowsGeneration) {
            flights.get(state.conversationKey)?.generatingOwners.delete(paneId);
          }
        }
      }
      try {
        titleSlots.onDisplayTitleChanged?.({
          tabId,
          paneId: tabEntry.tab.focused,
          conversationKey: null,
          nextTitle: trimmed || null,
          source: trimmed ? "manual" : null,
          reason: "manual_locked",
        });
      } catch {
        // Isolate host errors.
      }
    }
  }

  async function lockPaneManualTitle(paneId: number, title: string): Promise<void> {
    const trimmed = title.trim();
    await titleSlots.setPaneManualTitle(paneId, trimmed || null);
    bumpTitleRevision();
    const tabId = getTabIdOfPane(paneId);
    const state = paneStates.get(paneId);
    if (state) {
      state.allowsGeneration = trimmed.length === 0 && !isPaneLocked(paneId, tabId);
      if (state.conversationKey && !state.allowsGeneration) {
        flights.get(state.conversationKey)?.generatingOwners.delete(paneId);
      }
    }
    try {
      titleSlots.onDisplayTitleChanged?.({
        tabId,
        paneId,
        conversationKey: state?.conversationKey ?? null,
        nextTitle: trimmed || null,
        source: trimmed ? "manual" : null,
        reason: "manual_locked",
      });
    } catch {
      // Isolate host errors.
    }
  }

  function getOrderedPaneIdsForTab(tab: TabInfo): number[] {
    const provided = titleSlots.getFocusOrderedPaneIds?.(tab.id);
    if (provided && provided.length > 0) {
      const seen = new Set<number>();
      const out: number[] = [];
      for (const id of provided) {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      for (const id of tabPanes(tab)) {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      return out;
    }
    return defaultFocusOrderedPanes(tab);
  }

  function canAutoRenameTab(tabId: number): boolean {
    const tabEntry = workspace.getTab(tabId);
    if (!tabEntry) return false;
    for (const paneId of getOrderedPaneIdsForTab(tabEntry.tab)) {
      const pane = workspace.getPane(paneId);
      if (!pane || pane.exited !== null) continue;
      const binding = agentSessions.resolvePaneBinding(paneId);
      if (verifiedBindingKey(binding) !== null) return true;
    }
    return false;
  }

  async function regenerateTab(
    tabId: number,
    regenOptions?: RegenerateTabOptions,
  ): Promise<ManualRenameResult> {
    if (!isActiveAndEnabled()) {
      return {
        ok: false,
        tabId,
        title: null,
        source: null,
        outcome: "disabled",
        error: "AI Rename is disabled.",
        processedPaneIds: [],
      };
    }

    const tabEntry = workspace.getTab(tabId);
    if (!tabEntry) {
      return {
        ok: false,
        tabId,
        title: null,
        source: null,
        error: "Tab not found.",
        processedPaneIds: [],
      };
    }

    const clearTabManual = regenOptions?.clearTabManual ?? true;
    const clearPaneManual = regenOptions?.clearPaneManual ?? true;
    const orderedPaneIds = getOrderedPaneIdsForTab(tabEntry.tab);

    const boundTargets: Array<{ paneId: number; key: AgentConversationKey }> = [];
    for (const paneId of orderedPaneIds) {
      const pane = workspace.getPane(paneId);
      if (!pane || pane.exited !== null) continue;
      const binding = agentSessions.resolvePaneBinding(paneId);
      const key = verifiedBindingKey(binding);
      if (!key) continue;
      // Preserve pinned split-pane manual title when caller sets `clearPaneManual: false`.
      if (!clearPaneManual) {
        const hasPaneManual =
          titleSlots.hasPaneManualTitle?.(paneId) === true ||
          Boolean(titleSlots.getPaneManualTitle(paneId)?.trim());
        if (hasPaneManual) continue;
      }
      boundTargets.push({ paneId, key });
    }

    if (boundTargets.length === 0) {
      return {
        ok: false,
        tabId,
        title: null,
        source: null,
        outcome: "empty_output",
        error: "No verified agent conversation in this tab.",
        processedPaneIds: [],
      };
    }

    const promises = boundTargets.map(
      ({ paneId, key }) =>
        new Promise<ForcedPaneOutcome>((resolve) => {
          requestForKey({
            paneId,
            tabId,
            key,
            trigger: "manual",
            allowsGeneration: true,
            force: true,
            forcedWaiter: {
              paneId,
              tabId,
              clearTabManual,
              clearPaneManual,
              resolve,
            },
          });
        }),
    );

    const results = await Promise.all(promises);
    const processedPaneIds = boundTargets.map((t) => t.paneId);
    const firstSuccess = results.find((r) => r.ok);

    if (firstSuccess) {
      return {
        ok: true,
        tabId,
        title: firstSuccess.title,
        source: firstSuccess.source,
        outcome: "ok",
        processedPaneIds,
      };
    }

    const firstFailure = results[0];
    return {
      ok: false,
      tabId,
      title: null,
      source: null,
      outcome: firstFailure?.outcome,
      error: firstFailure?.error ?? "Failed to regenerate title.",
      processedPaneIds,
    };
  }

  async function regenerateFocusedTab(
    regenOptions?: RegenerateTabOptions,
  ): Promise<ManualRenameResult> {
    const focusedPaneId = workspace.getFocusedPaneId();
    const tabEntry = focusedPaneId != null ? workspace.getTabOfPane(focusedPaneId) : undefined;
    if (!tabEntry) {
      return {
        ok: false,
        tabId: -1,
        title: null,
        source: null,
        error: "No focused tab.",
        processedPaneIds: [],
      };
    }
    return regenerateTab(tabEntry.tab.id, regenOptions);
  }

  async function regenerateAllTabs(): Promise<ManualRenameResult[]> {
    if (!isActiveAndEnabled()) return [];
    const model = workspace.getModel();
    const tasks: Promise<ManualRenameResult>[] = [];

    for (const session of model.sessions) {
      for (const tab of session.tabs) {
        // Batch workspace rename skips tabs with an explicit manual title override or lock.
        if (isTabLocked(tab.id)) continue;
        if (!canAutoRenameTab(tab.id)) continue;
        tasks.push(
          regenerateTab(tab.id, {
            clearTabManual: false,
            clearPaneManual: false,
          }),
        );
      }
    }
    return Promise.all(tasks);
  }

  async function restoreAutoNaming(tabId: number): Promise<RestoreAutoResult> {
    const tabEntry = workspace.getTab(tabId);
    if (!tabEntry) {
      return {
        ok: false,
        tabId,
        clearedManualTitle: false,
        unlocked: false,
        triggeredRegenerate: false,
      };
    }

    const hadTabManual = Boolean(titleSlots.getTabManualTitle(tabId)?.trim());
    const hadTabLock = titleSlots.isTabManualLocked?.(tabId) === true;
    const focusedPaneId = tabEntry.tab.focused;
    const hadPaneManual = Boolean(titleSlots.getPaneManualTitle(focusedPaneId)?.trim());

    await titleSlots.setTabManualTitle(tabId, null);
    await titleSlots.setTabManualLocked?.(tabId, false);
    if (hadPaneManual) {
      await titleSlots.setPaneManualTitle(focusedPaneId, null);
    }
    bumpTitleRevision();

    const orderedPaneIds = getOrderedPaneIdsForTab(tabEntry.tab);
    let triggeredRegenerate = false;

    for (const paneId of orderedPaneIds) {
      const pane = workspace.getPane(paneId);
      if (!pane || pane.exited !== null) continue;
      const binding = agentSessions.resolvePaneBinding(paneId);
      const key = verifiedBindingKey(binding);
      if (key) {
        const canonical = serializeConversationKey(key);
        settledAtByKey.delete(canonical);
      }
      const prevState = paneStates.get(paneId);
      if (prevState) {
        // Mark previously locked so `evaluatePane` recognizes `generationJustAllowed`!
        prevState.allowsGeneration = false;
      }
    }

    const resolvedAfter = resolveTabTitle(tabId);
    try {
      titleSlots.onDisplayTitleChanged?.({
        tabId,
        paneId: focusedPaneId,
        conversationKey: resolvedAfter.conversationKey ?? null,
        nextTitle: resolvedAfter.title,
        source: resolvedAfter.source,
        reason: "restored_auto",
      });
    } catch {
      // Isolate host errors.
    }

    if (isActiveAndEnabled()) {
      for (const paneId of orderedPaneIds) {
        const pane = workspace.getPane(paneId);
        if (!pane || pane.exited !== null) continue;
        const binding = agentSessions.resolvePaneBinding(paneId);
        const key = verifiedBindingKey(binding);
        if (!key) continue;
        triggeredRegenerate = true;
        evaluatePane(pane, undefined, "bound");
      }
      refreshStatus();
    }

    return {
      ok: true,
      tabId,
      clearedManualTitle: hadTabManual || hadPaneManual,
      unlocked: hadTabLock || hadTabManual || hadPaneManual,
      triggeredRegenerate,
    };
  }

  async function restoreAutoNamingFocusedTab(): Promise<RestoreAutoResult> {
    const focusedPaneId = workspace.getFocusedPaneId();
    const tabEntry = focusedPaneId != null ? workspace.getTabOfPane(focusedPaneId) : undefined;
    if (!tabEntry) {
      return {
        ok: false,
        tabId: -1,
        clearedManualTitle: false,
        unlocked: false,
        triggeredRegenerate: false,
      };
    }
    return restoreAutoNaming(tabEntry.tab.id);
  }

  // -------------------------------------------------------------------------
  // Title Resolution Delegates
  // -------------------------------------------------------------------------

  function buildPaneTitleInput(paneId: number): PaneTitleInput | null {
    const pane = workspace.getPane(paneId);
    if (!pane) return null;
    const binding = agentSessions.resolvePaneBinding(paneId);
    return {
      pane,
      manualTitle: titleSlots.getPaneManualTitle(paneId),
      manualLocked: titleSlots.hasPaneManualTitle?.(paneId) === true,
      binding,
    };
  }

  function resolvePaneTitle(paneId: number): ResolvedTitleResult {
    // Subscribe NSH UI accessors to store mutations, manual lock/display changes, and mode switches.
    titleStore.revision();
    titleRevisionSig();
    const mode = configStore.config().mode;

    const input = buildPaneTitleInput(paneId);
    if (!input) {
      return {
        title: "Terminal",
        subtitle: "Terminal",
        source: "fallback",
        isNamed: false,
        isLocked: false,
        sourcePaneId: null,
        conversationKey: null,
      };
    }
    return resolvePaneTitlePure(input, {
      store: titleStore,
      mode,
      homeDir: options.homeDir,
    });
  }

  function resolveTabTitle(tabId: number): ResolvedTitleResult {
    // Subscribe NSH UI accessors to store mutations, manual lock/display changes, and mode switches.
    titleStore.revision();
    titleRevisionSig();
    const mode = configStore.config().mode;

    const tabEntry = workspace.getTab(tabId);
    if (!tabEntry) {
      return {
        title: "Terminal",
        subtitle: "Terminal",
        source: "fallback",
        isNamed: false,
        isLocked: false,
        sourcePaneId: null,
        conversationKey: null,
      };
    }
    const orderedIds = getOrderedPaneIdsForTab(tabEntry.tab);
    const panes: PaneTitleInput[] = [];
    for (const id of orderedIds) {
      const input = buildPaneTitleInput(id);
      if (input) panes.push(input);
    }
    return resolveTabTitlePure(
      {
        tab: tabEntry.tab,
        tabManualTitle: titleSlots.getTabManualTitle(tabId),
        tabManualLocked: titleSlots.isTabManualLocked?.(tabId) === true,
        panes,
      },
      {
        store: titleStore,
        mode,
        homeDir: options.homeDir,
      },
    );
  }

  return {
    status: statusSig,
    enable,
    disable,
    dispose,
    isEnabled: () => isActiveAndEnabled(),
    evaluateNow: () => evaluateNow(),
    releaseOwner,
    invalidateSettledState,
    lockManualTitle,
    lockPaneManualTitle,
    regenerateTab,
    regenerateFocusedTab,
    regenerateAllTabs,
    restoreAutoNaming,
    restoreAutoNamingFocusedTab,
    canAutoRenameTab,
    resolveTabTitle,
    resolvePaneTitle,
  };
}
