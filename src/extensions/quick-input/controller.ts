// NSH-signal-backed QuickInputController for OMG 1.x Quick Input.
// Manages per-pane drafts, FIFO queue, fuzzy history + arrow recall, Global Pin,
// debounced persistence, leak-free enable/disable/dispose lifecycle, and
// safety-guarded manual & agent-driven auto-delivery.

import { batch, computed, signal, untracked, type Accessor } from "nsh";
import { fuzzyFilter } from "../../state/fuzzy";
import {
  DEFAULT_QUICK_INPUT_CONFIG,
  type AgentLifecycleEvent,
  type DeliveryGuardState,
  type DeliveryOptions,
  type DeliveryResult,
  type DeliveryTargetRequest,
  type DraftRecord,
  type GuardReason,
  type HistoryArrowDirection,
  type HistoryArrowResult,
  type HistoryBrowseOptions,
  type HistoryEntry,
  type HistorySearchMatch,
  type PaneSnapshot,
  type QueueItem,
  type QueueMoveDirection,
  type QuickInputCloseOptions,
  type QuickInputCommandDescriptor,
  type QuickInputConfig,
  type QuickInputController,
  type QuickInputHeightMode,
  type QuickInputHistoryInsertionMode,
  type QuickInputHistoryScope,
  type QuickInputHost,
  type QuickInputNotice,
  type QuickInputNoticeCode,
  type QuickInputNoticeLevel,
  type QuickInputOpenOptions,
  type QuickInputTimerId,
  type SelectionRange,
  type TargetKey,
} from "./types";
import {
  AgentEventGate,
  evaluatePaneDeliveryGuard,
  isConfirmedLocation,
  isPanePasswordLocked,
  isSensitiveContent,
  paneKey,
  resolveHistoryLocation,
  resolveTargetIdentity,
  sameHistoryLocation,
  samePaneLocation,
  validatePayload,
  verifyQueueItemDelivery,
  verifyTargetBindingSnapshot,
} from "./safety";
import {
  clampRetentionDays,
  createQuickInputPersistence,
  pruneHistoryEntries,
  reconcileRestoredHistory,
  restorePersistedQueues,
  type PersistSnapshotInput,
} from "./persistence";

interface ArrowNavState {
  snapshot: string[] | null;
  latestDraft: { readonly text: string; readonly selection?: SelectionRange } | null;
  index: number | null;
  armedDirection: HistoryArrowDirection | null;
  isContinuous: boolean;
}

function emptyArrowNav(): ArrowNavState {
  return {
    snapshot: null,
    latestDraft: null,
    index: null,
    armedDirection: null,
    isContinuous: false,
  };
}

function guardReasonMessage(reason: GuardReason): string {
  switch (reason) {
    case "disabled":
      return "Quick Input is disabled.";
    case "no-pane":
      return "No active terminal pane.";
    case "pane-exited":
      return "Terminal pane has exited.";
    case "pane-readonly":
      return "Terminal pane is read-only.";
    case "server-disconnected":
      return "Disconnected from session server.";
    case "pane-connecting":
      return "Terminal pane is still connecting.";
    case "pane-reconnecting":
      return "Terminal pane is reconnecting.";
    case "pane-attention":
      return "Terminal connection requires attention.";
    case "pane-session-gone":
      return "Remote terminal session is no longer available.";
    case "pane-disconnected":
      return "Terminal pane is disconnected.";
    case "pane-location-unknown":
      return "Terminal target identity cannot be confirmed.";
    case "generation-mismatch":
      return "Terminal reconnected; confirm target before delivering queued items.";
    case "target-mismatch":
      return "Bound terminal target no longer matches the live pane.";
    case "password-input":
      return "Waiting for password input in terminal.";
    case "sensitive-content":
      return "Sensitive content detected.";
    case "agent-not-foreground":
      return "The Agent is no longer in the foreground. The queued message is retained.";
    case "agent-not-ready":
      return "Agent is still busy with background work.";
    case "post-restart-unconfirmed":
      return "Restored queue items require confirmation before delivery.";
    case "queue-paused":
      return "Queue auto-delivery is paused.";
    case "delivery-in-flight":
      return "A message delivery is already in progress for this pane.";
    case "editing-queue-item":
      return "Finish or cancel editing the queued item first.";
    case "empty-payload":
      return "Enter a message first.";
    case "payload-too-large":
      return "Message exceeds maximum allowed size.";
    case "unsafe-payload":
      return "Remove terminal control characters before sending.";
    case "payload-nul-byte":
      return "Message contains an invalid NUL byte.";
  }
}

function normalizeConfig(
  base: QuickInputConfig,
  patch?: Partial<QuickInputConfig>,
): Readonly<QuickInputConfig> {
  if (!patch) return base;
  const merged: QuickInputConfig = { ...base, ...patch };
  const minHeight = Math.max(40, Math.round(merged.minHeight));
  const maxAutoHeight = Math.max(minHeight, Math.round(merged.maxAutoHeight));
  const maxManualHeight = Math.max(maxAutoHeight, Math.round(merged.maxManualHeight));
  const defaultManualHeight = Math.max(
    minHeight,
    Math.min(maxManualHeight, Math.round(merged.defaultManualHeight)),
  );
  return Object.freeze({
    ...merged,
    minHeight,
    maxAutoHeight,
    maxManualHeight,
    defaultManualHeight,
    minTerminalHeight: Math.max(80, Math.round(merged.minTerminalHeight)),
    historyRetentionDays: clampRetentionDays(merged.historyRetentionDays),
    maxHistoryEntriesPerPane: Math.max(1, Math.round(merged.maxHistoryEntriesPerPane)),
    maxHistoryEntriesTotal: Math.max(1, Math.round(merged.maxHistoryEntriesTotal)),
    maxHistoryTotalBytes: Math.max(1024, Math.round(merged.maxHistoryTotalBytes)),
    maxPayloadBytes: Math.max(1, Math.round(merged.maxPayloadBytes)),
    autoDeliverySettleMs: Math.max(0, Math.round(merged.autoDeliverySettleMs)),
    preEnterDelayMs: Math.max(0, Math.round(merged.preEnterDelayMs)),
    multilinePreEnterDelayMs: Math.max(0, Math.round(merged.multilinePreEnterDelayMs)),
    persistenceDebounceMs: Math.max(0, Math.round(merged.persistenceDebounceMs)),
  });
}

function clampManualHeight(px: number, config: QuickInputConfig): number {
  if (!Number.isFinite(px)) return config.defaultManualHeight;
  return Math.max(config.minHeight, Math.min(config.maxManualHeight, Math.round(px)));
}

function shortcutToPlatformKeys(shortcut: string): { mac: string[]; other: string[] } {
  const s = shortcut.trim().toLowerCase();
  if (!s) return { mac: [], other: [] };
  const mac = s.replace(/\bmod\b/g, "cmd");
  const other = s.replace(/\bmod\b/g, "ctrl");
  return { mac: [mac], other: [other] };
}

