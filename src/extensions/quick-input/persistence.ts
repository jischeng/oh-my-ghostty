// Schema-versioned, bounded, corruption-safe, sensitive-filtered persistence
// for OMG 1.x Quick Input over injectable `QuickInputStorage`.

import {
  DEFAULT_QUICK_INPUT_CONFIG,
  QUICK_INPUT_STORAGE_KEY,
  QUICK_INPUT_STORAGE_VERSION,
  type DraftRecord,
  type HistoryDeliveryStatus,
  type HistoryEntry,
  type HistoryLocation,
  type PaneLocation,
  type PersistedDraftRecord,
  type PersistedQueueItem,
  type PersistedQuickInputState,
  type QueueItem,
  type QuickInputConfig,
  type QuickInputHeightMode,
  type QuickInputStorage,
  type QuickInputTimerApi,
  type QuickInputTimerId,
  type TargetIdentity,
  type TargetKey,
} from "./types";
import {
  isSensitiveContent,
  isSshLocation,
  normalizeDirectoryPath,
  paneLocationKey,
  utf8ByteLength,
  validatePayload,
} from "./safety";

const MS_PER_DAY = 86_400_000;

/** Max JSON byte budget written to NSH Storage (leaves headroom below the 5 MB quota). */
export const MAX_PERSISTED_JSON_BYTES = 4 * 1024 * 1024;

/** Max raw archive bytes accepted during load before rejecting as corrupt/oversize. */
export const MAX_LOAD_JSON_BYTES = 50 * 1024 * 1024;

export function clampRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_QUICK_INPUT_CONFIG.historyRetentionDays;
  return Math.max(1, Math.min(365, Math.round(days)));
}

