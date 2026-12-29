// Persistent, scope-isolated conversation title store for OMG 1.x AI Rename.
//
// Invariants:
// 1. Strict local vs remote session identity isolation: records are keyed by
//    `serializeConversationKey(key)` (`${scopeKey}::${agent}::${conversationId}`),
//    so identical `(agent, conversationId)` on `local`, `remote:hostA`, and
//    `remote:hostB` never collide. Unverified (`unknown`) scopes or invalid IDs
//    are always rejected.
// 2. 4-slot separation & rank monotonicity: stores ONLY conversation titles
//    (`prompt` rank 0 < `generated` rank 1 < `native` rank 2), never user manual
//    overrides or terminal program titles.
// 3. Fault-tolerant versioned persistence: corrupt records are skipped
//    individually; archives with `version > 1` open read-only without clobbering
//    newer data; retention (90 days) and cap (2000 records) prune oldest entries.

import { signal, type Accessor } from "nsh";
import { createDefaultStorageHost, createSystemClockHost } from "./config";
import {
  DEFAULT_TITLE_MAX_WIDTH,
  MAX_TITLE_MAX_WIDTH,
  NATIVE_TITLE_MAX_WIDTH,
  normalizeDisplayTitle,
  sanitizeTitle,
  trimTrailingEllipsis,
} from "./sanitizer";
import {
  STORED_TITLE_SOURCE_RANK,
  makeConversationKey,
  parseConversationKey,
  serializeConversationKey,
  type AgentConversationKey,
  type ClockHost,
  type SessionScope,
  type StorageHost,
  type StoredTitleRecord,
  type StoredTitleSource,
  type TimerHandle,
  type TitleNamingMode,
  type TitleStoreArchive,
} from "./types";

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

export const AI_RENAME_TITLE_STORE_STORAGE_KEY = "omg.ai-rename.titles.v1";
export const TITLE_STORE_ARCHIVE_VERSION = 1;
export const DEFAULT_TITLE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const DEFAULT_MAX_TITLE_RECORDS = 2000;

/** Permissive key input validated strictly via `makeConversationKey` at runtime. */
export type ConversationKeyInput =
  | AgentConversationKey
  | {
      readonly scope: SessionScope | null | undefined;
      readonly agent: string | null | undefined;
      readonly conversationId: string | null | undefined;
    };

export interface TitleStoreSetOptions {
  /** Bypass rank and `supersededNativeTitle` guards (used for explicit user renames / forced updates). */
  readonly force?: boolean;
  /** Permit `.generated` to replace `.native` (used by `alwaysUseAI`). */
  readonly allowGeneratedOverNative?: boolean;
  /** Normalized native title superseded by a `.generated` title. */
  readonly supersededNativeTitle?: string | null;
  /** True when explicitly requested by user manual Auto-Rename (visible in `off` and `native` modes). */
  readonly isUserRequested?: boolean;
  /** Optional context hash used to deduplicate unchanged turns. */
  readonly contextHash?: string | null;
  /** Display column cap for `.generated` and `.prompt` titles (defaults to store `maxWidth` / 36). */
  readonly maxWidth?: number;
  /** Explicit Unix epoch ms timestamp (defaults to `clock.now()`). */
  readonly updatedAt?: number;
}

export type TitleStoreChangeType = "load" | "set" | "delete" | "removeAll" | "prune";

export interface TitleStoreChangeEvent {
  readonly type: TitleStoreChangeType;
  readonly key?: string;
  readonly record?: StoredTitleRecord | null;
  readonly removedCount?: number;
}

export type TitleStoreListener = (event: TitleStoreChangeEvent) => void;

export interface TitleStoreOptions {
  /** Null keeps ephemeral pane identities and their titles off disk. */
  readonly storage?: StorageHost | null;
  readonly storageKey?: string;
  readonly clock?: ClockHost;
  /** Retention window in ms (default 90 days). */
  readonly retentionMs?: number;
  /** Maximum number of records retained (default 2000). */
  readonly maxRecords?: number;
  /** Default display-column cap for `.generated`/`.prompt` normalization (number or getter; default 36). */
  readonly maxWidth?: number | (() => number);
  /** Debounce delay in ms before writing archive to `StorageHost` (default 0: immediate async write). */
  readonly persistDelayMs?: number;
}

export interface TitleStore {
  /** Monotonic reactive revision signal incremented on any store mutation. */
  readonly revision: Accessor<number>;
  /** Reactive record count signal. */
  readonly size: Accessor<number>;
  /** Reactive loaded flag. */
  readonly loaded: Accessor<boolean>;
  /** Reactive read-only flag (`true` when a newer archive `version > 1` was detected). */
  readonly readOnly: Accessor<boolean>;