export function createQuickInputController(
  host: QuickInputHost,
  initialConfig?: Partial<QuickInputConfig>,
): QuickInputController {
  const getNow = () => (host.now ? host.now() : Date.now());
  let idSeq = 0;
  const createId = () => (host.createId ? host.createId() : `qi-${getNow()}-${++idSeq}`);
  const setTimer = (fn: () => void, ms: number): QuickInputTimerId =>
    host.timers ? host.timers.setTimeout(fn, ms) : setTimeout(fn, ms);
  const clearTimer = (id: QuickInputTimerId): void => {
    if (host.timers) host.timers.clearTimeout(id);
    else clearTimeout(id);
  };

  const persistence = createQuickInputPersistence({
    storage: host.storage,
    now: getNow,
    timers: host.timers,
  });

  // -------------------------------------------------------------------------
  // Reactive Signals
  // -------------------------------------------------------------------------

  const configSig = signal<Readonly<QuickInputConfig>>(
    normalizeConfig(DEFAULT_QUICK_INPUT_CONFIG, initialConfig),
  );
  const enabledSig = signal<boolean>(false);
  const visibleSig = signal<boolean>(false);
  const pinnedSig = signal<boolean>(false);
  const focusedSig = signal<boolean>(false);
  const heightModeSig = signal<QuickInputHeightMode>("auto");
  const manualHeightSig = signal<number>(configSig().defaultManualHeight);

  const paneVersionSig = signal<number>(0);
  const explicitTargetPaneIdSig = signal<number | null>(null);

  const draftsSig = signal<Readonly<Record<TargetKey, DraftRecord>>>({});
  const queuesSig = signal<Readonly<Record<TargetKey, readonly QueueItem[]>>>({});
  const pausedTargetsSig = signal<ReadonlySet<TargetKey>>(new Set());
  const queueExpandedSig = signal<boolean>(false);

  const editingQueueItemIdSig = signal<string | null>(null);
  const editingTargetKeySig = signal<TargetKey | null>(null);
  const editingDraftSig = signal<string>("");

  const browsingTextSig = signal<string | null>(null);

  const historyEntriesSig = signal<readonly HistoryEntry[]>([]);
  const historyOpenSig = signal<boolean>(false);
  const historyQuerySig = signal<string>("");
  const historyInsertionModeSig = signal<QuickInputHistoryInsertionMode>(
    configSig().historyInsertionMode,
  );
  const historyScopeSig = signal<QuickInputHistoryScope>(configSig().historyScope);
  const historyShareByDirectorySig = signal<boolean>(configSig().shareByDirectory);
  const historyCursorSig = signal<number>(0);

  const noticeSig = signal<QuickInputNotice | null>(null);
  const dispatchingTargetKeySig = signal<TargetKey | null>(null);
  const storageErrorSig = signal<string | null>(null);

  // -------------------------------------------------------------------------
  // Non-Reactive Lifecycle & Coordination State
  // -------------------------------------------------------------------------

  let disposed = false;
  let lifecycleToken = 0;
  let hasHydratedStorage = false;
  let activeEnablePromise: Promise<void> | null = null;
  let unsubPane: (() => void) | null = null;
  let unsubAgent: (() => void) | null = null;
  let noticeIdSeq = 0;

  let arrowNav: ArrowNavState = emptyArrowNav();
  const agentGate = new AgentEventGate();

  const previousPanesById = new Map<number, PaneSnapshot>();
  let previousFocusedPane: PaneSnapshot | null = null;
  const wasPasswordLockedByPane = new Map<number, boolean>();
  const inFlightByTarget = new Map<TargetKey, number>();
  const autoDeliveryTimers = new Map<TargetKey, QuickInputTimerId>();
  const deferredPasswordEvents = new Map<number, AgentLifecycleEvent>();
  const sensitiveTargetKeys = new Set<TargetKey>();
  const sensitiveQueueItemIds = new Set<string>();
  const sensitiveHistoryIds = new Set<string>();

  // -------------------------------------------------------------------------
  // Computeds
  // -------------------------------------------------------------------------

  const activePane = computed<PaneSnapshot | null>(() => {
    paneVersionSig();
    const explicitId = explicitTargetPaneIdSig();
    if (explicitId !== null) {
      const explicitPane = host.getPane(explicitId);
      if (explicitPane) return explicitPane;
    }
    return host.getFocusedPane();
  });

  const activeTargetKey = computed<TargetKey | null>(() => {
    const pane = activePane();
    return pane ? paneKey(pane) : null;
  });

  const activeQueue = computed<readonly QueueItem[]>(() => {
    const key = activeTargetKey();
    if (!key) return [];
    return queuesSig()[key] ?? [];
  });

  const draftText = computed<string>(() => {
    if (editingQueueItemIdSig() !== null) {
      return editingDraftSig();
    }
    const browsing = browsingTextSig();
    if (browsing !== null) return browsing;
    const key = activeTargetKey();
    if (!key) return "";
    return draftsSig()[key]?.text ?? "";
  });

  const autoDeliveryEnabled = computed<boolean>(() => configSig().autoDeliveryEnabled);

  const guardState = computed<DeliveryGuardState>(() => {
    paneVersionSig();
    const enabled = enabledSig();
    const pane = activePane();
    const key = pane ? paneKey(pane) : null;
    const queue = key ? (queuesSig()[key] ?? []) : [];
    const passwordLocked = isPanePasswordLocked(pane, host);
    const hasUnconfirmedQueue = queue.some((item) => item.requiresConfirmation);
    const queuePaused =
      key !== null &&
      (pausedTargetsSig().has(key) ||
        (queue.length > 0 && queue.every((item) => item.status === "paused")));
    const deliveryInFlight =
      key !== null &&
      (dispatchingTargetKeySig() === key || queue.some((item) => item.status === "dispatching"));
    return evaluatePaneDeliveryGuard({
      enabled,
      disposed,
      pane,
      passwordLocked,
      deliveryInFlight,
      editingQueueItem: editingQueueItemIdSig() !== null,
      hasUnconfirmedQueue,
      queuePaused,
      autoDeliveryEnabled: configSig().autoDeliveryEnabled,
    });
  });

  function computeVisibleHistoryEntries(
    entries: readonly HistoryEntry[],
    pane: PaneSnapshot | null,
    scope: QuickInputHistoryScope,
    shareByDirectory: boolean,
    cfg: QuickInputConfig,
    now: number,
  ): HistoryEntry[] {
    const pruned = pruneHistoryEntries(entries, cfg, now);
    const key = pane ? paneKey(pane) : null;
    const paneLoc = resolveHistoryLocation(pane);

    const seenTexts = new Set<string>();
    const visible: HistoryEntry[] = [];

    for (const entry of pruned) {
      let inScope = false;
      if (scope === "global") {
        inScope = true;
      } else {
        const matchesDir =
          shareByDirectory && paneLoc !== null && sameHistoryLocation(entry.location, paneLoc);
        if (scope === "pane") {
          inScope = (key !== null && entry.targetKey === key) || matchesDir;
        } else {
          // "tab"
          const matchesTab =
            pane !== null && pane.tabId !== null && entry.tabId !== null && entry.tabId === pane.tabId;
          inScope =
            matchesTab || (key !== null && entry.targetKey === key) || matchesDir;
        }
      }
      if (!inScope) continue;
      if (seenTexts.has(entry.text)) continue;
      seenTexts.add(entry.text);
      visible.push(entry);
    }

    return visible;
  }

  const historyInputs = computed(() => ({
    entries: historyEntriesSig(),
    pane: activePane(),
    scope: historyScopeSig(),
    shareByDirectory: historyShareByDirectorySig(),
    query: historyQuerySig(),
    cfg: configSig(),
  }));

  // Evaluate expiration against live `getNow()` on read while tracking reactive inputs via `historyInputs()`.
  const historyResults: Accessor<readonly HistorySearchMatch[]> = () => {
    const { entries, pane, scope, shareByDirectory, query, cfg } = historyInputs();
    const visible = computeVisibleHistoryEntries(
      entries,
      pane,
      scope,
      shareByDirectory,
      cfg,
      getNow(),
    );
    const matches = fuzzyFilter(query, visible, (entry) => entry.text);
    return matches.map(({ item, match }) => ({
      entry: item,
      score: match.score,
      indices: match.indices,
    }));
  };

  const historyCursor: Accessor<number> = () => {
    const len = historyResults().length;
    const raw = historyCursorSig();
    if (len === 0) return 0;
    return Math.max(0, Math.min(len - 1, raw));
  };

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  function emitNotice(
    code: QuickInputNoticeCode,
    level: QuickInputNoticeLevel,
    message: string,
    detail?: string,
  ): void {
    noticeSig.set({
      id: ++noticeIdSeq,
      code,
      level,
      message,
      detail,
      createdAt: getNow(),
    });
  }

  function resetArrowNav(): void {
    arrowNav = emptyArrowNav();
    browsingTextSig.set(null);
  }

  function cancelAutoDeliveryTimer(targetKey: TargetKey): void {
    const timer = autoDeliveryTimers.get(targetKey);
    if (timer !== undefined) {
      clearTimer(timer);
      autoDeliveryTimers.delete(targetKey);
    }
  }

  function cancelAllAutoDeliveryTimers(): void {
    for (const timer of autoDeliveryTimers.values()) {
      clearTimer(timer);
    }
    autoDeliveryTimers.clear();
  }

  function buildPersistSnapshot(): PersistSnapshotInput {
    const editId = editingQueueItemIdSig();
    const editKey = editingTargetKeySig();
    let editingDraftBackup: PersistSnapshotInput["editingDraftBackup"] = null;
    if (editId && editKey) {
      const original = untracked(() => draftsSig())[editKey];
      if (original) {
        editingDraftBackup = {
          targetKey: original.targetKey,
          paneId: original.paneId,
          text: original.text,
          updatedAt: original.updatedAt,
        };
      }
    }
    return {
      pinned: untracked(() => pinnedSig()),
      heightMode: untracked(() => heightModeSig()),
      manualHeight: untracked(() => manualHeightSig()),
      drafts: untracked(() => draftsSig()),
      queues: untracked(() => queuesSig()),
      history: untracked(() => historyEntriesSig()),
      editingDraftBackup,
      sensitiveTargetKeys: new Set(sensitiveTargetKeys),
      sensitiveQueueItemIds: new Set(sensitiveQueueItemIds),
      sensitiveHistoryIds: new Set(sensitiveHistoryIds),
    };
  }

  function schedulePersist(): void {
    if (disposed) return;
    persistence.scheduleSave(buildPersistSnapshot, () => untracked(() => configSig()), (outcome) => {
      if (disposed) return;
      if (outcome.error) {
        storageErrorSig.set(outcome.error);
        emitNotice("storage-error", "error", outcome.error);
      } else if (storageErrorSig() !== null) {
        storageErrorSig.set(null);
      }
    });
  }

  function locateQueueItem(
    id: string,
  ): { readonly targetKey: TargetKey; readonly index: number; readonly item: QueueItem } | null {
    const all = untracked(() => queuesSig());
    for (const [targetKey, items] of Object.entries(all)) {
      const index = items.findIndex((entry) => entry.id === id);
      if (index >= 0) {
        return { targetKey, index, item: items[index] };
      }
    }
    return null;
  }

  function updateQueueForTarget(
    targetKey: TargetKey,
    updater: (items: readonly QueueItem[]) => QueueItem[],
  ): void {
    const current = untracked(() => queuesSig());
    const nextList = updater(current[targetKey] ?? []);
    const nextRecord: Record<TargetKey, readonly QueueItem[]> = { ...current };
    if (nextList.length === 0) {
      delete nextRecord[targetKey];
    } else {
      nextRecord[targetKey] = nextList;
    }
    queuesSig.set(nextRecord);
  }

  function recordHistoryEntry(params: {
    readonly id: string;
    readonly text: string;
    readonly pane: PaneSnapshot;
    readonly targetKey: TargetKey;
    readonly status: HistoryEntry["status"];
    readonly createdAt?: number;
  }): void {
    const now = getNow();
    const cfg = untracked(() => configSig());
    if (validatePayload(params.text, cfg.maxPayloadBytes) !== null) return;
    // Never record history entries captured during password input.
    if (isPanePasswordLocked(params.pane, host) || params.pane.privateInput ||
        sensitiveHistoryIds.has(params.id) || (cfg.sensitivePersistenceFilter && isSensitiveContent(params.text))) return;

    const location = resolveHistoryLocation(params.pane);
    const existing = untracked(() => historyEntriesSig());
    const existingIdx = existing.findIndex((e) => e.id === params.id);

    let next: HistoryEntry[];
    if (existingIdx >= 0) {
      const prev = existing[existingIdx];
      const updated: HistoryEntry = {
        ...prev,
        text: params.text,
        paneId: params.pane.paneId,
        tabId: params.pane.tabId,
        cwd: params.pane.cwd,
        location: location ?? prev.location,
        status: params.status,
        updatedAt: now,
      };
      next = [updated, ...existing.slice(0, existingIdx), ...existing.slice(existingIdx + 1)];
    } else {
      // Deduplicate consecutive identical `.sent` entry in the same pane by refreshing date.
      const filtered =
        params.status === "sent" &&
        existing.length > 0 &&
        existing[0].targetKey === params.targetKey &&
        existing[0].status === "sent" &&
        existing[0].text === params.text
          ? existing.slice(1)
          : existing;
      const entry: HistoryEntry = {
        id: params.id,
        text: params.text,
        targetKey: params.targetKey,
        paneId: params.pane.paneId,
        tabId: params.pane.tabId,
        cwd: params.pane.cwd,
        location,
        status: params.status,
        createdAt: params.createdAt ?? now,
        updatedAt: now,
        redacted: false,
      };
      next = [entry, ...filtered];
    }

    historyEntriesSig.set(pruneHistoryEntries(next, cfg, now));
  }

  function updateHistoryStatus(id: string, status: HistoryEntry["status"], text?: string): void {
    const existing = untracked(() => historyEntriesSig());
    const idx = existing.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const now = getNow();
    if (sensitiveHistoryIds.has(id) || (text && isSensitiveContent(text))) {
      historyEntriesSig.set(existing.filter(e => e.id !== id));
      return;
    }
    const prev = existing[idx];
    const updated: HistoryEntry = {
      ...prev,
      text: text ?? prev.text,
      status,
      updatedAt: now,
    };
    const next = [updated, ...existing.slice(0, idx), ...existing.slice(idx + 1)];
    historyEntriesSig.set(pruneHistoryEntries(next, untracked(() => configSig()), now));
  }

  function setFocusedInternal(focused: boolean): void {
    const next = enabledSig() && !disposed && focused;
    if (untracked(() => focusedSig()) === next) return;
    focusedSig.set(next);
    host.onFocusChange?.(next);
  }

  function pauseTargetQueueForReverification(
    targetKey: TargetKey,
    reason: "generation-mismatch" | "target-mismatch",
  ): boolean {
    const items = untracked(() => queuesSig())[targetKey];
    if (!items || items.length === 0) return false;
    let changed = false;
    const updated = items.map((item) => {
      if (item.status === "dispatching") return item;
      if (item.requiresConfirmation && item.blockReason === reason && item.status === "paused") {
        return item;
      }
      changed = true;
      return {
        ...item,
        status: "paused" as const,
        requiresConfirmation: true,
        blockReason: reason,
        updatedAt: getNow(),
      };
    });
    if (changed) {
      updateQueueForTarget(targetKey, () => updated);
    }
    return changed;
  }

  // -------------------------------------------------------------------------
  // Pane & Agent Host Event Handlers
  // -------------------------------------------------------------------------

  function snapshotLivePanes(): void {
    previousPanesById.clear();
    wasPasswordLockedByPane.clear();
    for (const pane of host.listPanes()) {
      previousPanesById.set(pane.paneId, pane);
      wasPasswordLockedByPane.set(pane.paneId, isPanePasswordLocked(pane, host));
    }
    previousFocusedPane = host.getFocusedPane();
  }

  function handlePaneChanges(): void {
    if (!untracked(() => enabledSig()) || disposed) return;

    const livePanes = host.listPanes();
    const liveById = new Map<number, PaneSnapshot>();
    for (const p of livePanes) liveById.set(p.paneId, p);

    const nextFocused = host.getFocusedPane();
    const prevFocused = previousFocusedPane;
    let reconnectNoticeNeeded = false;
    const unlockedResumeCandidates: AgentLifecycleEvent[] = [];

    batch(() => {
      // 1. Detect removed panes.
      for (const [oldPaneId, oldPane] of previousPanesById.entries()) {
        if (!liveById.has(oldPaneId)) {
          const oldKey = paneKey(oldPane);
          cancelAutoDeliveryTimer(oldKey);
          pauseTargetQueueForReverification(oldKey, "target-mismatch");
          agentGate.resetPane(oldPaneId);
          deferredPasswordEvents.delete(oldPaneId);
          wasPasswordLockedByPane.delete(oldPaneId);
          if (untracked(() => explicitTargetPaneIdSig()) === oldPaneId) {
            explicitTargetPaneIdSig.set(null);
          }
          if (untracked(() => editingTargetKeySig()) === oldKey) {
            editingQueueItemIdSig.set(null);
            editingTargetKeySig.set(null);
            editingDraftSig.set("");
          }
        }
      }

      // 2. Inspect live panes for disconnect, reconnect, location change, or password unlock.
      for (const pane of livePanes) {
        const prev = previousPanesById.get(pane.paneId);
        const key = paneKey(pane);
        const prevKey = prev ? paneKey(prev) : null;
        const isReady =
          pane.exited === null &&
          pane.serverStatus === "connected" &&
          pane.connectionState === "Ready" &&
          isConfirmedLocation(pane.location);

        // If the pane's identity key changed (e.g. SSH session changed or SSH -> Local),
        // halt & pause any queue bound to the old target key and reset remote agent state.
        if (prev && prevKey && prevKey !== key) {
          cancelAutoDeliveryTimer(prevKey);
          agentGate.resetPane(pane.paneId);
          deferredPasswordEvents.delete(pane.paneId);
          if (pauseTargetQueueForReverification(prevKey, "target-mismatch")) {
            reconnectNoticeNeeded = true;
          }
        }

        // If disconnected / non-Ready / exited: halt timers immediately and never replay.
        if (!isReady) {
          cancelAutoDeliveryTimer(key);
          if (pauseTargetQueueForReverification(key, "generation-mismatch")) reconnectNoticeNeeded = true;
          deferredPasswordEvents.delete(pane.paneId);
          if (prev && prev.location !== "Local" && pane.connectionState !== "Ready") {
            agentGate.resetPane(pane.paneId);
          }
        }

        // Check queued items bound to this target key for generation / location divergence.
        const queue = untracked(() => queuesSig())[key];
        if (queue && queue.length > 0) {
          const locationMismatch = queue.some(
            (item) =>
              item.boundTarget.paneId !== pane.paneId ||
              !samePaneLocation(item.boundTarget.location, pane.location),
          );
          const generationChanged = queue.some(
            (item) =>
              item.boundServerGeneration !== pane.serverGeneration ||
              item.boundContextGeneration !== pane.contextGeneration,
          );
          if (locationMismatch) {
            cancelAutoDeliveryTimer(key);
            if (pauseTargetQueueForReverification(key, "target-mismatch")) {
              reconnectNoticeNeeded = true;
            }
          } else if (generationChanged) {
            cancelAutoDeliveryTimer(key);
            if (pauseTargetQueueForReverification(key, "generation-mismatch")) {
              reconnectNoticeNeeded = true;
            }
          }
        }

        // Password lock transition tracking.
        const wasLocked = wasPasswordLockedByPane.get(pane.paneId) ?? false;
        const nowLocked = isPanePasswordLocked(pane, host);
        wasPasswordLockedByPane.set(pane.paneId, nowLocked);
        if (nowLocked) {
          cancelAutoDeliveryTimer(key);
          if (!wasLocked && untracked(draftsSig)[key]) {
            sensitiveTargetKeys.add(key);
            schedulePersist();
          }
        } else if (wasLocked && !nowLocked) {
          const curNotice = untracked(() => noticeSig());
          if (curNotice?.code === "password-locked") {
            noticeSig.set(null);
          }
          const deferred = deferredPasswordEvents.get(pane.paneId);
          if (deferred && isReady) {
            deferredPasswordEvents.delete(pane.paneId);
            unlockedResumeCandidates.push(deferred);
          }
        }
      }

      // 3. Detect focus switches across panes / tabs.
      const prevId = prevFocused?.paneId ?? null;
      const nextId = nextFocused?.paneId ?? null;
      if (prevId !== nextId || (prevFocused && nextFocused && paneKey(prevFocused) !== paneKey(nextFocused))) {
        if (prevFocused) {
          cancelAutoDeliveryTimer(paneKey(prevFocused));
          deferredPasswordEvents.delete(prevFocused.paneId);
        }
        noticeSig.set(null);
        explicitTargetPaneIdSig.set(null);
        // Cancel any in-progress queued-item edit without corrupting either pane's draft.
        if (untracked(() => editingQueueItemIdSig()) !== null) {
          editingQueueItemIdSig.set(null);
          editingTargetKeySig.set(null);
          editingDraftSig.set("");
        }
        queueExpandedSig.set(false);
        historyOpenSig.set(false);
        resetArrowNav();

        const prevTab = prevFocused?.tabId ?? null;
        const nextTab = nextFocused?.tabId ?? null;
        const switchedTabs =
          prevTab !== nextTab || (prevTab === null && nextTab === null && prevId !== nextId);

        if (untracked(() => visibleSig()) && !untracked(() => pinnedSig())) {
          if (switchedTabs || nextFocused === null) {
            visibleSig.set(false);
            setFocusedInternal(false);
          }
        }
      }

      previousPanesById.clear();
      for (const p of livePanes) previousPanesById.set(p.paneId, p);
      previousFocusedPane = nextFocused;

      paneVersionSig.update((v) => v + 1);
    });

    if (reconnectNoticeNeeded) {
      emitNotice(
        "reconnect-requires-confirmation",
        "warning",
        "Terminal reconnected; confirm queued messages before delivery.",
      );
      schedulePersist();
    }

    // Resume any completion that was deferred solely by password lock once unlocked.
    for (const ev of unlockedResumeCandidates) {
      scheduleAutoDeliveryForEvent(ev);
    }
  }

  function handleAgentEvent(event: AgentLifecycleEvent): void {
    if (!untracked(() => enabledSig()) || disposed) return;

    const pane = host.getPane(event.paneId);
    const cfg = untracked(() => configSig());
    const focused = host.getFocusedPane();

    const decision = agentGate.evaluate(event, pane, {
      focusedPaneId: focused?.paneId ?? null,
      openOnAgentStart: cfg.openOnAgentStart,
      openOnAgentComplete: cfg.openOnAgentComplete,
    });

    if (!decision.accepted) return;

    if (
      (decision.shouldAutoOpenOnStart || decision.shouldAutoOpenOnComplete) &&
      !untracked(() => visibleSig())
    ) {
      open({ focus: false, paneId: event.paneId });
    }

    if (event.kind !== "completed") {
      if (pane) cancelAutoDeliveryTimer(paneKey(pane));
      deferredPasswordEvents.delete(event.paneId);
      return;
    }

    if (!decision.shouldAutoDeliver || !cfg.autoDeliveryEnabled) return;
    scheduleAutoDeliveryForEvent(event);
  }

  function scheduleAutoDeliveryForEvent(event: AgentLifecycleEvent): void {
    if (!untracked(() => enabledSig()) || disposed) return;
    const cfg = untracked(() => configSig());
    if (!cfg.autoDeliveryEnabled) return;

    const pane = host.getPane(event.paneId);
    if (!pane || host.getFocusedPane()?.paneId !== event.paneId) return;
    const targetKey = paneKey(pane);
    if (event.targetKey && event.targetKey !== targetKey) return;

    const queue = untracked(() => queuesSig())[targetKey];
    const head = queue?.[0];
    if (!head || !head.boundAgentId || !pane.agentSession || pane.privateInput ||
        sensitiveQueueItemIds.has(head.id) || isSensitiveContent(head.text)) return;

    // Stale/wrong agent guard against both the live pane session and the queued item's bound agent.
    if (pane.agentSession) {
      if (
        pane.agentSession.agentId !== event.agentId ||
        pane.agentSession.agentEpoch !== event.agentEpoch
      ) {
        return;
      }
    }
    if (head.boundAgentId !== null && event.agentId !== head.boundAgentId) return;
    if (head.boundAgentEpoch !== null && event.agentEpoch !== head.boundAgentEpoch) return;

    const passwordLocked = isPanePasswordLocked(pane, host);
    const check = verifyQueueItemDelivery({
      enabled: untracked(() => enabledSig()),
      disposed,
      item: head,
      pane,
      passwordLocked,
      mode: "auto",
      deliveryInFlight: inFlightByTarget.has(targetKey),
      editingQueueItemId: untracked(() => editingQueueItemIdSig()),
      autoDeliveryEnabled: cfg.autoDeliveryEnabled,
      queuePaused: untracked(() => pausedTargetsSig()).has(targetKey),
    });

    if (!check.ok) {
      if (check.reason === "password-input") {
        deferredPasswordEvents.set(pane.paneId, event);
        emitNotice("password-locked", "warning", guardReasonMessage("password-input"));
      } else if (check.reason === "generation-mismatch") {
        pauseTargetQueueForReverification(targetKey, "generation-mismatch");
        emitNotice(
          "reconnect-requires-confirmation",
          "warning",
          guardReasonMessage("generation-mismatch"),
        );
      }
      return;
    }

    cancelAutoDeliveryTimer(targetKey);
    const myLifecycle = lifecycleToken;
    const expectedItemId = head.id;
    const expectedItemText = head.text;

    const timerId = setTimer(() => {
      autoDeliveryTimers.delete(targetKey);
      void executeAutoDeliveryAfterSettle(
        targetKey,
        expectedItemId,
        expectedItemText,
        event,
        myLifecycle,
      );
    }, cfg.autoDeliverySettleMs);

    autoDeliveryTimers.set(targetKey, timerId);
  }

  async function executeAutoDeliveryAfterSettle(
    targetKey: TargetKey,
    expectedItemId: string,
    expectedItemText: string,
    event: AgentLifecycleEvent,
    myLifecycle: number,
  ): Promise<void> {
    if (disposed || !untracked(() => enabledSig()) || lifecycleToken !== myLifecycle) return;
    const cfg = untracked(() => configSig());
    if (!cfg.autoDeliveryEnabled) return;

    const livePane = host.getPane(event.paneId);
    const liveHead = untracked(() => queuesSig())[targetKey]?.[0];
    if (!livePane?.agentSession || !liveHead || host.getFocusedPane()?.paneId !== event.paneId) return;
    if (liveHead.id !== expectedItemId || liveHead.text !== expectedItemText) return;
    if (livePane.agentSession) {
      if (
        livePane.agentSession.agentId !== event.agentId ||
        livePane.agentSession.agentEpoch !== event.agentEpoch
      ) {
        return;
      }
    }
    if (liveHead.boundAgentId !== null && event.agentId !== liveHead.boundAgentId) return;
    if (liveHead.boundAgentEpoch !== null && event.agentEpoch !== liveHead.boundAgentEpoch) return;

    const checkBeforeFg = verifyQueueItemDelivery({
      enabled: untracked(() => enabledSig()),
      disposed,
      item: liveHead,
      pane: livePane,
      passwordLocked: isPanePasswordLocked(livePane, host),
      mode: "auto",
      deliveryInFlight: inFlightByTarget.has(targetKey),
      editingQueueItemId: untracked(() => editingQueueItemIdSig()),
      autoDeliveryEnabled: cfg.autoDeliveryEnabled,
      queuePaused: untracked(() => pausedTargetsSig()).has(targetKey),
    });
    if (!checkBeforeFg.ok) {
      if (checkBeforeFg.reason === "password-input") {
        deferredPasswordEvents.set(livePane.paneId, event);
        emitNotice("password-locked", "warning", guardReasonMessage("password-input"));
      }
      return;
    }

    // Optional foreground agent liveness check before writing to PTY.
    if (host.verifyAgentForeground) {
      let fgOk = false;
      try {
        fgOk = await host.verifyAgentForeground(
          livePane.paneId,
          liveHead.boundAgentId ?? event.agentId,
        );
      } catch {
        fgOk = false;
      }
      if (disposed || !untracked(() => enabledSig()) || lifecycleToken !== myLifecycle) return;
      if (!fgOk) {
        updateQueueForTarget(targetKey, (items) =>
          items.map((it) =>
            it.id === liveHead.id
              ? { ...it, blockReason: "agent-not-foreground", updatedAt: getNow() }
              : it,
          ),
        );
        emitNotice(
          "agent-left-foreground",
          "warning",
          guardReasonMessage("agent-not-foreground"),
        );
        return;
      }
    }

    // Re-verify pane, head item, agent session, and password state right after async foreground probe.
    const finalPane = host.getPane(event.paneId);
    const finalHead = untracked(() => queuesSig())[targetKey]?.[0];
    if (!finalPane?.agentSession || !finalHead || host.getFocusedPane()?.paneId !== event.paneId ||
        finalPane.privateInput || sensitiveQueueItemIds.has(finalHead.id)) return;
    if (finalHead.id !== expectedItemId || finalHead.text !== expectedItemText) return;
    if (finalPane.agentSession) {
      if (
        finalPane.agentSession.agentId !== event.agentId ||
        finalPane.agentSession.agentEpoch !== event.agentEpoch
      ) {
        return;
      }
    }

    const finalCheck = verifyQueueItemDelivery({
      enabled: untracked(() => enabledSig()),
      disposed,
      item: finalHead,
      pane: finalPane,
      passwordLocked: isPanePasswordLocked(finalPane, host),
      mode: "auto",
      deliveryInFlight: inFlightByTarget.has(targetKey),
      editingQueueItemId: untracked(() => editingQueueItemIdSig()),
      autoDeliveryEnabled: untracked(() => configSig()).autoDeliveryEnabled,
      queuePaused: untracked(() => pausedTargetsSig()).has(targetKey),
    });
    if (!finalCheck.ok) return;

    await deliverQueueItem(targetKey, finalHead, finalPane, "queue-auto", event);
  }

  async function deliverQueueItem(
    targetKey: TargetKey,
    item: QueueItem,
    pane: PaneSnapshot,
    source: "queue-manual" | "queue-auto",
    agentEvent?: AgentLifecycleEvent,
  ): Promise<DeliveryResult> {
    const myLifecycle = lifecycleToken;
    const cfg = untracked(() => configSig());
    const payloadErr = validatePayload(item.text, cfg.maxPayloadBytes);
    if (payloadErr) {
      emitNotice("delivery-blocked", "warning", guardReasonMessage(payloadErr));
      return { ok: false, reason: payloadErr, message: guardReasonMessage(payloadErr) };
    }

    const targetReq: DeliveryTargetRequest = {
      paneId: pane.paneId,
      targetKey,
      location: pane.location,
      serverGeneration: pane.serverGeneration,
      contextGeneration: pane.contextGeneration,
    };

    const preSendCheck = verifyTargetBindingSnapshot(
      targetReq,
      host.getPane(pane.paneId),
      isPanePasswordLocked(host.getPane(pane.paneId), host),
    );
    if (preSendCheck) {
      emitNotice(
        preSendCheck === "password-input" ? "password-locked" : "delivery-blocked",
        "warning",
        guardReasonMessage(preSendCheck),
      );
      return { ok: false, reason: preSendCheck, message: guardReasonMessage(preSendCheck) };
    }

    const previousStatus = item.status;
    const isMultiline = item.text.includes("\n");
    const options: DeliveryOptions = {
      useBracketedPaste: true,
      appendReturn: true,
      preEnterDelayMs: isMultiline ? cfg.multilinePreEnterDelayMs : cfg.preEnterDelayMs,
      source,
      queueItemId: item.id,
    };

    inFlightByTarget.set(targetKey, myLifecycle);
    dispatchingTargetKeySig.set(targetKey);
    updateQueueForTarget(targetKey, (items) =>
      items.map((it) => (it.id === item.id ? { ...it, status: "dispatching" } : it)),
    );

    let result: DeliveryResult;
    try {
      result = await host.deliverText(targetReq, item.text, options);
    } catch (err) {
      result = {
        ok: false,
        reason: "transport-error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (inFlightByTarget.get(targetKey) === myLifecycle) {
        inFlightByTarget.delete(targetKey);
      }
      if (myLifecycle === lifecycleToken && untracked(() => dispatchingTargetKeySig()) === targetKey) {
        dispatchingTargetKeySig.set(null);
      }
    }

    // Lifecycle invalidated while delivery was awaiting: abort without touching torn-down state.
    if (disposed || !untracked(() => enabledSig()) || lifecycleToken !== myLifecycle) {
      return {
        ok: false,
        reason: "aborted",
        message: "Quick Input was disabled or disposed during delivery.",
      };
    }

    if (!result.ok) {
      // Detect mid-dispatch reconnect / generation or target divergence so the restored item
      // requires explicit confirmation rather than reverting to unguarded `"queued"`.
      const livePaneNow = host.getPane(pane.paneId);
      const isTargetMismatch =
        result.reason === "target-mismatch" || result.reason === "transport-error" ||
        result.reason === "aborted" || !livePaneNow ||
        (livePaneNow !== null &&
          (livePaneNow.paneId !== item.boundTarget.paneId ||
            !samePaneLocation(livePaneNow.location, item.boundTarget.location)));
      const isGenerationMismatch =
        result.reason === "generation-mismatch" ||
        (livePaneNow !== null &&
          (livePaneNow.serverGeneration !== item.boundServerGeneration ||
            livePaneNow.contextGeneration !== item.boundContextGeneration));

      if (isTargetMismatch || isGenerationMismatch) {
        const mismatchReason = isTargetMismatch ? "target-mismatch" : "generation-mismatch";
        updateQueueForTarget(targetKey, (items) =>
          items.map((it) => {
            if (it.id !== item.id) return it;
            return {
              ...it,
              status: "paused" as const,
              requiresConfirmation: true,
              blockReason: mismatchReason,
              updatedAt: getNow(),
            };
          }),
        );
        pauseTargetQueueForReverification(targetKey, mismatchReason);
        schedulePersist();
        emitNotice(
          "reconnect-requires-confirmation",
          "warning",
          guardReasonMessage(mismatchReason),
        );
        return result;
      }

      // Restore item safely to queue — NEVER drop failed/blocked queued items!
      updateQueueForTarget(targetKey, (items) =>
        items.map((it) => {
          if (it.id !== item.id) return it;
          const restoredStatus = previousStatus === "dispatching" ? "queued" : previousStatus;
          return {
            ...it,
            status: restoredStatus,
            blockReason:
              result.reason !== "transport-error" && result.reason !== "aborted"
                ? result.reason
                : it.blockReason,
            updatedAt: getNow(),
          };
        }),
      );
      emitNotice(
        result.reason === "password-input" ? "password-locked" : "delivery-failed",
        result.reason === "password-input" ? "warning" : "error",
        result.message || "Failed to deliver queued message.",
      );
      return result;
    }

    // Delivery succeeded: remove ONLY this exact item and update its history status to "sent".
    const wasPasswordTaintedQueueItem = sensitiveQueueItemIds.has(item.id);
    if (wasPasswordTaintedQueueItem) {
      sensitiveQueueItemIds.delete(item.id);
      sensitiveHistoryIds.add(item.id);
    }
    batch(() => {
      updateQueueForTarget(targetKey, (items) => items.filter((it) => it.id !== item.id));
      if ((untracked(() => queuesSig())[targetKey]?.length ?? 0) === 0 && activeTargetKey() === targetKey) {
        queueExpandedSig.set(false);
      }
      const existingHistory = untracked(() => historyEntriesSig()).some((e) => e.id === item.id);
      if (existingHistory) {
        updateHistoryStatus(item.id, "sent", item.text);
      } else {
        recordHistoryEntry({
          id: item.id,
          text: item.text,
          pane,
          targetKey,
          status: "sent",
          createdAt: item.createdAt,
        });
      }
    });

    if (agentEvent) {
      agentGate.markDispatched(
        pane.paneId,
        agentEvent.agentId,
        agentEvent.agentEpoch,
        agentEvent.turnId,
      );
    } else {
      agentGate.acknowledgePane(pane.paneId);
    }
    if (host.getFocusedPane()?.paneId === pane.paneId && host.getPane(pane.paneId)?.contextGeneration === pane.contextGeneration)
      host.acknowledgeAgentState?.(pane.paneId);
    schedulePersist();
    emitNotice("sent", "success", "Sent queued message.");
    return result;
  }

  // -------------------------------------------------------------------------
  // Lifecycle Methods
  // -------------------------------------------------------------------------

  async function enable(): Promise<void> {
    if (disposed) return;
    if (untracked(() => enabledSig())) {
      if (activeEnablePromise) await activeEnablePromise;
      return;
    }

    const myToken = ++lifecycleToken;
    unsubPane?.();
    unsubAgent?.();
    unsubPane = host.subscribePaneChanges(handlePaneChanges);
    unsubAgent = host.subscribeAgentEvents(handleAgentEvent);
    snapshotLivePanes();

    batch(() => {
      configSig.set(normalizeConfig(untracked(() => configSig()), { enabled: true }));
      enabledSig.set(true);
      paneVersionSig.update((v) => v + 1);
    });

    if (hasHydratedStorage) {
      return;
    }

    const loadTask = (async () => {
      const cfg = untracked(() => configSig());
      const loaded = await persistence.load(cfg);
      if (disposed || !untracked(() => enabledSig()) || lifecycleToken !== myToken) {
        return;
      }

      hasHydratedStorage = true;

      if (loaded.error) {
        storageErrorSig.set(loaded.error);
        emitNotice("storage-error", "error", loaded.error);
        return;
      }

      if (!loaded.state) {
        storageErrorSig.set(null);
        return;
      }

      const persisted = loaded.state;
      const restoredQueues = restorePersistedQueues(persisted.queues);
      const reconciledHistory = reconcileRestoredHistory(persisted.history, restoredQueues);

      batch(() => {
        storageErrorSig.set(null);
        pinnedSig.set(persisted.pinned);
        heightModeSig.set(persisted.heightMode);
        manualHeightSig.set(clampManualHeight(persisted.manualHeight, cfg));

        // Merge restored drafts without clobbering anything typed while storage loaded.
        const currentDrafts = untracked(() => draftsSig());
        const mergedDrafts: Record<TargetKey, DraftRecord> = { ...currentDrafts };
        for (const [key, rec] of Object.entries(persisted.drafts)) {
          if (!mergedDrafts[key]) {
            mergedDrafts[key] = {
              targetKey: rec.targetKey,
              paneId: rec.paneId,
              text: rec.text,
              updatedAt: rec.updatedAt,
            };
          }
        }
        draftsSig.set(mergedDrafts);

        // Merge restored queues (every restored item is paused + requiresConfirmation: true).
        const currentQueues = untracked(() => queuesSig());
        const mergedQueues: Record<TargetKey, readonly QueueItem[]> = { ...currentQueues };
        for (const [key, items] of Object.entries(restoredQueues)) {
          if (mergedQueues[key]?.length) {
            mergedQueues[key] = [...items, ...mergedQueues[key]];
          } else {
            mergedQueues[key] = items;
          }
        }
        queuesSig.set(mergedQueues);

        // Merge restored history honoring `historyKeepAfterQuit`.
        if (cfg.historyKeepAfterQuit) {
          const currentHistory = untracked(() => historyEntriesSig());
          const combined = [...currentHistory, ...reconciledHistory];
          const dedupedById: HistoryEntry[] = [];
          const seenIds = new Set<string>();
          for (const entry of combined) {
            if (seenIds.has(entry.id)) continue;
            seenIds.add(entry.id);
            dedupedById.push(entry);
          }
          historyEntriesSig.set(pruneHistoryEntries(dedupedById, cfg, getNow()));
        }
      });

      // If `historyKeepAfterQuit` is disabled on launch, clean up any previously saved history.
      if (!cfg.historyKeepAfterQuit && persisted.history.length > 0) {
        schedulePersist();
      }
    })();

    activeEnablePromise = loadTask;
    try {
      await loadTask;
    } finally {
      if (activeEnablePromise === loadTask) {
        activeEnablePromise = null;
      }
    }
  }

  function teardown(isDispose: boolean): void {
    ++lifecycleToken;
    cancelAllAutoDeliveryTimers();

    if (unsubPane) {
      unsubPane();
      unsubPane = null;
    }
    if (unsubAgent) {
      unsubAgent();
      unsubAgent = null;
    }

    inFlightByTarget.clear();
    deferredPasswordEvents.clear();
    previousPanesById.clear();
    wasPasswordLockedByPane.clear();
    previousFocusedPane = null;
    agentGate.clear();
    activeEnablePromise = null;

    // Flush any pending persistence cleanly (cancels debounce timer immediately).
    if (persistence.hasPendingSave()) {
      void persistence.flush();
    } else {
      persistence.cancelPending();
    }

    const wasFocused = untracked(() => focusedSig());

    batch(() => {
      // The write may already have reached the PTY. Never retry an
      // unacknowledged submission when the user enables the extension again.
      const currentQueues = untracked(() => queuesSig());
      let restoredDispatching = false;
      const cleanedQueues: Record<TargetKey, readonly QueueItem[]> = {};
      for (const [key, items] of Object.entries(currentQueues)) {
        cleanedQueues[key] = items.map((it) => {
          if (it.status === "dispatching") {
            restoredDispatching = true;
            return { ...it, status: "paused" as const, requiresConfirmation: true, blockReason: "post-restart-unconfirmed" as const };
          }
          return it;
        });
      }
      if (restoredDispatching) {
        queuesSig.set(cleanedQueues);
      }

      if (isDispose) {
        disposed = true;
      }

      enabledSig.set(false);
      visibleSig.set(false);
      focusedSig.set(false);
      queueExpandedSig.set(false);
      historyOpenSig.set(false);
      dispatchingTargetKeySig.set(null);
      editingQueueItemIdSig.set(null);
      editingTargetKeySig.set(null);
      editingDraftSig.set("");
      explicitTargetPaneIdSig.set(null);
      resetArrowNav();
    });

    if (wasFocused) {
      host.onFocusChange?.(false);
    }
  }

  function disable(): void {
    if (disposed) return;
    configSig.set(normalizeConfig(untracked(() => configSig()), { enabled: false }));
    teardown(false);
  }

  function dispose(): void {
    if (disposed) return;
    teardown(true);
  }

  // -------------------------------------------------------------------------
  // Presentation & Focus
  // -------------------------------------------------------------------------

  function open(opts?: QuickInputOpenOptions): void {
    if (!untracked(() => enabledSig()) || disposed) return;
    if (opts?.paneId !== undefined) {
      if (host.getPane(opts.paneId)) {
        explicitTargetPaneIdSig.set(opts.paneId);
      }
    }
    paneVersionSig.update((v) => v + 1);
    visibleSig.set(true);
    if (opts?.focus !== false) {
      setFocusedInternal(true);
    }
  }

  function close(opts?: QuickInputCloseOptions): void {
    if (disposed) return;
    if (opts?.automatic === true && untracked(() => pinnedSig())) {
      // Global Pin keeps composer open across automatic post-send/enqueue/save closures.
      batch(() => {
        historyOpenSig.set(false);
        queueExpandedSig.set(false);
        resetArrowNav();
      });
      return;
    }

    const targetPane = untracked(() => activePane());
    const targetKey = untracked(() => activeTargetKey());

    batch(() => {
      if (untracked(() => editingQueueItemIdSig()) !== null) {
        editingQueueItemIdSig.set(null);
        editingTargetKeySig.set(null);
        editingDraftSig.set("");
      }
      if (opts?.preserveDraft === false && targetKey !== null) {
        const nextDrafts = { ...untracked(() => draftsSig()) };
        delete nextDrafts[targetKey];
        draftsSig.set(nextDrafts);
      }
      historyOpenSig.set(false);
      queueExpandedSig.set(false);
      resetArrowNav();
      visibleSig.set(false);
      explicitTargetPaneIdSig.set(null);
    });

    setFocusedInternal(false);

    if (opts?.restoreFocus !== false) {
      host.restoreTerminalFocus(targetPane?.paneId ?? null);
    }

    if (opts?.preserveDraft === false) {
      schedulePersist();
    }
  }

  function toggle(): void {
    if (!untracked(() => enabledSig()) || disposed) return;
    if (untracked(() => visibleSig())) {
      close({ restoreFocus: true, preserveDraft: true, automatic: false });
    } else {
      open({ focus: true });
    }
  }

  function setFocused(focused: boolean): void {
    setFocusedInternal(focused);
  }

  function setPinned(pinned: boolean): void {
    if (disposed) return;
    if (untracked(() => pinnedSig()) === pinned) return;
    pinnedSig.set(pinned);
    schedulePersist();
  }

  function togglePin(): void {
    setPinned(!untracked(() => pinnedSig()));
  }

  // -------------------------------------------------------------------------
  // Draft Editing
  // -------------------------------------------------------------------------

  function setDraftText(text: string): void {
    if (!untracked(() => enabledSig()) || disposed) return;

    if (untracked(() => editingQueueItemIdSig()) !== null) {
      batch(() => {
        editingDraftSig.set(text);
        historyOpenSig.set(false);
      });
      return;
    }

    const pane = untracked(() => activePane());
    const key = untracked(() => activeTargetKey());
    if (!pane || !key) return;

    const locked = isPanePasswordLocked(pane, host);
    if ((locked || pane.privateInput) && text.length > 0) {
      sensitiveTargetKeys.add(key);
    } else if (!locked && text.trim().length === 0) {
      sensitiveTargetKeys.delete(key);
    }

    batch(() => {
      resetArrowNav();
      historyOpenSig.set(false);

      const current = untracked(() => draftsSig());
      const next = { ...current };
      if (text.length === 0) {
        delete next[key];
      } else {
        next[key] = {
          targetKey: key,
          paneId: pane.paneId,
          text,
          updatedAt: getNow(),
        };
      }
      draftsSig.set(next);
    });

    schedulePersist();
  }

  function insertTextIntoDraft(text: string, range?: SelectionRange): string {
    const current = untracked(() => draftText());
    let next: string;
    if (range) {
      const start = Math.max(0, Math.min(current.length, range.start));
      const end = Math.max(start, Math.min(current.length, range.end));
      next = current.slice(0, start) + text + current.slice(end);
    } else {
      next = current + text;
    }
    setDraftText(next);
    return next;
  }

  // -------------------------------------------------------------------------
  // Manual Send & FIFO Queue Actions
  // -------------------------------------------------------------------------

  async function sendNow(): Promise<DeliveryResult> {
    if (!untracked(() => enabledSig()) || disposed) {
      return { ok: false, reason: "disabled", message: guardReasonMessage("disabled") };
    }
    if (untracked(() => editingQueueItemIdSig()) !== null) {
      emitNotice("delivery-blocked", "warning", guardReasonMessage("editing-queue-item"));
      return {
        ok: false,
        reason: "editing-queue-item",
        message: guardReasonMessage("editing-queue-item"),
      };
    }

    const pane = untracked(() => activePane());
    const targetKey = untracked(() => activeTargetKey());
    if (!pane || !targetKey) {
      emitNotice("delivery-blocked", "warning", guardReasonMessage("no-pane"));
      return { ok: false, reason: "no-pane", message: guardReasonMessage("no-pane") };
    }

    const cfg = untracked(() => configSig());
    const passwordLocked = isPanePasswordLocked(pane, host);
    const guard = evaluatePaneDeliveryGuard({
      enabled: true,
      disposed: false,
      pane,
      passwordLocked,
      deliveryInFlight: inFlightByTarget.has(targetKey),
      editingQueueItem: false,
    });
    if (!guard.canSendManual) {
      const reason = guard.primaryReason ?? "pane-disconnected";
      emitNotice(
        reason === "password-input" ? "password-locked" : "delivery-blocked",
        "warning",
        guardReasonMessage(reason),
      );
      return { ok: false, reason, message: guardReasonMessage(reason) };
    }

    const text = untracked(() => draftText());
    const payloadErr = validatePayload(text, cfg.maxPayloadBytes);
    if (payloadErr) {
      emitNotice(
        payloadErr === "empty-payload" ? "empty-input" : "delivery-blocked",
        "warning",
        guardReasonMessage(payloadErr),
      );
      return { ok: false, reason: payloadErr, message: guardReasonMessage(payloadErr) };
    }

    const targetReq: DeliveryTargetRequest = {
      paneId: pane.paneId,
      targetKey,
      location: pane.location,
      serverGeneration: pane.serverGeneration,
      contextGeneration: pane.contextGeneration,
    };
    const isMultiline = text.includes("\n");
    const options: DeliveryOptions = {
      useBracketedPaste: true,
      appendReturn: true,
      preEnterDelayMs: isMultiline ? cfg.multilinePreEnterDelayMs : cfg.preEnterDelayMs,
      source: "manual",
    };

    const myLifecycle = lifecycleToken;
    inFlightByTarget.set(targetKey, myLifecycle);
    dispatchingTargetKeySig.set(targetKey);

    let result: DeliveryResult;
    try {
      result = await host.deliverText(targetReq, text, options);
    } catch (err) {
      result = {
        ok: false,
        reason: "transport-error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (inFlightByTarget.get(targetKey) === myLifecycle) {
        inFlightByTarget.delete(targetKey);
      }
      if (myLifecycle === lifecycleToken && untracked(() => dispatchingTargetKeySig()) === targetKey) {
        dispatchingTargetKeySig.set(null);
      }
    }

    if (disposed || !untracked(() => enabledSig()) || lifecycleToken !== myLifecycle) {
      return {
        ok: false,
        reason: "aborted",
        message: "Quick Input was disabled or disposed during delivery.",
      };
    }

    if (!result.ok) {
      // Keep the draft on failure. A password transition can precede
      // the next model update, even if the field was clear at submission.
      if (result.reason === "password-input") {
        sensitiveTargetKeys.add(targetKey);
        schedulePersist();
      }
      emitNotice(
        result.reason === "password-input" ? "password-locked" : "delivery-failed",
        result.reason === "password-input" ? "warning" : "error",
        result.message || "Failed to send message.",
      );
      return result;
    }

    const wasPasswordTaintedDraft = sensitiveTargetKeys.has(targetKey);
    const sensitive =
      wasPasswordTaintedDraft || (cfg.sensitivePersistenceFilter && isSensitiveContent(text));

    batch(() => {
      // Clear draft ONLY if unchanged since send started (preserves edits typed mid-flight).
      if (untracked(activeTargetKey) === targetKey && untracked(() => browsingTextSig()) === text) {
        resetArrowNav();
      }
      const currentDrafts = untracked(() => draftsSig());
      if (currentDrafts[targetKey]?.text === text) {
        const nextDrafts = { ...currentDrafts };
        delete nextDrafts[targetKey];
        draftsSig.set(nextDrafts);
        sensitiveTargetKeys.delete(targetKey);
      }

      const historyId = createId();
      if (wasPasswordTaintedDraft) {
        sensitiveHistoryIds.add(historyId);
      }
      recordHistoryEntry({
        id: historyId,
        text,
        pane,
        targetKey,
        status: "sent",
      });
    });

    agentGate.acknowledgePane(pane.paneId);
    if (host.getFocusedPane()?.paneId === pane.paneId && host.getPane(pane.paneId)?.contextGeneration === pane.contextGeneration)
      host.acknowledgeAgentState?.(pane.paneId);
    schedulePersist();

    if (sensitive) {
      emitNotice(
        "sensitive-not-persisted",
        "info",
        "Sensitive content detected; omitted from saved history.",
      );
    } else {
      emitNotice("sent", "success", "Sent message.");
    }

    if (
      untracked(() => activeTargetKey()) === targetKey &&
      untracked(() => editingQueueItemIdSig()) === null
    ) {
      close({ automatic: true, restoreFocus: true, preserveDraft: true });
    }

    return result;
  }

  function enqueue(): QueueItem | null {
    if (!untracked(() => enabledSig()) || disposed) return null;
    if (untracked(() => editingQueueItemIdSig()) !== null) return null;

    const pane = untracked(() => activePane());
    const targetKey = untracked(() => activeTargetKey());
    if (!pane || !targetKey) {
      emitNotice("delivery-blocked", "warning", guardReasonMessage("no-pane"));
      return null;
    }

    const cfg = untracked(() => configSig());
    const passwordLocked = isPanePasswordLocked(pane, host);
    const guard = evaluatePaneDeliveryGuard({
      enabled: true,
      disposed: false,
      pane,
      passwordLocked,
      editingQueueItem: false,
    });
    if (!guard.canEnqueue) {
      const reason = guard.primaryReason ?? "pane-disconnected";
      emitNotice("delivery-blocked", "warning", guardReasonMessage(reason));
      return null;
    }

    const text = untracked(() => draftText());
    const payloadErr = validatePayload(text, cfg.maxPayloadBytes);
    if (payloadErr) {
      emitNotice(
        payloadErr === "empty-payload" ? "empty-input" : "delivery-blocked",
        "warning",
        guardReasonMessage(payloadErr),
      );
      return null;
    }

    const now = getNow();
    const identity = resolveTargetIdentity(pane);
    const isPaused = untracked(() => pausedTargetsSig()).has(targetKey);
    const item: QueueItem = {
      id: createId(),
      text,
      targetKey,
      boundTarget: identity,
      boundAgentId: pane.agentSession?.agentId ?? null,
      boundAgentEpoch: pane.agentSession?.agentEpoch ?? null,
      boundServerGeneration: pane.serverGeneration,
      boundContextGeneration: pane.contextGeneration,
      status: isPaused ? "paused" : "queued",
      requiresConfirmation: false,
      blockReason: null,
      createdAt: now,
      updatedAt: now,
    };

    const passwordTainted = passwordLocked || pane.privateInput || sensitiveTargetKeys.has(targetKey);
    const sensitive =
      passwordTainted || (cfg.sensitivePersistenceFilter && isSensitiveContent(text));
    if (passwordTainted) {
      sensitiveQueueItemIds.add(item.id);
      sensitiveHistoryIds.add(item.id);
    }
    let queueLen = 0;

    batch(() => {
      updateQueueForTarget(targetKey, (items) => {
        const next = [...items, item];
        queueLen = next.length;
        return next;
      });

      resetArrowNav();
      const nextDrafts = { ...untracked(() => draftsSig()) };
      delete nextDrafts[targetKey];
      draftsSig.set(nextDrafts);
      sensitiveTargetKeys.delete(targetKey);

      recordHistoryEntry({
        id: item.id,
        text,
        pane,
        targetKey,
        status: "queued",
        createdAt: now,
      });
    });

    schedulePersist();

    if (sensitive) {
      emitNotice(
        "sensitive-not-persisted",
        "info",
        "Queued message contains sensitive content and will not be persisted.",
      );
    } else {
      emitNotice("queued", "info", `Queued message ${queueLen}.`);
    }

    close({ automatic: true, restoreFocus: true, preserveDraft: true });
    return item;
  }

  function cancelQueueItem(id: string): boolean {
    if (disposed) return false;
    const found = locateQueueItem(id);
    if (!found) return false;
    if (found.item.status === "dispatching") return false;

    if (sensitiveQueueItemIds.has(id)) {
      sensitiveQueueItemIds.delete(id);
      sensitiveHistoryIds.add(id);
    }
    batch(() => {
      if (untracked(() => editingQueueItemIdSig()) === id) {
        editingQueueItemIdSig.set(null);
        editingTargetKeySig.set(null);
        editingDraftSig.set("");
      }
      updateQueueForTarget(found.targetKey, (items) => items.filter((it) => it.id !== id));
      if (
        (untracked(() => queuesSig())[found.targetKey]?.length ?? 0) === 0 &&
        untracked(() => activeTargetKey()) === found.targetKey
      ) {
        queueExpandedSig.set(false);
      }
      updateHistoryStatus(id, "cancelled");
    });

    schedulePersist();
    emitNotice("queue-cancelled", "info", "Cancelled queued message.");
    return true;
  }

  function startEditQueueItem(id: string): boolean {
    if (!untracked(() => enabledSig()) || disposed) return false;
    const found = locateQueueItem(id);
    if (!found) return false;
    if (found.item.status === "dispatching" || inFlightByTarget.has(found.targetKey)) {
      return false;
    }

    batch(() => {
      if (untracked(() => activeTargetKey()) !== found.targetKey) {
        if (host.getPane(found.item.boundTarget.paneId)) {
          explicitTargetPaneIdSig.set(found.item.boundTarget.paneId);
        }
      }
      editingQueueItemIdSig.set(id);
      editingTargetKeySig.set(found.targetKey);
      editingDraftSig.set(found.item.text);
      queueExpandedSig.set(false);
      historyOpenSig.set(false);
      resetArrowNav();
      visibleSig.set(true);
    });

    setFocusedInternal(true);
    return true;
  }

  function saveEditQueueItem(opts?: { readonly moveToEnd?: boolean }): boolean {
    if (!untracked(() => enabledSig()) || disposed) return false;
    const editId = untracked(() => editingQueueItemIdSig());
    const editKey = untracked(() => editingTargetKeySig());
    if (!editId || !editKey) return false;

    const nextText = untracked(() => editingDraftSig());
    const payloadErr = validatePayload(nextText, untracked(() => configSig()).maxPayloadBytes);
    if (payloadErr) {
      emitNotice(
        payloadErr === "empty-payload" ? "empty-input" : "delivery-blocked",
        "warning",
        guardReasonMessage(payloadErr),
      );
      return false;
    }

    const list = untracked(() => queuesSig())[editKey];
    if (!list) return false;
    const index = list.findIndex((it) => it.id === editId);
    if (index < 0 || list[index].status === "dispatching") return false;

    const now = getNow();
    const editPane = host.getPane(list[index].boundTarget.paneId);
    if (isPanePasswordLocked(editPane, host) || editPane?.privateInput) {
      sensitiveQueueItemIds.add(editId);
      sensitiveHistoryIds.add(editId);
    }
    const updatedItem: QueueItem = {
      ...list[index],
      text: nextText,
      updatedAt: now,
    };

    batch(() => {
      updateQueueForTarget(editKey, (items) => {
        if (opts?.moveToEnd) {
          const without = items.filter((it) => it.id !== editId);
          return [...without, updatedItem];
        }
        return items.map((it) => (it.id === editId ? updatedItem : it));
      });
      updateHistoryStatus(editId, "queued", nextText);
      editingQueueItemIdSig.set(null);
      editingTargetKeySig.set(null);
      editingDraftSig.set("");
    });

    schedulePersist();
    emitNotice(
      opts?.moveToEnd ? "queue-moved" : "queue-updated",
      "info",
      opts?.moveToEnd ? "Saved and moved queued message to end." : "Updated queued message.",
    );
    close({ automatic: true, restoreFocus: true, preserveDraft: true });
    return true;
  }

  function cancelEditQueueItem(): void {
    if (untracked(() => editingQueueItemIdSig()) === null) return;
    batch(() => {
      editingQueueItemIdSig.set(null);
      editingTargetKeySig.set(null);
      editingDraftSig.set("");
    });
  }

  function reorderTargetQueue(targetKey: TargetKey, fromIndex: number, toIndex: number): boolean {
    if (disposed) return false;
    const list = untracked(() => queuesSig())[targetKey];
    if (!list || list.length < 2) return false;
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= list.length ||
      toIndex >= list.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    // Block reordering any item that is currently dispatching or displacing a dispatching head.
    if (list[fromIndex].status === "dispatching" || list[toIndex].status === "dispatching") {
      return false;
    }
    if (toIndex === 0 && list[0].status === "dispatching") {
      return false;
    }

    const next = [...list];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    updateQueueForTarget(targetKey, () => next);
    schedulePersist();
    emitNotice("queue-moved", "info", "Reordered queue.");
    return true;
  }

  function reorderQueueItem(fromIndex: number, toIndex: number): boolean {
    const key = untracked(() => activeTargetKey());
    if (!key) return false;
    return reorderTargetQueue(key, fromIndex, toIndex);
  }

  function moveQueueItem(id: string, direction: QueueMoveDirection): boolean {
    const found = locateQueueItem(id);
    if (!found) return false;
    const list = untracked(() => queuesSig())[found.targetKey];
    if (!list) return false;

    let toIndex = found.index;
    switch (direction) {
      case "up":
        toIndex = found.index - 1;
        break;
      case "down":
        toIndex = found.index + 1;
        break;
      case "top":
        toIndex = 0;
        break;
      case "bottom":
        toIndex = list.length - 1;
        break;
    }
    return reorderTargetQueue(found.targetKey, found.index, toIndex);
  }

  async function sendQueuedItemNow(id: string): Promise<DeliveryResult> {
    if (!untracked(() => enabledSig()) || disposed) {
      return { ok: false, reason: "disabled", message: guardReasonMessage("disabled") };
    }
    const found = locateQueueItem(id);
    if (!found) {
      return { ok: false, reason: "empty-payload", message: "Queued item not found." };
    }

    const pane = host.getPane(found.item.boundTarget.paneId);
    if (found.targetKey !== untracked(activeTargetKey) || host.getFocusedPane()?.paneId !== pane?.paneId) {
      return { ok: false, reason: "target-mismatch", message: guardReasonMessage("target-mismatch") };
    }
    const passwordLocked = isPanePasswordLocked(pane, host);
    const check = verifyQueueItemDelivery({
      enabled: untracked(() => enabledSig()),
      disposed,
      item: found.item,
      pane,
      passwordLocked,
      mode: "manual",
      deliveryInFlight: inFlightByTarget.has(found.targetKey),
      editingQueueItemId: untracked(() => editingQueueItemIdSig()),
    });

    if (!check.ok) {
      const reason = check.reason ?? "pane-disconnected";
      if (reason === "generation-mismatch") {
        pauseTargetQueueForReverification(found.targetKey, "generation-mismatch");
        emitNotice("reconnect-requires-confirmation", "warning", guardReasonMessage(reason));
      } else {
        emitNotice(
          reason === "password-input" ? "password-locked" : "delivery-blocked",
          "warning",
          guardReasonMessage(reason),
        );
      }
      return { ok: false, reason, message: guardReasonMessage(reason) };
    }

    return deliverQueueItem(found.targetKey, found.item, pane!, "queue-manual");
  }

  function pauseQueue(targetKey?: TargetKey): void {
    if (disposed) return;
    const key = targetKey ?? untracked(() => activeTargetKey());
    if (!key) return;
    cancelAutoDeliveryTimer(key);
    batch(() => {
      const nextPaused = new Set(untracked(() => pausedTargetsSig()));
      nextPaused.add(key);
      pausedTargetsSig.set(nextPaused);
      updateQueueForTarget(key, (items) =>
        items.map((it) =>
          it.status === "queued" ? { ...it, status: "paused", updatedAt: getNow() } : it,
        ),
      );
    });
    emitNotice("queue-paused", "info", "Queue paused.");
  }

  function resumeQueue(targetKey?: TargetKey): void {
    if (disposed) return;
    const key = targetKey ?? untracked(() => activeTargetKey());
    if (!key) return;

    const items = untracked(() => queuesSig())[key] ?? [];
    const hasUnconfirmed = items.some((it) => it.requiresConfirmation);

    batch(() => {
      const nextPaused = new Set(untracked(() => pausedTargetsSig()));
      nextPaused.delete(key);
      pausedTargetsSig.set(nextPaused);

      // NEVER clear `requiresConfirmation` via plain `resumeQueue` — require explicit confirmation.
      updateQueueForTarget(key, (list) =>
        list.map((it) =>
          it.status === "paused" && !it.requiresConfirmation
            ? { ...it, status: "queued", blockReason: null, updatedAt: getNow() }
            : it,
        ),
      );
    });

    if (hasUnconfirmed) {
      emitNotice(
        "reconnect-requires-confirmation",
        "warning",
        "Unconfirmed queue items still require explicit confirmation.",
      );
    } else {
      emitNotice("queue-resumed", "info", "Queue resumed.");
    }
  }

  function confirmRestoredQueue(targetKey?: TargetKey): void {
    if (disposed) return;
    const key = targetKey ?? untracked(() => activeTargetKey());
    if (!key) return;

    const items = untracked(() => queuesSig())[key];
    if (!items || items.length === 0) return;

    // Locate the matching live Ready pane for this targetKey.
    const candidatePane =
      host.listPanes().find((p) => paneKey(p) === key) ?? null;

    if (
      !candidatePane || host.getFocusedPane()?.paneId !== candidatePane.paneId ||
      isPanePasswordLocked(candidatePane, host) ||
      items.some(it => it.boundTarget.paneId !== candidatePane.paneId || !samePaneLocation(it.boundTarget.location, candidatePane.location)) ||
      candidatePane.exited !== null ||
      candidatePane.readonly === true ||
      candidatePane.serverStatus !== "connected" ||
      candidatePane.connectionState !== "Ready" ||
      !isConfirmedLocation(candidatePane.location)
    ) {
      emitNotice(
        "delivery-blocked",
        "warning",
        "Cannot confirm queue until target pane is connected and ready.",
      );
      return;
    }

    const identity = resolveTargetIdentity(candidatePane);
    const now = getNow();

    batch(() => {
      const nextPaused = new Set(untracked(() => pausedTargetsSig()));
      nextPaused.delete(key);
      pausedTargetsSig.set(nextPaused);

      updateQueueForTarget(key, (list) =>
        list.map((it) => {
          if (it.status === "dispatching") return it;
          return {
            ...it,
            boundTarget: identity,
            boundServerGeneration: candidatePane.serverGeneration,
            boundContextGeneration: candidatePane.contextGeneration,
            boundAgentId: candidatePane.agentSession?.agentId ?? null,
            boundAgentEpoch: candidatePane.agentSession?.agentEpoch ?? null,
            status: "queued",
            requiresConfirmation: false,
            blockReason: null,
            updatedAt: now,
          };
        }),
      );
    });

    schedulePersist();
    emitNotice("queue-confirmed", "success", "Queue confirmed and ready.");
  }

  function setQueueExpanded(expanded: boolean): void {
    if (disposed) return;
    if (expanded && untracked(() => activeQueue()).length === 0) {
      queueExpandedSig.set(false);
      return;
    }
    if (expanded) historyOpenSig.set(false);
    queueExpandedSig.set(expanded);
  }

  function toggleQueueExpanded(): void {
    setQueueExpanded(!untracked(() => queueExpandedSig()));
  }

  // -------------------------------------------------------------------------
  // History Picker & Inline Arrow Navigation
  // -------------------------------------------------------------------------

  function openHistory(): void {
    if (!untracked(() => enabledSig()) || disposed) return;
    if (untracked(() => editingQueueItemIdSig()) !== null) return;
    const now = getNow();
    batch(() => {
      historyEntriesSig.set(
        pruneHistoryEntries(untracked(() => historyEntriesSig()), untracked(() => configSig()), now),
      );
      queueExpandedSig.set(false);
      visibleSig.set(true);
      historyOpenSig.set(true);
      setFocusedInternal(true);
      const len = untracked(() => historyResults()).length;
      if (len === 0) historyCursorSig.set(0);
      else historyCursorSig.set(Math.max(0, Math.min(len - 1, untracked(() => historyCursorSig()))));
    });
  }

  function closeHistory(): void {
    if (historyOpenSig() && visibleSig()) setFocusedInternal(true);
    historyOpenSig.set(false);
  }

  function toggleHistory(): void {
    if (!untracked(() => enabledSig()) || disposed) return;
    if (untracked(() => editingQueueItemIdSig()) !== null) return;
    if (untracked(() => historyOpenSig())) closeHistory();
    else openHistory();
  }

  function setHistoryQuery(query: string): void {
    if (disposed) return;
    batch(() => {
      historyQuerySig.set(query);
      historyCursorSig.set(0);
    });
  }

  function setHistoryInsertionMode(mode: QuickInputHistoryInsertionMode): void {
    if (disposed) return;
    batch(() => {
      historyInsertionModeSig.set(mode);
      configSig.set(normalizeConfig(untracked(() => configSig()), { historyInsertionMode: mode }));
    });
  }

  function setHistoryScope(scope: QuickInputHistoryScope): void {
    if (disposed) return;
    batch(() => {
      historyScopeSig.set(scope);
      configSig.set(normalizeConfig(untracked(() => configSig()), { historyScope: scope }));
      historyCursorSig.set(0);
    });
  }

  function cycleHistoryScope(): void {
    const current = untracked(() => historyScopeSig());
    const next: QuickInputHistoryScope =
      current === "pane" ? "tab" : current === "tab" ? "global" : "pane";
    setHistoryScope(next);
  }

  function setHistoryShareByDirectory(share: boolean): void {
    if (disposed) return;
    batch(() => {
      historyShareByDirectorySig.set(share);
      configSig.set(normalizeConfig(untracked(() => configSig()), { shareByDirectory: share }));
      historyCursorSig.set(0);
    });
  }

  function navigateHistoryPicker(delta: number): void {
    const len = untracked(() => historyResults()).length;
    if (len === 0) {
      historyCursorSig.set(0);
      return;
    }
    const current = untracked(() => historyCursor());
    historyCursorSig.set(Math.max(0, Math.min(len - 1, current + delta)));
  }

  function setHistoryCursor(index: number): void {
    const len = untracked(() => historyResults()).length;
    if (len === 0) {
      historyCursorSig.set(0);
      return;
    }
    historyCursorSig.set(Math.max(0, Math.min(len - 1, Math.trunc(index))));
  }

  function applyHistoryEntry(entryId: string, mode?: QuickInputHistoryInsertionMode): boolean {
    if (!untracked(() => enabledSig()) || disposed) return false;
    if (untracked(() => editingQueueItemIdSig()) !== null) return false;

    const entry = untracked(() => historyEntriesSig()).find((e) => e.id === entryId);
    if (!entry) return false;

    const effectiveMode = mode ?? untracked(() => historyInsertionModeSig());
    const currentDraft = untracked(() => draftText());
    let nextText: string;
    if (effectiveMode === "replace" || currentDraft.length === 0) {
      nextText = entry.text;
    } else if (currentDraft.endsWith("\n")) {
      nextText = currentDraft + entry.text;
    } else {
      nextText = `${currentDraft}\n${entry.text}`;
    }

    setDraftText(nextText);
    closeHistory();
    setFocusedInternal(true);
    return true;
  }

  function browseHistoryArrow(
    direction: HistoryArrowDirection,
    currentDraft: string,
    opts?: HistoryBrowseOptions,
  ): HistoryArrowResult {
    if (!untracked(() => enabledSig()) || disposed) return { action: "unhandled" };
    if (untracked(() => editingQueueItemIdSig()) !== null) return { action: "unhandled" };
    if (opts?.selection && opts.selection.start !== opts.selection.end) {
      return { action: "unhandled" };
    }

    const visibleEntries = computeVisibleHistoryEntries(
      untracked(() => historyEntriesSig()),
      untracked(() => activePane()),
      untracked(() => historyScopeSig()),
      untracked(() => historyShareByDirectorySig()),
      untracked(() => configSig()),
      getNow(),
    );
    const liveTexts = visibleEntries.map((e) => e.text);

    // If an active snapshot was invalidated by clear/expiry/scope change, restore latest draft.
    if (arrowNav.snapshot !== null && arrowNav.index !== null) {
      const liveSet = new Set(liveTexts);
      const stillValid =
        liveTexts.length > 0 && arrowNav.snapshot.every((entryText) => liveSet.has(entryText));
      if (!stillValid) {
        const saved = arrowNav.latestDraft ?? { text: currentDraft };
        resetArrowNav();
        return {
          action: "restore",
          text: saved.text,
          selection: saved.selection ?? { start: saved.text.length, end: saved.text.length },
        };
      }
    }

    const stepInDirection = (): HistoryArrowResult => {
      const snapshot = arrowNav.snapshot ?? liveTexts;
      if (snapshot.length === 0) return { action: "unhandled" };

      if (direction === "older") {
        const nextIndex =
          arrowNav.index === null ? 0 : Math.min(snapshot.length - 1, arrowNav.index + 1);
        if (arrowNav.index !== null && nextIndex === arrowNav.index) {
          return { action: "consumed" };
        }
        arrowNav.index = nextIndex;
        const recalled = snapshot[nextIndex];
        browsingTextSig.set(recalled);
        return {
          action: "restore",
          text: recalled,
          selection: { start: recalled.length, end: recalled.length },
        };
      }

      // direction === "newer"
      if (arrowNav.index === null) {
        return { action: "unhandled" };
      }
      if (arrowNav.index === 0) {
        const saved = arrowNav.latestDraft ?? { text: "" };
        resetArrowNav();
        return {
          action: "restore",
          text: saved.text,
          selection: saved.selection ?? { start: saved.text.length, end: saved.text.length },
        };
      }
      arrowNav.index -= 1;
      const recalled = snapshot[arrowNav.index];
      browsingTextSig.set(recalled);
      return {
        action: "restore",
        text: recalled,
        selection: { start: recalled.length, end: recalled.length },
      };
    };

    if (arrowNav.isContinuous) {
      return stepInDirection();
    }

    const atBoundary = opts?.atBoundary ?? true;
    if (!atBoundary) {
      arrowNav.armedDirection = null;
      return { action: "unhandled" };
    }

    if (direction === "newer" && arrowNav.index === null) {
      arrowNav.armedDirection = null;
      return { action: "unhandled" };
    }

    if (direction === "older" && arrowNav.index === null && liveTexts.length === 0) {
      arrowNav.armedDirection = null;
      return { action: "unhandled" };
    }

    // Key repeat cannot satisfy initial two-press entry confirmation.
    if (opts?.isRepeat) {
      return { action: "consumed" };
    }

    if (arrowNav.armedDirection !== direction) {
      arrowNav.armedDirection = direction;
      return { action: "consumed" };
    }

    // Second distinct press in the same direction enters continuous browsing.
    if (arrowNav.latestDraft === null) {
      arrowNav.latestDraft = {
        text: currentDraft,
        selection: opts?.selection ? { ...opts.selection } : undefined,
      };
    }
    if (arrowNav.snapshot === null) {
      arrowNav.snapshot = [...liveTexts];
    }
    arrowNav.armedDirection = null;
    arrowNav.isContinuous = true;
    return stepInDirection();
  }

  function notifyCaretMoved(): void {
    // Rearm boundary confirmation without losing the stashed draft or current browse index.
    arrowNav.armedDirection = null;
    arrowNav.isContinuous = false;
  }

  function deleteHistoryEntry(id: string): boolean {
    if (disposed) return false;
    const existing = untracked(() => historyEntriesSig());
    const next = existing.filter((e) => e.id !== id);
    if (next.length === existing.length) return false;
    sensitiveHistoryIds.delete(id);
    historyEntriesSig.set(next);
    schedulePersist();
    return true;
  }

  function clearHistory(): void {
    if (disposed) return;
    sensitiveHistoryIds.clear();
    batch(() => {
      historyEntriesSig.set([]);
      historyCursorSig.set(0);
    });
    schedulePersist();
    emitNotice("history-cleared", "info", "Cleared Quick Input history.");
  }

  // -------------------------------------------------------------------------
  // Layout Height, Config, Persistence & Command Descriptors
  // -------------------------------------------------------------------------

  function setManualHeight(px: number): void {
    if (disposed) return;
    const clamped = clampManualHeight(px, untracked(() => configSig()));
    batch(() => {
      heightModeSig.set("manual");
      manualHeightSig.set(clamped);
    });
    schedulePersist();
  }

  function resetAutoHeight(): void {
    if (disposed) return;
    if (untracked(() => heightModeSig()) === "auto") return;
    heightModeSig.set("auto");
    schedulePersist();
  }

  function setAutoDeliveryEnabled(enabled: boolean): void {
    if (disposed) return;
    configSig.set(normalizeConfig(untracked(() => configSig()), { autoDeliveryEnabled: enabled }));
    if (!enabled) {
      cancelAllAutoDeliveryTimers();
    }
  }

  function dismissNotice(): void {
    if (disposed) return;
    noticeSig.set(null);
  }

  function updateConfig(patch: Partial<QuickInputConfig>): void {
    if (disposed) return;
    const prev = untracked(() => configSig());
    const next = normalizeConfig(prev, patch);

    batch(() => {
      configSig.set(next);
      if (patch.historyScope !== undefined) historyScopeSig.set(next.historyScope);
      if (patch.shareByDirectory !== undefined) {
        historyShareByDirectorySig.set(next.shareByDirectory);
      }
      if (patch.historyInsertionMode !== undefined) {
        historyInsertionModeSig.set(next.historyInsertionMode);
      }
      manualHeightSig.set(clampManualHeight(untracked(() => manualHeightSig()), next));

      if (
        patch.historyRetentionDays !== undefined ||
        patch.maxHistoryEntriesPerPane !== undefined ||
        patch.maxHistoryEntriesTotal !== undefined ||
        patch.maxHistoryTotalBytes !== undefined ||
        patch.maxPayloadBytes !== undefined
      ) {
        historyEntriesSig.set(
          pruneHistoryEntries(untracked(() => historyEntriesSig()), next, getNow()),
        );
      }
    });

    if (patch.autoDeliveryEnabled === false) {
      cancelAllAutoDeliveryTimers();
    }

    if (patch.enabled === false && untracked(() => enabledSig())) {
      disable();
      return;
    }
    if (patch.enabled === true && !untracked(() => enabledSig())) {
      void enable();
    }

    if (
      patch.historyKeepAfterQuit !== undefined ||
      patch.historyRetentionDays !== undefined ||
      patch.sensitivePersistenceFilter !== undefined
    ) {
      schedulePersist();
    }
  }

  async function flushPersistence(): Promise<void> {
    await persistence.flush();
  }

  function getCommandDescriptors(): readonly QuickInputCommandDescriptor[] {
    const cfg = untracked(() => configSig());
    const toggleKeys = shortcutToPlatformKeys(cfg.toggleShortcut);
    const historyKeys = shortcutToPlatformKeys(cfg.historyShortcut);
    const enqueueKeys = shortcutToPlatformKeys(cfg.enqueueShortcut);

    return [
      {
        id: "quickInput.toggle",
        title: "Toggle Quick Input",
        group: "Pane",
        mac: toggleKeys.mac,
        other: toggleKeys.other,
        palette: true,
        keywords: "composer prompt input multiline",
        enabled: () => enabledSig() && activePane() !== null,
        run: () => toggle(),
      },
      {
        id: "quickInput.history",
        title: "Quick Input History",
        group: "Pane",
        mac: historyKeys.mac,
        other: historyKeys.other,
        palette: true,
        keywords: "quick input prompt history recall",
        enabled: () => enabledSig() && editingQueueItemIdSig() === null && activePane() !== null,
        run: () => toggleHistory(),
      },
      {
        id: "quickInput.togglePin",
        title: "Toggle Pin Quick Input",
        group: "View",
        palette: true,
        keywords: "quick input pin keep open",
        enabled: () => enabledSig(),
        run: () => togglePin(),
      },
      {
        id: "quickInput.enqueue",
        title: "Queue Quick Input Message",
        group: "Pane",
        mac: enqueueKeys.mac,
        other: enqueueKeys.other,
        palette: true,
        keywords: "quick input queue fifo agent",
        enabled: () => enabledSig() && visibleSig() && guardState().canEnqueue,
        run: () => {
          enqueue();
        },
      },
      {
        id: "quickInput.send",
        title: "Send Quick Input Message",
        group: "Pane",
        palette: false,
        enabled: () => enabledSig() && visibleSig() && guardState().canSendManual,
        run: () => {
          void sendNow();
        },
      },
      {
        id: "quickInput.pauseQueue",
        title: "Pause Quick Input Queue",
        group: "Pane",
        palette: true,
        keywords: "quick input queue pause stop auto delivery",
        enabled: () => enabledSig() && activeQueue().length > 0,
        run: () => pauseQueue(),
      },
      {
        id: "quickInput.resumeQueue",
        title: "Resume Quick Input Queue",
        group: "Pane",
        palette: true,
        keywords: "quick input queue resume auto delivery",
        enabled: () => enabledSig() && activeQueue().length > 0,
        run: () => resumeQueue(),
      },
      {
        id: "quickInput.confirmQueue",
        title: "Confirm Restored Quick Input Queue",
        group: "Pane",
        palette: true,
        keywords: "quick input queue confirm restored reconnect",
        enabled: () => enabledSig() && guardState().needsConfirmation,
        run: () => confirmRestoredQueue(),
      },
    ];
  }

  return {
    enabled: enabledSig,
    visible: visibleSig,
    pinned: pinnedSig,
    focused: focusedSig,
    heightMode: heightModeSig,
    manualHeight: manualHeightSig,
    activePane,
    activeTargetKey,
    draftText,
    editingQueueItemId: editingQueueItemIdSig,
    activeQueue,
    allQueues: queuesSig,
    queueExpanded: queueExpandedSig,
    historyOpen: historyOpenSig,
    historyQuery: historyQuerySig,
    historyInsertionMode: historyInsertionModeSig,
    historyScope: historyScopeSig,
    historyShareByDirectory: historyShareByDirectorySig,
    historyResults,
    historyCursor,
    guardState,
    notice: noticeSig,
    autoDeliveryEnabled,
    dispatchingTargetKey: dispatchingTargetKeySig,
    storageError: storageErrorSig,
    config: configSig,

    enable,
    disable,
    dispose,

    open,
    close,
    toggle,
    setFocused,
    setPinned,
    togglePin,

    setDraftText,
    insertTextIntoDraft,

    sendNow,
    enqueue,
    cancelQueueItem,
    startEditQueueItem,
    saveEditQueueItem,
    cancelEditQueueItem,
    reorderQueueItem,
    moveQueueItem,
    sendQueuedItemNow,
    resumeQueue,
    pauseQueue,
    confirmRestoredQueue,
    setQueueExpanded,
    toggleQueueExpanded,

    openHistory,
    closeHistory,
    toggleHistory,
    setHistoryQuery,
    setHistoryInsertionMode,
    setHistoryScope,
    cycleHistoryScope,
    setHistoryShareByDirectory,
    navigateHistoryPicker,
    setHistoryCursor,
    applyHistoryEntry,
    browseHistoryArrow,
    notifyCaretMoved,
    deleteHistoryEntry,
    clearHistory,

    setManualHeight,
    resetAutoHeight,
    setAutoDeliveryEnabled,
    dismissNotice,
    updateConfig,
    flushPersistence,
    getCommandDescriptors,
  };
}