function clampHeight(px: number, config: QuickInputConfig): number {
  const minH = Math.max(40, config.minHeight);
  const maxH = Math.max(minH, config.maxManualHeight);
  if (!Number.isFinite(px)) return Math.max(minH, Math.min(maxH, config.defaultManualHeight));
  return Math.max(minH, Math.min(maxH, Math.round(px)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePaneLocation(value: unknown): PaneLocation | null {
  if (value === "Local" || value === "Unknown") return value;
  if (isRecord(value) && isRecord(value.Ssh)) {
    const host = value.Ssh.host;
    const session = value.Ssh.session;
    if (typeof host === "string" && typeof session === "string") {
      return { Ssh: { host, session } };
    }
  }
  return null;
}

function parseTargetIdentity(value: unknown): TargetIdentity | null {
  if (!isRecord(value)) return null;
  const location = parsePaneLocation(value.location);
  if (!location) return null;
  if (typeof value.paneId !== "number" || !Number.isFinite(value.paneId)) return null;
  if (typeof value.cwd !== "string") return null;
  if (typeof value.serverGeneration !== "number" || !Number.isFinite(value.serverGeneration)) {
    return null;
  }
  if (typeof value.contextGeneration !== "string") return null;
  const tabId =
    value.tabId === null || value.tabId === undefined
      ? null
      : typeof value.tabId === "number" && Number.isFinite(value.tabId)
        ? value.tabId
        : null;
  const sessionId =
    value.sessionId === null || value.sessionId === undefined
      ? null
      : typeof value.sessionId === "number" && Number.isFinite(value.sessionId)
        ? value.sessionId
        : null;
  const key =
    typeof value.key === "string" && value.key.length > 0
      ? value.key
      : paneLocationKey(location, value.paneId);
  return {
    key,
    paneId: value.paneId,
    tabId,
    sessionId,
    location,
    cwd: value.cwd,
    serverGeneration: value.serverGeneration,
    contextGeneration: value.contextGeneration,
  };
}

function parseHistoryLocation(value: unknown): HistoryLocation | null {
  if (!isRecord(value)) return null;
  if (value.kind !== "local" && value.kind !== "ssh") return null;
  if (typeof value.cwd !== "string") return null;
  const cwd = normalizeDirectoryPath(value.cwd);
  if (!cwd) return null;
  if (value.kind === "ssh") {
    const remoteHostKey =
      typeof value.remoteHostKey === "string" ? value.remoteHostKey.trim() : "";
    if (!remoteHostKey) return null;
    return { kind: "ssh", cwd, remoteHostKey };
  }
  return { kind: "local", cwd };
}

function parseHistoryStatus(value: unknown): HistoryDeliveryStatus {
  if (value === "queued" || value === "sent" || value === "cancelled" || value === "failed") {
    return value;
  }
  // Backward compatibility with legacy entries omitting delivery status.
  return "sent";
}

// ---------------------------------------------------------------------------
// History Bounds & Retention Pruning
// ---------------------------------------------------------------------------

export function pruneHistoryEntries(
  entries: readonly HistoryEntry[],
  config: Pick<
    QuickInputConfig,
    | "historyRetentionDays"
    | "maxHistoryEntriesPerPane"
    | "maxHistoryEntriesTotal"
    | "maxHistoryTotalBytes"
    | "maxPayloadBytes"
  >,
  now: number,
): HistoryEntry[] {
  const retentionDays = clampRetentionDays(config.historyRetentionDays);
  const cutoff = now - retentionDays * MS_PER_DAY;
  const maxPerPane = Math.max(1, Math.floor(config.maxHistoryEntriesPerPane));
  const maxTotal = Math.max(1, Math.floor(config.maxHistoryEntriesTotal));
  const maxBytes = Math.max(1024, Math.floor(config.maxHistoryTotalBytes));
  const maxPayload = Math.max(1, Math.floor(config.maxPayloadBytes));

  // Stable sort newest-first while preserving order for equal timestamps.
  const sorted = entries
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || b.entry.createdAt - a.entry.createdAt || a.idx - b.idx)
    .map((x) => x.entry);

  const kept: HistoryEntry[] = [];
  const perPaneCounts = new Map<TargetKey, number>();
  let totalBytes = 0;

  for (const entry of sorted) {
    if (kept.length >= maxTotal) break;
    if (!Number.isFinite(entry.createdAt) || !Number.isFinite(entry.updatedAt)) continue;
    if (entry.updatedAt <= cutoff || entry.updatedAt > now) continue;
    if (validatePayload(entry.text, maxPayload) !== null) continue;

    const bytes = utf8ByteLength(entry.text);
    if (totalBytes + bytes > maxBytes) continue;

    const paneCount = perPaneCounts.get(entry.targetKey) ?? 0;
    if (paneCount >= maxPerPane) continue;

    perPaneCounts.set(entry.targetKey, paneCount + 1);
    totalBytes += bytes;
    kept.push(entry);
  }

  return kept;
}

// ---------------------------------------------------------------------------
// Post-Restart Queue & History Restoration Safety
// ---------------------------------------------------------------------------

/**
 * Hydrates persisted queue items into live `QueueItem`s.
 * Post-restart safety invariant: EVERY restored item starts as
 * `status: "paused"`, `requiresConfirmation: true`, `blockReason: "post-restart-unconfirmed"`
 * and MUST NEVER auto-deliver until explicitly confirmed/sent by the user.
 */
export function restorePersistedQueues(
  persisted: Readonly<Record<TargetKey, readonly PersistedQueueItem[]>>,
): Record<TargetKey, QueueItem[]> {
  const restored: Record<TargetKey, QueueItem[]> = {};
  for (const [targetKey, items] of Object.entries(persisted)) {
    if (!items || items.length === 0) continue;
    restored[targetKey] = items.map((item) => ({
      id: item.id,
      text: item.text,
      targetKey: item.targetKey,
      boundTarget: item.boundTarget,
      boundAgentId: item.boundAgentId,
      boundAgentEpoch: item.boundAgentEpoch,
      boundServerGeneration: item.boundTarget.serverGeneration,
      boundContextGeneration: item.boundTarget.contextGeneration,
      status: "paused",
      requiresConfirmation: true,
      blockReason: "post-restart-unconfirmed",
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
  }
  return restored;
}

/**
 * Keeps restored history delivery statuses consistent with restored queues:
 * - `"queued"` entries whose ID is still present in `restoredQueues` stay `"queued"`.
 * - Orphaned `"queued"` entries no longer in any restored queue become `"cancelled"`.
 */
export function reconcileRestoredHistory(
  history: readonly HistoryEntry[],
  restoredQueues: Readonly<Record<TargetKey, readonly QueueItem[]>>,
): HistoryEntry[] {
  const activeQueueIds = new Set<string>();
  for (const items of Object.values(restoredQueues)) {
    for (const item of items) {
      activeQueueIds.add(item.id);
    }
  }
  return history.map((entry) => {
    if (entry.status === "queued" && !activeQueueIds.has(entry.id)) {
      return { ...entry, status: "cancelled" };
    }
    return entry;
  });
}

// ---------------------------------------------------------------------------
// Serialization (with Sensitive Filter & Size Enforcement)
// ---------------------------------------------------------------------------

export interface PersistSnapshotInput {
  readonly pinned: boolean;
  readonly heightMode: QuickInputHeightMode;
  readonly manualHeight: number;
  readonly drafts: Readonly<Record<TargetKey, DraftRecord>>;
  readonly queues: Readonly<Record<TargetKey, readonly QueueItem[]>>;
  readonly history: readonly HistoryEntry[];
  readonly editingDraftBackup?: {
    readonly targetKey: TargetKey;
    readonly paneId: number;
    readonly text: string;
    readonly updatedAt: number;
  } | null;
  readonly sensitiveTargetKeys?: ReadonlySet<TargetKey>;
  readonly sensitiveQueueItemIds?: ReadonlySet<string>;
  readonly sensitiveHistoryIds?: ReadonlySet<string>;
}

export interface BuildPersistedResult {
  readonly state: PersistedQuickInputState;
  readonly filteredSensitive: boolean;
  readonly serialized: string;
}

export function buildPersistedState(
  input: PersistSnapshotInput,
  config: QuickInputConfig,
  now: number,
): BuildPersistedResult {
  const filterSensitive = config.sensitivePersistenceFilter;
  let filteredSensitive = false;

  // 1. Drafts: preserve pre-edit draft when editing a queued item, skip whitespace-only,
  //    and suppress password-locked or sensitive-pattern drafts.
  const drafts: Record<TargetKey, PersistedDraftRecord> = {};
  const sourceDrafts: Record<TargetKey, DraftRecord> = { ...input.drafts };
  if (input.editingDraftBackup) {
    const b = input.editingDraftBackup;
    sourceDrafts[b.targetKey] = {
      targetKey: b.targetKey,
      paneId: b.paneId,
      text: b.text,
      updatedAt: b.updatedAt,
    };
  }
  for (const [key, draft] of Object.entries(sourceDrafts)) {
    if (validatePayload(draft.text, config.maxPayloadBytes) !== null) continue;
    if (input.sensitiveTargetKeys?.has(key)) {
      filteredSensitive = true;
      continue;
    }
    if (filterSensitive && isSensitiveContent(draft.text)) {
      filteredSensitive = true;
      continue;
    }
    drafts[key] = {
      targetKey: draft.targetKey,
      paneId: draft.paneId,
      text: draft.text,
      updatedAt: draft.updatedAt,
    };
  }

  // 2. Queues: persist pending/paused/blocked items, suppressing sensitive content.
  const queues: Record<TargetKey, PersistedQueueItem[]> = {};
  for (const [key, items] of Object.entries(input.queues)) {
    const keptItems: PersistedQueueItem[] = [];
    for (const item of items) {
      if (
        item.status !== "queued" &&
        item.status !== "paused" &&
        item.status !== "blocked" &&
        item.status !== "dispatching"
      ) {
        continue;
      }
      if (validatePayload(item.text, config.maxPayloadBytes) !== null) continue;
      if (input.sensitiveQueueItemIds?.has(item.id)) {
        filteredSensitive = true;
        continue;
      }
      if (filterSensitive && isSensitiveContent(item.text)) {
        filteredSensitive = true;
        continue;
      }
      keptItems.push({
        id: item.id,
        text: item.text,
        targetKey: item.targetKey,
        boundTarget: item.boundTarget,
        boundAgentId: item.boundAgentId,
        boundAgentEpoch: item.boundAgentEpoch,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }
    if (keptItems.length > 0) {
      queues[key] = keptItems;
    }
  }

  // 3. History: honor `historyKeepAfterQuit`, prune bounds/retention, and filter sensitive items.
  let persistedHistory: HistoryEntry[] = [];
  if (config.historyKeepAfterQuit) {
    const pruned = pruneHistoryEntries(input.history, config, now);
    for (const entry of pruned) {
      if (input.sensitiveHistoryIds?.has(entry.id)) {
        filteredSensitive = true;
        continue;
      }
      if (filterSensitive && (entry.redacted || isSensitiveContent(entry.text))) {
        filteredSensitive = true;
        continue;
      }
      persistedHistory.push(entry);
    }
  }

  let state: PersistedQuickInputState = {
    version: QUICK_INPUT_STORAGE_VERSION,
    savedAt: now,
    pinned: input.pinned,
    heightMode: input.heightMode,
    manualHeight: clampHeight(input.manualHeight, config),
    drafts,
    queues,
    history: persistedHistory,
  };

  let serialized = JSON.stringify(state);
  // Enforce NSH Storage size cap by trimming oldest history entries if needed.
  while (
    utf8ByteLength(serialized) > MAX_PERSISTED_JSON_BYTES &&
    persistedHistory.length > 0
  ) {
    const drop = Math.max(1, Math.ceil(persistedHistory.length * 0.25));
    persistedHistory = persistedHistory.slice(0, persistedHistory.length - drop);
    state = { ...state, history: persistedHistory };
    serialized = JSON.stringify(state);
  }

  return { state, filteredSensitive, serialized };
}

// ---------------------------------------------------------------------------
// Corruption-Safe Deserialization
// ---------------------------------------------------------------------------

export interface LoadPersistedResult {
  readonly state: PersistedQuickInputState | null;
  readonly error: string | null;
  readonly corrupted: boolean;
}

export function parsePersistedState(
  raw: string | null,
  config: QuickInputConfig,
  now: number,
): LoadPersistedResult {
  if (raw === null) {
    return { state: null, error: null, corrupted: false };
  }
  if (utf8ByteLength(raw) > MAX_LOAD_JSON_BYTES) {
    return {
      state: null,
      error: "Saved Quick Input state exceeds maximum allowed size.",
      corrupted: true,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      state: null,
      error: "Could not parse saved Quick Input state (corrupted JSON).",
      corrupted: true,
    };
  }

  if (!isRecord(parsed) || parsed.version !== QUICK_INPUT_STORAGE_VERSION) {
    return {
      state: null,
      error: "Unsupported or corrupted Quick Input state version.",
      corrupted: true,
    };
  }

  const pinned = typeof parsed.pinned === "boolean" ? parsed.pinned : false;
  const heightMode: QuickInputHeightMode =
    parsed.heightMode === "manual" ? "manual" : "auto";
  const manualHeight = clampHeight(
    typeof parsed.manualHeight === "number" ? parsed.manualHeight : config.defaultManualHeight,
    config,
  );
  const savedAt =
    typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : now;

  // Drafts
  const drafts: Record<TargetKey, PersistedDraftRecord> = {};
  if (isRecord(parsed.drafts)) {
    for (const [key, value] of Object.entries(parsed.drafts)) {
      if (!isRecord(value)) continue;
      if (typeof value.text !== "string") continue;
      if (validatePayload(value.text, config.maxPayloadBytes) !== null) continue;
      if (typeof value.paneId !== "number" || !Number.isFinite(value.paneId)) continue;
      const targetKey =
        typeof value.targetKey === "string" && value.targetKey.length > 0 ? value.targetKey : key;
      const updatedAt =
        typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
          ? value.updatedAt
          : savedAt;
      if (targetKey !== key || !/^(local|ssh):/.test(key) || isSensitiveContent(value.text)) continue;
      drafts[targetKey] = {
        targetKey,
        paneId: value.paneId,
        text: value.text,
        updatedAt,
      };
    }
  }

  // Queues
  const queues: Record<TargetKey, PersistedQueueItem[]> = {};
  const itemIds = new Set<string>();
  if (isRecord(parsed.queues)) {
    for (const [key, rawItems] of Object.entries(parsed.queues)) {
      if (!Array.isArray(rawItems)) continue;
      const validItems: PersistedQueueItem[] = [];
      for (const rawItem of rawItems) {
        if (!isRecord(rawItem)) continue;
        if (typeof rawItem.id !== "string" || !rawItem.id) continue;
        if (typeof rawItem.text !== "string") continue;
        if (validatePayload(rawItem.text, config.maxPayloadBytes) !== null) continue;
        const boundTarget = parseTargetIdentity(rawItem.boundTarget);
        if (!boundTarget) continue;
        const targetKey =
          typeof rawItem.targetKey === "string" && rawItem.targetKey.length > 0
            ? rawItem.targetKey
            : key;
        if (targetKey !== key || key !== boundTarget.key || itemIds.has(rawItem.id) ||
            isSensitiveContent(rawItem.text) || !/^(local|ssh):/.test(key)) continue;
        // A stored display key cannot override an incompatible route.
        if (key.startsWith("ssh:") !== isSshLocation(boundTarget.location) ||
            (isSshLocation(boundTarget.location) &&
              paneLocationKey(boundTarget.location, boundTarget.paneId) !== key)) continue;
        itemIds.add(rawItem.id);
        const boundAgentId =
          typeof rawItem.boundAgentId === "string" ? rawItem.boundAgentId : null;
        const boundAgentEpoch =
          typeof rawItem.boundAgentEpoch === "number" && Number.isFinite(rawItem.boundAgentEpoch)
            ? rawItem.boundAgentEpoch
            : null;
        const createdAt =
          typeof rawItem.createdAt === "number" && Number.isFinite(rawItem.createdAt)
            ? rawItem.createdAt
            : savedAt;
        const updatedAt =
          typeof rawItem.updatedAt === "number" && Number.isFinite(rawItem.updatedAt)
            ? rawItem.updatedAt
            : createdAt;
        validItems.push({
          id: rawItem.id,
          text: rawItem.text,
          targetKey,
          boundTarget,
          boundAgentId,
          boundAgentEpoch,
          createdAt,
          updatedAt,
        });
      }
      if (validItems.length > 0) {
        queues[key] = validItems;
      }
    }
  }

  // History
  const rawHistory: HistoryEntry[] = [];
  if (Array.isArray(parsed.history)) {
    for (const item of parsed.history) {
      if (!isRecord(item)) continue;
      if (typeof item.id !== "string" || !item.id) continue;
      if (typeof item.text !== "string") continue;
      if (typeof item.paneId !== "number" || !Number.isFinite(item.paneId)) continue;
      const targetKey =
        typeof item.targetKey === "string" && item.targetKey.length > 0
          ? item.targetKey
          : `local:${item.paneId}`;
      const tabId =
        typeof item.tabId === "number" && Number.isFinite(item.tabId) ? item.tabId : null;
      const cwd = typeof item.cwd === "string" ? item.cwd : "";
      const createdAt =
        typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
          ? item.createdAt
          : savedAt;
      const updatedAt =
        typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : createdAt;
      if (isSensitiveContent(item.text)) continue;
      rawHistory.push({
        id: item.id,
        text: item.text,
        targetKey,
        paneId: item.paneId,
        tabId,
        cwd,
        location: parseHistoryLocation(item.location),
        status: parseHistoryStatus(item.status),
        createdAt,
        updatedAt,
        redacted: item.redacted === true,
      });
    }
  }

  const prunedHistory = pruneHistoryEntries(rawHistory, config, now);

  return {
    state: {
      version: QUICK_INPUT_STORAGE_VERSION,
      savedAt,
      pinned,
      heightMode,
      manualHeight,
      drafts,
      queues,
      history: prunedHistory,
    },
    error: null,
    corrupted: false,
  };
}

// ---------------------------------------------------------------------------
// Debounced Persistence Coordinator
// ---------------------------------------------------------------------------

export interface QuickInputPersistenceDeps {
  readonly storage: QuickInputStorage;
  readonly now?: () => number;
  readonly timers?: QuickInputTimerApi;
  readonly storageKey?: string;
}

export interface SaveOutcome {
  readonly filteredSensitive: boolean;
  readonly error: string | null;
}

export interface QuickInputPersistenceManager {
  load(config: QuickInputConfig): Promise<LoadPersistedResult>;
  scheduleSave(
    getInput: () => PersistSnapshotInput,
    getConfig: () => QuickInputConfig,
    onComplete?: (outcome: SaveOutcome) => void,
  ): void;
  flush(): Promise<void>;
  clear(): Promise<void>;
  cancelPending(): void;
  hasPendingSave(): boolean;
}

interface PendingSaveRequest {
  readonly getInput: () => PersistSnapshotInput;
  readonly getConfig: () => QuickInputConfig;
  readonly onComplete?: (outcome: SaveOutcome) => void;
}

export function createQuickInputPersistence(
  deps: QuickInputPersistenceDeps,
): QuickInputPersistenceManager {
  const storageKey = deps.storageKey ?? QUICK_INPUT_STORAGE_KEY;
  const now = () => (deps.now ? deps.now() : Date.now());
  const setTimer = (fn: () => void, ms: number): QuickInputTimerId =>
    deps.timers ? deps.timers.setTimeout(fn, ms) : setTimeout(fn, ms);
  const clearTimer = (id: QuickInputTimerId): void => {
    if (deps.timers) deps.timers.clearTimeout(id);
    else clearTimeout(id);
  };

  let debounceTimer: QuickInputTimerId | null = null;
  let pending: PendingSaveRequest | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  function cancelPending(): void {
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    pending = null;
  }

  function enqueueWrite(req: PendingSaveRequest): Promise<void> {
    const task = writeChain.then(async () => {
      const config = req.getConfig();
      const input = req.getInput();
      const built = buildPersistedState(input, config, now());
      try {
        await deps.storage.setItem(storageKey, built.serialized);
        req.onComplete?.({ filteredSensitive: built.filteredSensitive, error: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        req.onComplete?.({
          filteredSensitive: built.filteredSensitive,
          error: `Could not save Quick Input state: ${message}`,
        });
      }
    });
    // Keep chain settled so subsequent writes still execute after an error.
    writeChain = task.catch(() => {});
    return task;
  }

  async function load(config: QuickInputConfig): Promise<LoadPersistedResult> {
    try {
      const raw = await deps.storage.getItem(storageKey);
      return parsePersistedState(raw, config, now());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        state: null,
        error: `Could not read Quick Input state: ${message}`,
        corrupted: false,
      };
    }
  }

  function scheduleSave(
    getInput: () => PersistSnapshotInput,
    getConfig: () => QuickInputConfig,
    onComplete?: (outcome: SaveOutcome) => void,
  ): void {
    pending = { getInput, getConfig, onComplete };
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    const delay = Math.max(0, getConfig().persistenceDebounceMs);
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      const req = pending;
      pending = null;
      if (req) void enqueueWrite(req);
    }, delay);
  }

  async function flush(): Promise<void> {
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    const req = pending;
    pending = null;
    if (req) {
      await enqueueWrite(req);
    } else {
      await writeChain;
    }
  }

  async function clear(): Promise<void> {
    cancelPending();
    const task = writeChain.then(async () => {
      await deps.storage.removeItem(storageKey);
    });
    writeChain = task.catch(() => {});
    await task;
  }

  function hasPendingSave(): boolean {
    return debounceTimer !== null || pending !== null;
  }

  return {
    load,
    scheduleSave,
    flush,
    clear,
    cancelPending,
    hasPendingSave,
  };
}