  /** Whether the store is permitted to write back to `StorageHost`. */
  writesArchive(): boolean;

  /** Loads and normalizes records from `StorageHost` (fault-tolerant, version-guarded). */
  load(): Promise<StoredTitleRecord[]>;
  /** Waits for any scheduled/in-flight archive persistence to complete. */
  flush(): Promise<void>;

  /** Reads a stored record by verified `(scope, agent, conversationId)` key (or `null`). */
  get(key: ConversationKeyInput | null | undefined): StoredTitleRecord | null;
  /** Reads a stored record by canonical serialized key string (validates key format). */
  getByCanonicalKey(canonicalKey: string): StoredTitleRecord | null;

  /** Returns the stored record ONLY if visible under `mode` (`off` | `native` | `generate`). */
  getVisibleRecord(
    key: ConversationKeyInput | null | undefined,
    mode: TitleNamingMode,
  ): StoredTitleRecord | null;
  /** Returns the visible title string under `mode`, or `null`. */
  getVisibleTitle(
    key: ConversationKeyInput | null | undefined,
    mode: TitleNamingMode,
  ): string | null;

  /** Writes a normalized conversation title if it passes key validation and rank monotonicity.
   * Returns the stored record if written, or `null` if rejected/invalid. */
  set(
    key: ConversationKeyInput | null | undefined,
    rawTitle: string,
    source: StoredTitleSource,
    options?: TitleStoreSetOptions,
  ): StoredTitleRecord | null;

  /** Deletes one record by key. Returns `true` if a record was removed. */
  delete(key: ConversationKeyInput | null | undefined): boolean;
  /** Deletes all records in memory and removes the persisted archive item (unless read-only). */
  removeAll(): Promise<void>;
  /** Lists all stored records sorted newest-first by `updatedAt`. */
  list(): StoredTitleRecord[];
  /** Prunes expired (> retentionMs) and excess (> maxRecords) entries. Returns removed count. */
  prune(now?: number): number;

  /** Subscribes to store mutations; returns an unsubscribe function. */
  subscribe(listener: TitleStoreListener): () => void;
  /** Clears timers and listeners. */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

/** Returns true when `record` should be displayed under the given `mode`. */
export function isRecordVisibleInMode(
  record: StoredTitleRecord | null | undefined,
  mode: TitleNamingMode,
): boolean {
  if (!record) return false;
  if (mode === "off") return record.isUserRequested === true;
  if (mode === "native") return record.source === "native" || record.isUserRequested === true;
  return true;
}

function isStoredTitleSource(value: unknown): value is StoredTitleSource {
  return value === "native" || value === "generated" || value === "prompt";
}

function normalizeTitleForSource(
  rawTitle: string,
  source: StoredTitleSource,
  maxWidth: number,
): string | null {
  if (typeof rawTitle !== "string" || rawTitle.length === 0) return null;
  if (source === "native") {
    return normalizeDisplayTitle(rawTitle, NATIVE_TITLE_MAX_WIDTH);
  }
  const sanitized = sanitizeTitle(rawTitle, { maxWidth });
  if (!sanitized) return null;
  const trimmed = trimTrailingEllipsis(sanitized);
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSupersededNative(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  return normalizeDisplayTitle(raw, NATIVE_TITLE_MAX_WIDTH);
}

function cloneRecord(record: StoredTitleRecord): StoredTitleRecord {
  const copy: StoredTitleRecord = {
    key: record.key,
    scope: record.scope.kind === "local" ? { kind: "local" } : { kind: "remote", host: record.scope.host },
    agent: record.agent,
    conversationId: record.conversationId,
    title: record.title,
    source: record.source,
    updatedAt: record.updatedAt,
  };
  if (record.supersededNativeTitle) {
    copy.supersededNativeTitle = record.supersededNativeTitle;
  }
  if (record.isUserRequested === true) {
    copy.isUserRequested = true;
  }
  if (typeof record.contextHash === "string" && record.contextHash.length > 0) {
    copy.contextHash = record.contextHash;
  }
  return copy;
}

function validateConversationKeyInput(
  input: ConversationKeyInput | null | undefined,
): { key: AgentConversationKey; canonical: string } | null {
  if (!input || typeof input !== "object") return null;
  const key = makeConversationKey(input.scope, input.agent, input.conversationId);
  if (!key) return null;
  return {
    key,
    canonical: serializeConversationKey(key),
  };
}

function parsePersistedRecord(raw: unknown, defaultMaxWidth: number): StoredTitleRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (!isStoredTitleSource(obj.source)) return null;
  if (typeof obj.title !== "string") return null;
  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) return null;

  // Resolve and strictly validate scope + agent + conversationId.
  let validatedKey: AgentConversationKey | null = null;
  if (obj.scope && typeof obj.scope === "object") {
    validatedKey = makeConversationKey(obj.scope as SessionScope, obj.agent, obj.conversationId);
  } else if (typeof obj.key === "string") {
    const parsedFromCanonical = parseConversationKey(obj.key);
    if (parsedFromCanonical) {
      // Ensure explicit agent/conversationId fields (if present) agree with canonical key.
      const agentOk =
        obj.agent === undefined ||
        (typeof obj.agent === "string" && obj.agent.trim().toLowerCase() === parsedFromCanonical.agent);
      const idOk =
        obj.conversationId === undefined || obj.conversationId === parsedFromCanonical.conversationId;
      if (agentOk && idOk) {
        validatedKey = parsedFromCanonical;
      }
    }
  }
  if (!validatedKey) return null;

  const canonical = serializeConversationKey(validatedKey);
  if (typeof obj.key === "string" && obj.key.length > 0 && obj.key !== canonical) {
    // Reject records whose stored canonical key disagrees with their structured identity.
    return null;
  }

  const normalizedTitle = normalizeTitleForSource(obj.title, obj.source, defaultMaxWidth);
  if (!normalizedTitle) return null;

  const superseded =
    obj.source === "generated" ? normalizeSupersededNative(obj.supersededNativeTitle) : null;
  const isUserRequested = obj.isUserRequested === true;
  const contextHash =
    typeof obj.contextHash === "string" && obj.contextHash.trim().length > 0
      ? obj.contextHash.trim()
      : null;

  const record: StoredTitleRecord = {
    key: canonical,
    scope: validatedKey.scope,
    agent: validatedKey.agent,
    conversationId: validatedKey.conversationId,
    title: normalizedTitle,
    source: obj.source,
    updatedAt: obj.updatedAt,
  };
  if (superseded) record.supersededNativeTitle = superseded;
  if (isUserRequested) record.isUserRequested = true;
  if (contextHash) record.contextHash = contextHash;
  return record;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createTitleStore(options: TitleStoreOptions = {}): TitleStore {
  const storage = options.storage ?? createDefaultStorageHost();
  const storageKey = options.storageKey ?? AI_RENAME_TITLE_STORE_STORAGE_KEY;
  const clock = options.clock ?? createSystemClockHost();
  const retentionMs =
    typeof options.retentionMs === "number" && Number.isFinite(options.retentionMs) && options.retentionMs >= 0
      ? options.retentionMs
      : DEFAULT_TITLE_RETENTION_MS;
  const maxRecords =
    typeof options.maxRecords === "number" && Number.isFinite(options.maxRecords) && options.maxRecords >= 1
      ? Math.floor(options.maxRecords)
      : DEFAULT_MAX_TITLE_RECORDS;
  const persistDelayMs = Math.max(0, options.persistDelayMs ?? 0);

  function resolveMaxWidth(): number {
    const raw = typeof options.maxWidth === "function" ? options.maxWidth() : options.maxWidth;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : DEFAULT_TITLE_MAX_WIDTH;
  }

  const records = new Map<string, StoredTitleRecord>();
  const listeners = new Set<TitleStoreListener>();

  const revisionSig = signal<number>(0);
  const sizeSig = signal<number>(0);
  const loadedSig = signal<boolean>(false);
  const readOnlySig = signal<boolean>(false);

  let canWriteArchive = options.storage !== null;
  let disposed = false;
  let persistTimer: TimerHandle | null = null;
  let pendingPersist: Promise<void> = Promise.resolve();

  function emit(event: TitleStoreChangeEvent) {
    if (disposed) return;
    sizeSig.set(records.size);
    revisionSig.update((n) => n + 1);
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures so persistence and other listeners continue cleanly.
      }
    }
  }

  function sortedRecords(): StoredTitleRecord[] {
    return Array.from(records.values())
      .sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      })
      .map(cloneRecord);
  }

  function serializeArchive(): string {
    const archive: TitleStoreArchive = {
      version: TITLE_STORE_ARCHIVE_VERSION,
      records: sortedRecords(),
    };
    return JSON.stringify(archive);
  }

  function writeArchiveNow(): Promise<void> {
    if (disposed || !canWriteArchive) return Promise.resolve();
    const payload = serializeArchive();
    pendingPersist = pendingPersist
      .catch(() => {})
      .then(() => {
        if (disposed || !canWriteArchive) return;
        return storage.setItem(storageKey, payload);
      })
      .catch(() => {});
    return pendingPersist;
  }

  function schedulePersist() {
    if (disposed || !canWriteArchive) return;
    if (persistTimer !== null) {
      clock.clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (persistDelayMs === 0) {
      void writeArchiveNow();
      return;
    }
    persistTimer = clock.setTimeout(() => {
      persistTimer = null;
      void writeArchiveNow();
    }, persistDelayMs);
  }

  function pruneInternal(now: number): number {
    let removed = 0;

    // 1. Expire records strictly older than retention window.
    for (const [key, record] of records.entries()) {
      if (now - record.updatedAt > retentionMs) {
        records.delete(key);
        removed += 1;
      }
    }

    // 2. Enforce maxRecords cap by evicting oldest updatedAt entries.
    if (records.size > maxRecords) {
      const ordered = Array.from(records.values()).sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
      for (let i = maxRecords; i < ordered.length; i += 1) {
        const evicted = ordered[i];
        if (evicted && records.delete(evicted.key)) {
          removed += 1;
        }
      }
    }

    return removed;
  }

  async function load(): Promise<StoredTitleRecord[]> {
    if (disposed) return sortedRecords();
    try {
      const raw = canWriteArchive ? await storage.getItem(storageKey) : null;
      if (disposed) return sortedRecords();
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const version = obj.version;
          if (
            typeof version === "number" &&
            Number.isInteger(version) &&
            version > TITLE_STORE_ARCHIVE_VERSION
          ) {
            // Newer archive schema: open strictly read-only without reading or clobbering.
            canWriteArchive = false;
            readOnlySig.set(true);
            loadedSig.set(true);
            emit({ type: "load" });
            return sortedRecords();
          }

          if (version === TITLE_STORE_ARCHIVE_VERSION && Array.isArray(obj.records)) {
            records.clear();
            const reloadMaxWidth = Math.max(resolveMaxWidth(), MAX_TITLE_MAX_WIDTH);
            for (const item of obj.records) {
              const record = parsePersistedRecord(item, reloadMaxWidth);
              if (!record) continue;
              const existing = records.get(record.key);
              if (!existing) {
                records.set(record.key, record);
              } else if (
                record.updatedAt > existing.updatedAt ||
                (record.updatedAt === existing.updatedAt &&
                  STORED_TITLE_SOURCE_RANK[record.source] > STORED_TITLE_SOURCE_RANK[existing.source])
              ) {
                records.set(record.key, record);
              }
            }
            const pruned = pruneInternal(clock.now());
            if (pruned > 0) {
              schedulePersist();
            }
          }
        }
      }
    } catch {
      // Fault tolerance: damaged JSON or transient storage error does not throw.
    }

    if (!disposed) {
      loadedSig.set(true);
      emit({ type: "load" });
    }
    return sortedRecords();
  }

  async function flush(): Promise<void> {
    if (persistTimer !== null) {
      clock.clearTimeout(persistTimer);
      persistTimer = null;
      await writeArchiveNow();
      return;
    }
    await pendingPersist;
  }

  function get(keyInput: ConversationKeyInput | null | undefined): StoredTitleRecord | null {
    const validated = validateConversationKeyInput(keyInput);
    if (!validated) return null;
    const found = records.get(validated.canonical);
    return found ? cloneRecord(found) : null;
  }

  function getByCanonicalKey(canonicalKey: string): StoredTitleRecord | null {
    const parsed = parseConversationKey(canonicalKey);
    if (!parsed) return null;
    const normalizedCanonical = serializeConversationKey(parsed);
    const found = records.get(normalizedCanonical);
    return found ? cloneRecord(found) : null;
  }

  function getVisibleRecord(
    keyInput: ConversationKeyInput | null | undefined,
    mode: TitleNamingMode,
  ): StoredTitleRecord | null {
    const record = get(keyInput);
    return isRecordVisibleInMode(record, mode) ? record : null;
  }

  function getVisibleTitle(
    keyInput: ConversationKeyInput | null | undefined,
    mode: TitleNamingMode,
  ): string | null {
    return getVisibleRecord(keyInput, mode)?.title ?? null;
  }

  function set(
    keyInput: ConversationKeyInput | null | undefined,
    rawTitle: string,
    source: StoredTitleSource,
    setOptions?: TitleStoreSetOptions,
  ): StoredTitleRecord | null {
    if (disposed) return null;
    if (!isStoredTitleSource(source)) return null;

    const validated = validateConversationKeyInput(keyInput);
    if (!validated) return null;

    const maxWidth =
      typeof setOptions?.maxWidth === "number" &&
      Number.isFinite(setOptions.maxWidth) &&
      setOptions.maxWidth > 0
        ? Math.floor(setOptions.maxWidth)
        : resolveMaxWidth();

    const normalizedTitle = normalizeTitleForSource(rawTitle, source, maxWidth);
    if (!normalizedTitle) return null;

    const existing = records.get(validated.canonical);
    const force = setOptions?.force === true;

    if (existing && !force) {
      // Reject unchanged superseded native title when a generated title intentionally replaced it.
      if (
        source === "native" &&
        existing.supersededNativeTitle &&
        existing.supersededNativeTitle === normalizedTitle
      ) {
        return null;
      }

      const incomingRank = STORED_TITLE_SOURCE_RANK[source];
      const existingRank = STORED_TITLE_SOURCE_RANK[existing.source];

      const allowed =
        incomingRank > existingRank ||
        (source === "native" && existing.source === "native" && existing.title !== normalizedTitle) ||
        (setOptions?.allowGeneratedOverNative === true &&
          source === "generated" &&
          existing.source === "native");

      if (!allowed) return null;
    }

    const updatedAt =
      typeof setOptions?.updatedAt === "number" && Number.isFinite(setOptions.updatedAt)
        ? setOptions.updatedAt
        : clock.now();

    const superseded =
      source === "generated" ? normalizeSupersededNative(setOptions?.supersededNativeTitle) : null;

    const next: StoredTitleRecord = {
      key: validated.canonical,
      scope: validated.key.scope,
      agent: validated.key.agent,
      conversationId: validated.key.conversationId,
      title: normalizedTitle,
      source,
      updatedAt,
    };
    if (superseded) {
      next.supersededNativeTitle = superseded;
    }
    if (setOptions?.isUserRequested === true) {
      next.isUserRequested = true;
    }
    if (typeof setOptions?.contextHash === "string" && setOptions.contextHash.trim().length > 0) {
      next.contextHash = setOptions.contextHash.trim();
    }

    records.set(validated.canonical, next);
    pruneInternal(clock.now());
    const stored = records.get(validated.canonical);
    if (!stored) {
      // Edge case: inserted record was already older than retentionMs or evicted immediately.
      emit({ type: "prune", removedCount: 1 });
      schedulePersist();
      return null;
    }

    const cloned = cloneRecord(stored);
    emit({ type: "set", key: validated.canonical, record: cloned });
    schedulePersist();
    return cloned;
  }

  function remove(keyInput: ConversationKeyInput | null | undefined): boolean {
    if (disposed) return false;
    const validated = validateConversationKeyInput(keyInput);
    if (!validated) return false;
    if (!records.delete(validated.canonical)) return false;
    emit({ type: "delete", key: validated.canonical, record: null });
    schedulePersist();
    return true;
  }

  async function removeAll(): Promise<void> {
    if (disposed) return;
    if (persistTimer !== null) {
      clock.clearTimeout(persistTimer);
      persistTimer = null;
    }
    records.clear();
    emit({ type: "removeAll" });
    if (!canWriteArchive) return;
    pendingPersist = pendingPersist
      .catch(() => {})
      .then(() => {
        if (disposed || !canWriteArchive) return;
        return storage.removeItem(storageKey);
      })
      .catch(() => {});
    await pendingPersist;
  }

  function prune(now?: number): number {
    if (disposed) return 0;
    const ts = typeof now === "number" && Number.isFinite(now) ? now : clock.now();
    const removed = pruneInternal(ts);
    if (removed > 0) {
      emit({ type: "prune", removedCount: removed });
      schedulePersist();
    }
    return removed;
  }

  function subscribe(listener: TitleStoreListener): () => void {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (persistTimer !== null) {
      clock.clearTimeout(persistTimer);
      persistTimer = null;
    }
    listeners.clear();
  }

  return {
    revision: revisionSig,
    size: sizeSig,
    loaded: loadedSig,
    readOnly: readOnlySig,
    writesArchive: () => canWriteArchive,
    load,
    flush,
    get,
    getByCanonicalKey,
    getVisibleRecord,
    getVisibleTitle,
    set,
    delete: remove,
    removeAll,
    list: sortedRecords,
    prune,
    subscribe,
    dispose,
  };
}
