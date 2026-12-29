// Stateful Agent Quota store & lifecycle controller.
//
// Enforces:
// - Independent enable/disable/dispose lifecycle releasing ALL listeners,
//   timers/intervals, and aborting/invalidating ALL in-flight tasks.
// - Strict host & account isolation: ONLY identityConfidence === "verified"
//   with a valid normalized email shares cached quota across hosts; "inferred"
//   and "unconfirmed" remain isolated per host.
// - Remote disconnect NEVER falls back to local Mac probes or local cache.
// - Temporary errors preserve history. Positive login changes invalidate old windows.
// - In-flight deduplication (same-slot & cross-host verified account),
//   requestSeq out-of-order race protection, exponential failure backoff,
//   rate-limit reset rollover detection, and dirty-checked token-free storage.

import {
  canShareAccountAcrossHosts,
  DEFAULT_AGENT_QUOTA_SETTINGS,
  hasSnapshotRolledOver,
  makeAccountKey,
  makeHostKey,
  makeSlotKey,
  normalizeAccountId,
  sortProviderSnapshots,
} from "./format";
import { isTransportDisconnectError, LOCAL_TARGET, createSystemClock } from "./host";
import {
  createEmptyPersistedCache,
  deserializePersistedCache,
  redactErrorMessage,
  sanitizePersistedSnapshot,
  serializePersistedCache,
} from "./persistence";
import type {
  AgentQuotaController,
  AgentQuotaControllerOptions,
  AgentQuotaProviderId,
  AgentQuotaSettings,
  AgentQuotaSnapshot,
  AgentQuotaViewState,
  HostAccountHint,
  HostPaneContext,
  IdentityConfidence,
  InspectOptions,
  PersistedAttemptRecord,
  PersistedQuotaCacheV1,
  PersistedQuotaSnapshot,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaProvider,
  QuotaProviderRegistry,
  QuotaTarget,
  RefreshAllOptions,
} from "./types";

interface AttemptState {
  lastAttemptAt: number;
  lastOk: boolean;
  consecutiveFailures: number;
}

interface InFlightEntry {
  readonly promise: Promise<AgentQuotaSnapshot>;
  readonly requestSeq: number;
  readonly manual: boolean;
  readonly accountKey?: string;
  readonly abortController: AbortController;
}

function createInternalRegistry(initial: readonly QuotaProvider[] = []): QuotaProviderRegistry {
  const map = new Map<AgentQuotaProviderId, QuotaProvider>();
  for (const p of initial) {
    map.set(p.id, p);
  }
  return {
    get: (id) => map.get(id),
    list: () => Array.from(map.values()),
    ids: () => Array.from(map.keys()),
    has: (id) => map.has(id),
    register(provider) {
      map.set(provider.id, provider);
    },
    unregister(id) {
      return map.delete(id);
    },
  };
}

function hostLabelOf(target: QuotaTarget): string | undefined {
  if (target.kind === "local") return undefined;
  return target.hostLabel || target.hostId;
}

export function createAgentQuotaController(
  options: AgentQuotaControllerOptions,
): AgentQuotaController {
  const host = options.host;
  const clock = host.clock ?? createSystemClock();
  const registry = createInternalRegistry(options.providers ?? []);

  let settings: AgentQuotaSettings = {
    ...DEFAULT_AGENT_QUOTA_SETTINGS,
    ...options.settings,
  };
  let customCacheTtlExplicit = options.settings?.cacheTtlMs !== undefined;

  let enabled = false;
  let disposed = false;
  let visible = options.initialVisible ?? true;
  let focused = options.initialFocused ?? true;
  let lifecycleEpoch = 0;
  let hydrated = false;

  let currentTarget: QuotaTarget =
    options.initialTarget ?? host.getActivePane?.()?.target ?? LOCAL_TARGET;
  let currentPaneContext: HostPaneContext | null = host.getActivePane?.() ?? null;
  let activeProvider: AgentQuotaProviderId | null =
    currentPaneContext?.activeProvider ?? null;

  // Durable / token-free state (mirrored to storage on dirty writes).
  const slotPersisted = new Map<string, PersistedQuotaSnapshot>();
  const hostAccounts = new Map<string, string>();
  const accountReports = new Map<string, PersistedQuotaSnapshot>();
  const accountPlans = new Map<string, string>();
  const attempts = new Map<string, AttemptState>();

  // Ephemeral runtime state per slot (never persisted).
  const liveSnapshots = new Map<string, AgentQuotaSnapshot>();
  const inFlight = new Map<string, InFlightEntry>();
  const pendingInspect = new Map<string, Promise<AgentQuotaSnapshot>>();
  const slotRequestSeq = new Map<string, number>();
  const slotCompletedSeq = new Map<string, number>();

  // Teardown handles.
  let unsubPane: (() => void) | null = null;
  let unsubFocus: (() => void) | null = null;
  let tickHandle: unknown = null;
  let lastWrittenJson: string | null = null;
  let hydratePromise: Promise<void> | null = null;

  const stateListeners = new Set<(state: AgentQuotaViewState) => void>();

  function ttlFor(provider: QuotaProvider | undefined, target: QuotaTarget): number {
    if (target.kind === "remote" && provider?.id === "claude") {
      return settings.remoteClaudeTtlMs;
    }
    if (customCacheTtlExplicit) {
      return settings.cacheTtlMs;
    }
    if (target.kind === "remote" && provider?.remoteTtlMs !== undefined) {
      return provider.remoteTtlMs;
    }
    return provider?.defaultTtlMs ?? settings.cacheTtlMs;
  }

  function nextRequestSeq(slotKey: string): number {
    const next = (slotRequestSeq.get(slotKey) ?? 0) + 1;
    slotRequestSeq.set(slotKey, next);
    return next;
  }

  function isSlotStale(
    provider: QuotaProvider | undefined,
    target: QuotaTarget,
    lastSuccessAt: number | undefined,
    windows: readonly AgentQuotaSnapshot["windows"][number][],
    nowMs: number,
  ): boolean {
    if (lastSuccessAt === undefined) return true;
    const ttl = ttlFor(provider, target);
    if (nowMs - lastSuccessAt >= ttl) return true;
    if (hasSnapshotRolledOver({ windows }, nowMs)) return true;
    return false;
  }

  function persistedToSnapshot(
    persisted: PersistedQuotaSnapshot,
    target: QuotaTarget,
    overrides?: Partial<AgentQuotaSnapshot>,
  ): AgentQuotaSnapshot {
    const provider = registry.get(persisted.provider);
    const nowMs = clock.now();
    const hostKey = makeHostKey(target);
    const hostLabel = hostLabelOf(target);
    const attempt = attempts.get(makeSlotKey(persisted.provider, target));
    const connectionState = target.kind === "remote" ? target.connectionState : undefined;
    const staleByTime = isSlotStale(
      provider,
      target,
      persisted.lastSuccessAt,
      persisted.windows,
      nowMs,
    );
    const accountKey = canShareAccountAcrossHosts(persisted.accountId, persisted.identityConfidence)
      ? makeAccountKey(persisted.provider, persisted.accountId!)
      : undefined;
    const planLabel = persisted.planLabel ?? (accountKey ? accountPlans.get(accountKey) : undefined);

    return {
      provider: persisted.provider,
      hostKey,
      ...(hostLabel ? { hostLabel } : {}),
      availability: "available",
      provenance: "cached",
      ...(persisted.source ? { source: persisted.source } : {}),
      ...(persisted.accountEmail ? { accountEmail: persisted.accountEmail } : {}),
      ...(persisted.accountId ? { accountId: persisted.accountId } : {}),
      ...(persisted.accountDisplayLabel ? { accountDisplayLabel: persisted.accountDisplayLabel } : {}),
      identityConfidence: persisted.identityConfidence,
      ...(planLabel ? { planLabel } : {}),
      windows: persisted.windows,
      ...(persisted.credits ? { credits: persisted.credits } : {}),
      ...(persisted.resetCreditsCount !== undefined
        ? { resetCreditsCount: persisted.resetCreditsCount }
        : {}),
      lastSuccessAt: persisted.lastSuccessAt,
      ...(attempt ? { lastAttemptAt: attempt.lastAttemptAt } : {}),
      isStale: connectionState === "disconnected" ? true : staleByTime,
      ...(connectionState ? { connectionState } : {}),
      ...overrides,
    };
  }

  function emptySnapshot(
    providerId: AgentQuotaProviderId,
    target: QuotaTarget,
    availability: AgentQuotaSnapshot["availability"],
    extra?: Partial<AgentQuotaSnapshot>,
  ): AgentQuotaSnapshot {
    const hostKey = makeHostKey(target);
    const hostLabel = hostLabelOf(target);
    const attempt = attempts.get(makeSlotKey(providerId, target));
    return {
      provider: providerId,
      hostKey,
      ...(hostLabel ? { hostLabel } : {}),
      availability,
      provenance: "cached",
      identityConfidence: "unconfirmed",
      windows: [],
      isStale: false,
      ...(attempt ? { lastAttemptAt: attempt.lastAttemptAt } : {}),
      ...(target.kind === "remote" ? { connectionState: target.connectionState } : {}),
      ...extra,
    };
  }

  function buildPersistedCache(): PersistedQuotaCacheV1 {
    const cache = createEmptyPersistedCache();
    for (const [k, v] of slotPersisted.entries()) cache.slots[k] = v;
    for (const [k, v] of hostAccounts.entries()) cache.hostAccounts[k] = v;
    for (const [k, v] of accountReports.entries()) cache.accountReports[k] = v;
    for (const [k, v] of accountPlans.entries()) cache.accountPlans[k] = v;
    for (const [k, v] of attempts.entries()) {
      const rec: PersistedAttemptRecord = { timestamp: v.lastAttemptAt, ok: v.lastOk };
      cache.lastAttempts[k] = rec;
    }
    return cache;
  }

  async function persistIfDirty(): Promise<void> {
    if (!host.storage || disposed) return;
    let json: string;
    try {
      json = serializePersistedCache(buildPersistedCache());
    } catch {
      return;
    }
    if (json === lastWrittenJson) return;
    lastWrittenJson = json;
    try {
      await host.storage.write(json);
    } catch {
      // Allow retry on next mutation if write failed.
      lastWrittenJson = null;
    }
  }

  function emitState(): void {
    if (disposed || stateListeners.size === 0) return;
    const state = getState();
    for (const listener of Array.from(stateListeners)) {
      try {
        listener(state);
      } catch {
        // Isolate subscriber errors from controller integrity.
      }
    }
  }

  function isRefreshing(
    providerId: AgentQuotaProviderId,
    target: QuotaTarget = currentTarget,
  ): boolean {
    const slotKey = makeSlotKey(providerId, target);
    if (inFlight.has(slotKey)) return true;
    const boundAccount = hostAccounts.get(slotKey);
    if (!boundAccount) return false;
    const accountKey = makeAccountKey(providerId, boundAccount);
    for (const entry of inFlight.values()) {
      if (entry.accountKey === accountKey) return true;
    }
    return false;
  }

  function getSnapshot(
    providerId: AgentQuotaProviderId,
    target: QuotaTarget = currentTarget,
  ): AgentQuotaSnapshot {
    const slotKey = makeSlotKey(providerId, target);
    const provider = registry.get(providerId);
    const nowMs = clock.now();

    // STRICT remote disconnect / connecting handling:
    // NEVER read local Mac cache or local probes for a remote target.
    if (target.kind === "remote" && target.connectionState !== "connected") {
      const remotePrior = slotPersisted.get(slotKey);
      const msg =
        target.connectionState === "connecting"
          ? `Connecting to ${hostLabelOf(target)}…`
          : `Remote host ${hostLabelOf(target)} disconnected`;
      if (remotePrior) {
        return persistedToSnapshot(remotePrior, target, {
          availability: "available",
          provenance: "cached",
          isStale: true,
          connectionState: target.connectionState,
          refreshError: msg,
          reason: msg,
        });
      }
      return emptySnapshot(providerId, target, "disconnected", {
        connectionState: target.connectionState,
        reason: msg,
      });
    }

    const live = liveSnapshots.get(slotKey);
    if (live) {
      if (live.availability === "available") {
        const stale = live.connectionState === "disconnected" ||
          isSlotStale(provider, target, live.lastSuccessAt, live.windows, nowMs);
        return stale === live.isStale ? live : { ...live, isStale: stale };
      }
      return live;
    }

    // Check slot's own persisted snapshot (or verified bound shared snapshot).
    const ownPersisted = slotPersisted.get(slotKey);
    const boundAccount = hostAccounts.get(slotKey);
    const sharedPersisted =
      boundAccount ? accountReports.get(makeAccountKey(providerId, boundAccount)) : undefined;

    let chosen = ownPersisted;
    if (sharedPersisted && (!chosen || sharedPersisted.lastSuccessAt > chosen.lastSuccessAt)) {
      chosen = sharedPersisted;
    }
    if (chosen) {
      return persistedToSnapshot(chosen, target);
    }

    if (provider?.manualOnlySettingAware && settings.antigravityManualQuota) {
      return emptySnapshot(providerId, target, "awaiting_manual_trigger", {
        reason: "Runs agy usage only when manually refreshed",
      });
    }

    return emptySnapshot(providerId, target, "unavailable", {
      reason: !provider ? `Unknown provider "${providerId}"` : attempts.get(slotKey)?.lastOk === false
        ? "Last check failed. Refresh to try again." : "Quota has not been checked yet",
    });
  }

  function getState(): AgentQuotaViewState {
    const snapshots: Record<string, AgentQuotaSnapshot> = {};
    const list: AgentQuotaSnapshot[] = [];
    const refreshing = new Set<string>();
    for (const provider of registry.list()) {
      const cached = getSnapshot(provider.id, currentTarget);
      const key = makeSlotKey(provider.id, currentTarget);
      // A hydrated report may belong to yesterday's login. Do not flash it
      // while the first account check on this host is outstanding.
      const awaitingAccount = cached.accountId && (provider.checkAccount || provider.inspectReport)
        && !liveSnapshots.has(key) && slotCompletedSeq.get(key) === undefined
        && !isInFailureBackoff(key, clock.now());
      const snap = awaitingAccount
        ? emptySnapshot(provider.id, currentTarget, "unavailable", { reason: "Checking the signed-in account…" })
        : cached;
      snapshots[provider.id] = snap;
      list.push(snap);
      if (isRefreshing(provider.id, currentTarget)) {
        refreshing.add(provider.id);
      }
    }
    return {
      enabled,
      visible,
      focused,
      target: currentTarget,
      activeProvider,
      snapshots,
      orderedSnapshots: sortProviderSnapshots(list, activeProvider),
      refreshingProviders: refreshing,
      settings,
    };
  }

  function applyVerifiedAccountSharing(
    providerId: AgentQuotaProviderId,
    slotKey: string,
    target: QuotaTarget,
    persisted: PersistedQuotaSnapshot,
    liveProvenance: AgentQuotaSnapshot["provenance"],
    fetchedAt: number | undefined,
    forced: boolean,
  ): AgentQuotaSnapshot {
    // Store in current slot first.
    slotPersisted.set(slotKey, persisted);
    const snap = persistedToSnapshot(persisted, target, {
      provenance: liveProvenance,
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      refreshError: undefined,
      reason: undefined,
    });
    liveSnapshots.set(slotKey, snap);

    // STRICT cross-host sharing invariant: ONLY verified identities with valid normalized email.
    if (!canShareAccountAcrossHosts(persisted.accountId, persisted.identityConfidence)) {
      hostAccounts.delete(slotKey);
      return snap;
    }

    const accountId = persisted.accountId!;
    const accountKey = makeAccountKey(providerId, accountId);

    // Rebind this slot to the verified account (immediately isolates from any old account).
    hostAccounts.set(slotKey, accountId);

    if (persisted.planLabel) {
      accountPlans.set(accountKey, persisted.planLabel);
    }

    const existingAccountReport = accountReports.get(accountKey);
    const shouldUpdateShared =
      forced ||
      !existingAccountReport ||
      persisted.lastSuccessAt >= existingAccountReport.lastSuccessAt;

    if (shouldUpdateShared) {
      accountReports.set(accountKey, persisted);
      // Propagate to every OTHER slot bound to the exact same verified (provider, accountId).
      for (const [otherSlotKey, otherAccountId] of hostAccounts.entries()) {
        if (otherSlotKey === slotKey) continue;
        if (otherAccountId !== accountId) continue;
        const otherProvider = otherSlotKey.split("@")[0];
        if (otherProvider !== providerId) continue;

        const existingOther = slotPersisted.get(otherSlotKey);
        if (!existingOther || forced || persisted.lastSuccessAt >= existingOther.lastSuccessAt) {
          slotPersisted.set(otherSlotKey, persisted);
          const otherLive = liveSnapshots.get(otherSlotKey);
          if (otherLive) {
            const otherTarget: QuotaTarget = otherSlotKey.includes("@")
              ? {
                  kind: "remote",
                  hostId: otherSlotKey.slice(otherSlotKey.indexOf("@") + 1),
                  hostLabel: otherLive.hostLabel,
                  connectionState: otherLive.connectionState ?? "connected",
                }
              : LOCAL_TARGET;
            liveSnapshots.set(
              otherSlotKey,
              persistedToSnapshot(persisted, otherTarget, {
                provenance: "cached",
                refreshError: undefined,
                reason: undefined,
              }),
            );
          }
        }
      }
    }

    return snap;
  }

  function applyVerifiedAccountHints(
    provider: QuotaProvider,
    slotKey: string,
    hints: readonly HostAccountHint[],
  ): string | undefined {
    for (const hint of hints) {
      if (hint.provider !== provider.id) continue;
      const norm = normalizeAccountId(hint.email);
      const conf: IdentityConfidence = hint.confidence ?? "unconfirmed";
      if (canShareAccountAcrossHosts(norm, conf)) {
        hostAccounts.set(slotKey, norm!);
        if (hint.planLabel) {
          accountPlans.set(makeAccountKey(provider.id, norm!), hint.planLabel);
        }
        return norm!;
      }
    }
    return undefined;
  }

  function tryBindVerifiedIdentitySync(
    provider: QuotaProvider,
    target: QuotaTarget,
    slotKey: string,
  ):
    | { readonly done: true; readonly accountId: string | undefined }
    | { readonly done: false; readonly hintsPromise?: Promise<readonly HostAccountHint[]> } {
    const existing = hostAccounts.get(slotKey);
    if (existing) return { done: true, accountId: existing };

    if (host.getAccountHints) {
      try {
        const res = host.getAccountHints(target);
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          return { done: false, hintsPromise: res as Promise<readonly HostAccountHint[]> };
        }
        const bound = applyVerifiedAccountHints(provider, slotKey, res as readonly HostAccountHint[]);
        if (bound) return { done: true, accountId: bound };
      } catch {
        // Hints are best-effort.
      }
    }

    if (!provider.resolvePassiveIdentity) {
      return { done: true, accountId: undefined };
    }
    return { done: false };
  }

  async function finishBindVerifiedIdentityAsync(
    provider: QuotaProvider,
    target: QuotaTarget,
    slotKey: string,
    epoch: number,
    hintsPromise?: Promise<readonly HostAccountHint[]>,
  ): Promise<string | undefined> {
    if (hintsPromise) {
      try {
        const hints = await hintsPromise;
        if (epoch !== lifecycleEpoch || disposed) return undefined;
        const bound = applyVerifiedAccountHints(provider, slotKey, hints);
        if (bound) return bound;
      } catch {
        // Hints are best-effort.
      }
    }

    if (provider.resolvePassiveIdentity) {
      try {
        const passive = await provider.resolvePassiveIdentity({
          target,
          host,
          nowMs: clock.now(),
        });
        if (epoch !== lifecycleEpoch || disposed || !passive) return undefined;
        const norm = normalizeAccountId(passive.accountId ?? passive.email);
        if (canShareAccountAcrossHosts(norm, passive.confidence)) {
          hostAccounts.set(slotKey, norm!);
          if (passive.planLabel) {
            accountPlans.set(makeAccountKey(provider.id, norm!), passive.planLabel);
          }
          return norm!;
        }
      } catch {
        // Passive identity lookup is best-effort.
      }
    }

    return undefined;
  }

  function isInFailureBackoff(slotKey: string, nowMs: number): boolean {
    const attempt = attempts.get(slotKey);
    if (!attempt || attempt.lastOk || attempt.consecutiveFailures <= 0) return false;
    const exponent = Math.min(10, attempt.consecutiveFailures - 1);
    const delay = Math.min(
      settings.failureMaxBackoffMs,
      settings.failureBaseBackoffMs * Math.pow(2, exponent),
    );
    return nowMs - attempt.lastAttemptAt < delay;
  }

  function recordFailure(
    providerId: AgentQuotaProviderId,
    target: QuotaTarget,
    slotKey: string,
    nowMs: number,
    rawReason: unknown,
    options?: {
      readonly availability?: AgentQuotaSnapshot["availability"];
      readonly disconnected?: boolean;
      readonly claudeStatusLineState?: AgentQuotaSnapshot["claudeStatusLineState"];
    },
  ): AgentQuotaSnapshot {
    const prevAttempt = attempts.get(slotKey);
    attempts.set(slotKey, {
      lastAttemptAt: nowMs,
      lastOk: false,
      consecutiveFailures: (prevAttempt?.consecutiveFailures ?? 0) + 1,
    });

    const cleanReason = redactErrorMessage(rawReason);
    const prior = slotPersisted.get(slotKey);

    // CRITICAL: Failed refresh NEVER overwrites lastSuccessAt or drops prior valid windows!
    if (prior) {
      const preserved = persistedToSnapshot(prior, target, {
        availability: "available",
        provenance: "cached",
        lastAttemptAt: nowMs,
        refreshError: cleanReason,
        ...(options?.disconnected
          ? { connectionState: "disconnected", isStale: true, reason: cleanReason }
          : {}),
      });
      liveSnapshots.set(slotKey, preserved);
      return preserved;
    }

    const avail: AgentQuotaSnapshot["availability"] = options?.disconnected
      ? "disconnected"
      : (options?.availability ?? "error");
    const failed = emptySnapshot(providerId, target, avail, {
      lastAttemptAt: nowMs,
      reason: cleanReason,
      ...(options?.disconnected ? { connectionState: "disconnected" } : {}),
      ...(options?.claudeStatusLineState
        ? { claudeStatusLineState: options.claudeStatusLineState }
        : {}),
    });
    liveSnapshots.set(slotKey, failed);
    return failed;
  }

  function forgetAccount(providerId: AgentQuotaProviderId, slotKey: string): void {
    const prior = hostAccounts.get(slotKey) ?? slotPersisted.get(slotKey)?.accountId;
    hostAccounts.delete(slotKey);
    slotPersisted.delete(slotKey);
    liveSnapshots.delete(slotKey);
    attempts.delete(slotKey);
    if (!prior) return;
    // Retain the shared record only if a different verified slot uses it.
    if ([...hostAccounts].some(([slot, id]) => slot.split("@")[0] === providerId && id === prior)) return;
    const oldKey = makeAccountKey(providerId, prior);
    accountReports.delete(oldKey);
    accountPlans.delete(oldKey);
  }

  function commitProbeResult(
    provider: QuotaProvider,
    target: QuotaTarget,
    slotKey: string,
    result: ProviderProbeResult,
    manual: boolean,
    nowMs: number,
  ): AgentQuotaSnapshot {
    const previous = slotPersisted.get(slotKey);
    const incoming = normalizeAccountId(result.accountId ?? result.accountEmail);
    if (result.invalidateAccount || (previous?.accountId && incoming && incoming !== previous.accountId)) {
      forgetAccount(provider.id, slotKey);
    }
    if (result.disconnected || result.availability === "disconnected") {
      return recordFailure(
        provider.id,
        target,
        slotKey,
        nowMs,
        result.reason ?? `Remote host ${hostLabelOf(target) ?? ""} disconnected`,
        { availability: "disconnected", disconnected: true },
      );
    }

    if (
      result.availability === "claude_status_line_not_enabled" ||
      result.availability === "awaiting_manual_trigger"
    ) {
      // Non-error informational states: do not wipe prior valid snapshot if one exists,
      // unless no prior snapshot exists.
      const prior = slotPersisted.get(slotKey);
      if (prior && result.availability === "awaiting_manual_trigger") {
        return persistedToSnapshot(prior, target);
      }
      const snap = emptySnapshot(provider.id, target, result.availability, {
        reason: result.reason ? redactErrorMessage(result.reason) : undefined,
        claudeStatusLineState: result.claudeStatusLineState,
      });
      liveSnapshots.set(slotKey, snap);
      return snap;
    }

    if (result.availability !== "available" || !result.windows || result.windows.length === 0) {
      return recordFailure(
        provider.id,
        target,
        slotKey,
        nowMs,
        result.reason ?? `${provider.displayName} quota unavailable`,
        {
          availability: result.availability === "error" ? "error" : "unavailable",
          claudeStatusLineState: result.claudeStatusLineState,
        },
      );
    }

    const incomingSuccessAt = result.lastSuccessAt ?? nowMs;
    const existingPrior = slotPersisted.get(slotKey);
    // On non-forced refreshes, never let an older snapshot (e.g. stale transcript)
    // overwrite a newer lastSuccessAt already cached in this slot.
    const accountId = normalizeAccountId(result.accountId ?? result.accountEmail);
    if (!manual && existingPrior && existingPrior.accountId === accountId && incomingSuccessAt < existingPrior.lastSuccessAt) {
      attempts.set(slotKey, { lastAttemptAt: nowMs, lastOk: true, consecutiveFailures: 0 });
      return getSnapshot(provider.id, target);
    }

    const identityConfidence: IdentityConfidence = accountId
      ? (result.identityConfidence ?? "unconfirmed")
      : "unconfirmed";

    const accountKey = canShareAccountAcrossHosts(accountId, identityConfidence)
      ? makeAccountKey(provider.id, accountId!)
      : undefined;
    const inheritedPlan =
      result.planLabel ?? (accountKey ? accountPlans.get(accountKey) : undefined);

    const isMock = result.provenance === "mock" || result.source === "mock";

    attempts.set(slotKey, {
      lastAttemptAt: nowMs,
      lastOk: true,
      consecutiveFailures: 0,
    });

    if (isMock) {
      const mockSnap: AgentQuotaSnapshot = {
        provider: provider.id,
        hostKey: makeHostKey(target),
        ...(hostLabelOf(target) ? { hostLabel: hostLabelOf(target) } : {}),
        availability: "available",
        provenance: "mock",
        source: "mock",
        ...(result.accountEmail ? { accountEmail: result.accountEmail } : {}),
        ...(accountId ? { accountId } : {}),
        ...(result.accountDisplayLabel ?? result.accountEmail
          ? { accountDisplayLabel: result.accountDisplayLabel ?? result.accountEmail }
          : {}),
        identityConfidence,
        ...(inheritedPlan ? { planLabel: inheritedPlan } : {}),
        windows: result.windows,
        ...(result.credits ? { credits: result.credits } : {}),
        ...(result.resetCreditsCount !== undefined
          ? { resetCreditsCount: result.resetCreditsCount }
          : {}),
        fetchedAt: nowMs,
        lastSuccessAt: incomingSuccessAt,
        lastAttemptAt: nowMs,
        isStale: isSlotStale(provider, target, incomingSuccessAt, result.windows, nowMs),
        ...(target.kind === "remote" ? { connectionState: target.connectionState } : {}),
      };
      liveSnapshots.set(slotKey, mockSnap);
      return mockSnap;
    }

    const sanitized = sanitizePersistedSnapshot({
      provider: provider.id,
      source: result.source,
      planLabel: inheritedPlan,
      accountEmail: result.accountEmail,
      accountDisplayLabel: result.accountDisplayLabel ?? result.accountEmail,
      accountId,
      identityConfidence,
      windows: result.windows,
      credits: result.credits,
      resetCreditsCount: result.resetCreditsCount,
      lastSuccessAt: incomingSuccessAt,
    });

    if (!sanitized) {
      return recordFailure(
        provider.id,
        target,
        slotKey,
        nowMs,
        "Provider returned malformed quota data",
        { availability: "error" },
      );
    }

    const provenance: AgentQuotaSnapshot["provenance"] = result.provenance ?? "live";
    return applyVerifiedAccountSharing(
      provider.id,
      slotKey,
      target,
      sanitized,
      provenance,
      nowMs,
      manual,
    );
  }

  function continueProbeAfterIdentity(
    provider: QuotaProvider,
    target: QuotaTarget,
    slotKey: string,
    manual: boolean,
    epoch: number,
    boundVerifiedAccount: string | undefined,
    opts?: InspectOptions,
  ): Promise<AgentQuotaSnapshot> {
    if (disposed || epoch !== lifecycleEpoch) {
      return Promise.resolve(getSnapshot(provider.id, target));
    }

    const nowMs = clock.now();

    if (boundVerifiedAccount) {
      const sharedKey = makeAccountKey(provider.id, boundVerifiedAccount);
      const shared = accountReports.get(sharedKey);
      const own = slotPersisted.get(slotKey);
      if (shared && (!own || shared.lastSuccessAt > own.lastSuccessAt)) {
        slotPersisted.set(slotKey, shared);
        liveSnapshots.set(slotKey, persistedToSnapshot(shared, target, { provenance: "cached" }));
        void persistIfDirty();
        emitState();
      }
    }

    // 2. Check existing cache freshness for non-manual inspect (except zero-cost local passive Claude).
    const isLocalPassive = Boolean(provider.localPassiveReadOnly && target.kind === "local");
    const force = manual || Boolean(opts?.force);
    const currentSnap = getSnapshot(provider.id, target);

    const cacheHit = currentSnap.availability === "available" && !currentSnap.isStale;
    const verifyLogin = !force && cacheHit && provider.checkAccount;
    if (!force && !isLocalPassive) {
      if (cacheHit && !verifyLogin && !provider.inspectReport) {
        return Promise.resolve(currentSnap);
      }
      // Antigravity manual-only guard: never auto-trigger `agy usage`.
      if (provider.manualOnlySettingAware && settings.antigravityManualQuota) {
        return Promise.resolve(currentSnap);
      }
      // Exponential failure backoff for automatic retries.
      if (isInFailureBackoff(slotKey, nowMs)) {
        return Promise.resolve(currentSnap);
      }
    }

    // 3. In-flight deduplication (same slot).
    const existingFlight = inFlight.get(slotKey);
    if (existingFlight) {
      if (!manual || existingFlight.manual) {
        return existingFlight.promise;
      }
      // Manual refresh supersedes an older automatic fetch.
      existingFlight.abortController.abort();
      inFlight.delete(slotKey);
    }

    // 4. Cross-host verified account deduplication (non-manual only).
    const accountKey = boundVerifiedAccount
      ? makeAccountKey(provider.id, boundVerifiedAccount)
      : undefined;
    if (!manual && accountKey) {
      for (const entry of inFlight.values()) {
        if (entry.accountKey === accountKey) {
          return entry.promise.then(() => getSnapshot(provider.id, target));
        }
      }
    }

    // 5. Launch guarded probe synchronously with monotonic requestSeq + AbortController.
    const seq = nextRequestSeq(slotKey);
    const abortController = new AbortController();

    let rawProbePromise: Promise<ProviderProbeResult | null>;
    try {
      const ctx: ProviderProbeContext = {
        target,
        host,
        manual,
        nowMs,
        signal: abortController.signal,
        settings,
        conversationId: opts?.conversationId ?? currentPaneContext?.conversationId ?? null,
        sessionPath:
          target.kind === "local"
            ? (opts?.sessionPath ?? currentPaneContext?.sessionPath ?? null)
            : null,
      };
      // Run through the same pane-bound host, cancellation signal and
      // request sequence as a full refresh. No email is passed in argv.
      rawProbePromise = verifyLogin
        ? verifyLogin(ctx).then(async (observed): Promise<ProviderProbeResult | null> => {
            if (disposed || abortController.signal.aborted || epoch !== lifecycleEpoch) return null;
            if (observed.state === "signed-out") {
              return { availability: "unavailable", invalidateAccount: true,
                reason: "Sign in on this host to view subscription quota." };
            }
            if (observed.state === "verified" && observed.accountId !== currentSnap.accountId) {
              // A positive identity change is authoritative even if the next
              // quota request fails. Do not fall back to old transcripts.
              forgetAccount(provider.id, slotKey);
              emitState();
              await persistIfDirty();
              if (disposed || abortController.signal.aborted || epoch !== lifecycleEpoch) return null;
              const next = await provider.probe({ ...ctx, manual: true });
              if (next.availability === "available" &&
                  normalizeAccountId(next.accountId ?? next.accountEmail) !== observed.accountId) {
                return { availability: "unavailable", reason: "Account changed while checking quota. Refresh to try again." };
              }
              return next;
            }
            return null;
          })
        : provider.probe(ctx);
    } catch (syncErr) {
      rawProbePromise = Promise.reject(syncErr);
    }

    const promise = rawProbePromise
      .then(async (result) => {
        // Teardown or out-of-order stale response protection.
        if (
          disposed ||
          abortController.signal.aborted ||
          epoch !== lifecycleEpoch ||
          seq < (slotCompletedSeq.get(slotKey) ?? 0)
        ) {
          return getSnapshot(provider.id, target);
        }

        slotCompletedSeq.set(slotKey, seq);
        if (!result) return getSnapshot(provider.id, target);
        const committed = commitProbeResult(
          provider,
          target,
          slotKey,
          result,
          manual,
          clock.now(),
        );
        await persistIfDirty();
        return committed;
      })
      .catch(async (err) => {
        if (
          disposed ||
          abortController.signal.aborted ||
          epoch !== lifecycleEpoch ||
          seq < (slotCompletedSeq.get(slotKey) ?? 0)
        ) {
          return getSnapshot(provider.id, target);
        }
        slotCompletedSeq.set(slotKey, seq);
        const disconnected = target.kind === "remote" && isTransportDisconnectError(err);
        const failed = recordFailure(provider.id, target, slotKey, clock.now(), err, {
          disconnected,
          availability: disconnected ? "disconnected" : "error",
        });
        await persistIfDirty();
        return failed;
      })
      .finally(() => {
        const current = inFlight.get(slotKey);
        if (current && current.requestSeq === seq) {
          inFlight.delete(slotKey);
        }
        if (!disposed && epoch === lifecycleEpoch) {
          emitState();
        }
      });

    inFlight.set(slotKey, {
      promise,
      requestSeq: seq,
      manual,
      accountKey,
      abortController,
    });
    emitState();
    return promise;
  }

  function runProbe(
    providerId: AgentQuotaProviderId,
    target: QuotaTarget,
    manual: boolean,
    opts?: InspectOptions,
  ): Promise<AgentQuotaSnapshot> {
    if (disposed) {
      return Promise.resolve(getSnapshot(providerId, target));
    }
    const provider = registry.get(providerId);
    if (!provider) {
      return Promise.resolve(
        emptySnapshot(providerId, target, "unavailable", {
          reason: `Unknown provider "${providerId}"`,
        }),
      );
    }

    // STRICT remote disconnect / connecting boundary: NEVER run local fallback!
    if (target.kind === "remote" && target.connectionState !== "connected") {
      return Promise.resolve(getSnapshot(providerId, target));
    }

    const slotKey = makeSlotKey(providerId, target);
    const epoch = lifecycleEpoch;

    // Fast same-slot in-flight dedup before any passive identity check.
    const activeFlight = inFlight.get(slotKey);
    if (activeFlight && (!manual || activeFlight.manual)) {
      return activeFlight.promise;
    }

    // 1. Bind verified identity synchronously whenever possible to avoid microtask yield races.
    const syncIdentity = tryBindVerifiedIdentitySync(provider, target, slotKey);
    if (syncIdentity.done) {
      return continueProbeAfterIdentity(
        provider,
        target,
        slotKey,
        manual,
        epoch,
        syncIdentity.accountId,
        opts,
      );
    }

    // Coalesce concurrent non-manual async identity checks without flipping isRefreshing.
    if (!manual) {
      const existingPending = pendingInspect.get(slotKey);
      if (existingPending) return existingPending;
    }

    const pending = finishBindVerifiedIdentityAsync(
      provider,
      target,
      slotKey,
      epoch,
      syncIdentity.hintsPromise,
    )
      .then((boundAccount) =>
        continueProbeAfterIdentity(
          provider,
          target,
          slotKey,
          manual,
          epoch,
          boundAccount,
          opts,
        ),
      )
      .finally(() => {
        if (pendingInspect.get(slotKey) === pending) {
          pendingInspect.delete(slotKey);
        }
      });

    if (!manual) {
      pendingInspect.set(slotKey, pending);
    }
    return pending;
  }

  function observeViewportText(
    text: string,
    target: QuotaTarget = currentTarget,
  ): boolean {
    if (disposed || !text) return false;
    let changed = false;

    for (const provider of registry.list()) {
      if (!provider.parseViewportBanner) continue;
      const obs = provider.parseViewportBanner(text);
      if (!obs) continue;
      const accountId = normalizeAccountId(obs.accountId ?? obs.email);
      const confidence: IdentityConfidence = obs.confidence ?? (accountId ? "verified" : "unconfirmed");
      if (!canShareAccountAcrossHosts(accountId, confidence)) continue;

      const slotKey = makeSlotKey(provider.id, target);
      const accountKey = makeAccountKey(provider.id, accountId!);

      if (hostAccounts.get(slotKey) !== accountId) {
        hostAccounts.set(slotKey, accountId!);
        changed = true;
      }

      if (obs.planLabel && accountPlans.get(accountKey) !== obs.planLabel) {
        accountPlans.set(accountKey, obs.planLabel);
        changed = true;
      }

      // Update shared accountReport plan (supports upgrades AND downgrades).
      const shared = accountReports.get(accountKey);
      if (shared) {
        const nextPlan = obs.planLabel ?? shared.planLabel;
        if (nextPlan !== shared.planLabel || (obs.email && obs.email !== shared.accountEmail)) {
          const updated: PersistedQuotaSnapshot = {
            ...shared,
            ...(nextPlan ? { planLabel: nextPlan } : {}),
            ...(obs.email ? { accountEmail: obs.email, accountDisplayLabel: obs.email } : {}),
            accountId: accountId!,
            identityConfidence: "verified",
          };
          accountReports.set(accountKey, updated);
          changed = true;
        }
      }

      // Propagate to current slot and all other slots bound to this verified account.
      const latestShared = accountReports.get(accountKey);
      for (const [candidateSlot, boundEmail] of hostAccounts.entries()) {
        if (boundEmail !== accountId) continue;
        if (candidateSlot.split("@")[0] !== provider.id) continue;

        const existing = slotPersisted.get(candidateSlot);
        const base = existing ?? latestShared;
        if (!base) continue;

        const nextPlan = obs.planLabel ?? base.planLabel;
        const needsUpdate =
          !existing ||
          base.planLabel !== nextPlan ||
          base.accountId !== accountId ||
          (obs.email && base.accountEmail !== obs.email);

        if (needsUpdate) {
          const updated: PersistedQuotaSnapshot = {
            ...base,
            ...(nextPlan ? { planLabel: nextPlan } : {}),
            ...(obs.email ? { accountEmail: obs.email, accountDisplayLabel: obs.email } : {}),
            accountId: accountId!,
            identityConfidence: "verified",
          };
          slotPersisted.set(candidateSlot, updated);
          const prevLive = liveSnapshots.get(candidateSlot);
          if (prevLive) {
            liveSnapshots.set(candidateSlot, {
              ...prevLive,
              ...(nextPlan ? { planLabel: nextPlan } : {}),
              ...(obs.email ? { accountEmail: obs.email, accountDisplayLabel: obs.email } : {}),
              accountId: accountId!,
              identityConfidence: "verified",
            });
          }
          changed = true;
        }
      }
    }

    if (changed) {
      void persistIfDirty();
      emitState();
    }
    return changed;
  }

  function stopForegroundTick(): void {
    if (tickHandle !== null) {
      clock.clearInterval(tickHandle);
      tickHandle = null;
    }
  }

  function reconcileForegroundTick(): void {
    stopForegroundTick();
    if (disposed || !enabled || !visible || !focused) return;
    const intervalMs = Math.max(1_000, settings.foregroundTickMs);
    const epoch = lifecycleEpoch;
    tickHandle = clock.setInterval(() => {
      if (disposed || !enabled || !visible || !focused || epoch !== lifecycleEpoch) {
        stopForegroundTick();
        return;
      }
      // Relative ages and reset countdowns also change on cache hits.
      emitState();
      void pollViewportBanner(currentPaneContext, epoch);
      void inspectAll(currentTarget);
    }, intervalMs);
  }

  async function pollViewportBanner(
    pane: HostPaneContext | null,
    epoch: number,
  ): Promise<void> {
    if (!pane?.readViewportText || disposed || !enabled || epoch !== lifecycleEpoch) return;
    try {
      const text = await pane.readViewportText();
      if (text && !disposed && enabled && epoch === lifecycleEpoch) {
        observeViewportText(text, pane.target);
      }
    } catch {
      // Passive viewport read is best-effort.
    }
  }

  function handlePaneChange(pane: HostPaneContext | null): void {
    if (disposed || !enabled) return;
    currentPaneContext = pane;
    if (pane) {
      currentTarget = pane.target;
      activeProvider = pane.activeProvider ?? null;
      const epoch = lifecycleEpoch;
      void pollViewportBanner(pane, epoch);
      if (visible && focused) {
        void inspectAll(pane.target);
      }
    } else {
      activeProvider = null;
    }
    emitState();
  }

  async function hydrateFromStorage(): Promise<void> {
    if (disposed || !host.storage) {
      hydrated = true;
      return;
    }
    if (hydratePromise) return hydratePromise;
    const epoch = lifecycleEpoch;
    hydratePromise = (async () => {
      let raw: string | null = null;
      try {
        raw = await host.storage!.read();
      } catch {
        hydrated = true;
        return;
      }
      if (disposed || epoch !== lifecycleEpoch) return;
      const loaded = deserializePersistedCache(raw, {
        allowedProviders: registry.ids().length > 0 ? new Set(registry.ids()) : undefined,
      });
      for (const [k, v] of Object.entries(loaded.slots)) {
        const existing = slotPersisted.get(k);
        if (!existing || v.lastSuccessAt > existing.lastSuccessAt) {
          slotPersisted.set(k, v);
        }
      }
      for (const [k, v] of Object.entries(loaded.hostAccounts)) {
        if (!hostAccounts.has(k)) hostAccounts.set(k, v);
      }
      for (const [k, v] of Object.entries(loaded.accountReports)) {
        const existing = accountReports.get(k);
        if (!existing || v.lastSuccessAt > existing.lastSuccessAt) {
          accountReports.set(k, v);
        }
      }
      for (const [k, v] of Object.entries(loaded.accountPlans)) {
        if (!accountPlans.has(k)) accountPlans.set(k, v);
      }
      for (const [k, v] of Object.entries(loaded.lastAttempts)) {
        if (!attempts.has(k)) {
          attempts.set(k, {
            lastAttemptAt: v.timestamp,
            lastOk: v.ok,
            consecutiveFailures: v.ok ? 0 : 1,
          });
        }
      }
      try {
        lastWrittenJson = serializePersistedCache(buildPersistedCache());
      } catch {
        lastWrittenJson = null;
      }
      hydrated = true;
      emitState();
    })().finally(() => {
      hydratePromise = null;
    });
    return hydratePromise;
  }

  function enable(): void {
    if (disposed || enabled) return;
    enabled = true;
    lifecycleEpoch += 1;
    const epoch = lifecycleEpoch;

    if (host.getActivePane) {
      const active = host.getActivePane();
      if (active) {
        currentPaneContext = active;
        currentTarget = active.target;
        activeProvider = active.activeProvider ?? null;
      }
    }

    if (host.subscribePaneChange) {
      unsubPane = host.subscribePaneChange((pane) => handlePaneChange(pane));
    }
    if (host.subscribeWindowFocus) {
      unsubFocus = host.subscribeWindowFocus((isFocused) => {
        if (disposed || !enabled || epoch !== lifecycleEpoch) return;
        setWindowFocused(isFocused);
      });
    }

    if (!hydrated) {
      void hydrateFromStorage();
    }
    reconcileForegroundTick();
    emitState();
  }

  function disable(): void {
    if (!enabled) return;
    enabled = false;
    lifecycleEpoch += 1;

    stopForegroundTick();

    if (unsubPane) {
      try {
        unsubPane();
      } finally {
        unsubPane = null;
      }
    }
    if (unsubFocus) {
      try {
        unsubFocus();
      } finally {
        unsubFocus = null;
      }
    }

    // Abort and drop all in-flight tasks immediately.
    for (const entry of inFlight.values()) {
      entry.abortController.abort();
    }
    inFlight.clear();
    pendingInspect.clear();

    emitState();
  }

  function dispose(): void {
    if (disposed) return;
    disable();
    disposed = true;
    stateListeners.clear();
  }

  function setVisible(nextVisible: boolean): void {
    if (disposed || visible === nextVisible) return;
    visible = nextVisible;
    reconcileForegroundTick();
    if (enabled && visible && focused) {
      void inspectAll(currentTarget);
    }
    emitState();
  }

  function setWindowFocused(nextFocused: boolean): void {
    if (disposed || focused === nextFocused) return;
    focused = nextFocused;
    reconcileForegroundTick();
    if (enabled && visible && focused) {
      void inspectAll(currentTarget);
    }
    emitState();
  }

  function setTarget(
    target: QuotaTarget,
    paneContext?: Partial<Omit<HostPaneContext, "target">>,
  ): void {
    if (disposed) return;
    currentTarget = target;
    if (paneContext) {
      currentPaneContext = {
        target,
        activeProvider: paneContext.activeProvider ?? activeProvider,
        conversationId: paneContext.conversationId ?? null,
        sessionPath: target.kind === "local" ? (paneContext.sessionPath ?? null) : null,
        readViewportText: paneContext.readViewportText,
      };
      if (paneContext.activeProvider !== undefined) {
        activeProvider = paneContext.activeProvider;
      }
    } else {
      currentPaneContext = { target, activeProvider };
    }
    emitState();
  }

  function setSettings(patch: Partial<AgentQuotaSettings>): void {
    if (disposed) return;
    const prevManualOnly = settings.antigravityManualQuota;
    const prevTick = settings.foregroundTickMs;
    if (patch.cacheTtlMs !== undefined) customCacheTtlExplicit = true;
    settings = { ...settings, ...patch };
    if (prevManualOnly && !settings.antigravityManualQuota) {
      for (const [key, snap] of liveSnapshots.entries()) {
        if (snap.availability === "awaiting_manual_trigger") {
          liveSnapshots.delete(key);
        }
      }
    }
    if (prevTick !== settings.foregroundTickMs) {
      reconcileForegroundTick();
    }
    emitState();
    if (enabled && visible && focused && prevManualOnly && !settings.antigravityManualQuota) {
      void inspectAll(currentTarget);
    }
  }

  function inspect(
    provider: AgentQuotaProviderId,
    target: QuotaTarget = currentTarget,
    opts?: InspectOptions,
  ): Promise<AgentQuotaSnapshot> {
    return runProbe(provider, target, false, opts);
  }

  async function inspectAll(
    target: QuotaTarget = currentTarget,
  ): Promise<Record<string, AgentQuotaSnapshot>> {
    const providers = registry.list();
    const results = await Promise.all(
      providers.map(async (p) => [p.id, await runProbe(p.id, target, false)] as const),
    );
    return Object.fromEntries(results);
  }

  function refresh(
    provider: AgentQuotaProviderId,
    target: QuotaTarget = currentTarget,
    opts?: Omit<InspectOptions, "force">,
  ): Promise<AgentQuotaSnapshot> {
    return runProbe(provider, target, true, opts);
  }

  async function refreshAll(
    target: QuotaTarget = currentTarget,
    opts?: RefreshAllOptions,
  ): Promise<Record<string, AgentQuotaSnapshot>> {
    const includeManualOnly = opts?.includeManualOnly ?? false;
    const providers = registry.list();
    const results = await Promise.all(
      providers.map(async (p) => {
        if (p.manualOnlySettingAware && settings.antigravityManualQuota && !includeManualOnly) {
          return [p.id, getSnapshot(p.id, target)] as const;
        }
        return [p.id, await runProbe(p.id, target, true)] as const;
      }),
    );
    return Object.fromEntries(results);
  }

  function subscribe(listener: (state: AgentQuotaViewState) => void): () => void {
    if (disposed) return () => {};
    stateListeners.add(listener);
    return () => {
      stateListeners.delete(listener);
    };
  }

  if (options.initialEnabled) {
    enable();
  }

  return {
    isEnabled: () => enabled,
    isDisposed: () => disposed,
    enable,
    disable,
    dispose,
    setVisible,
    setWindowFocused,
    setTarget,
    setSettings,
    hydrateFromStorage,
    inspect,
    inspectAll,
    refresh,
    refreshAll,
    observeViewportText,
    getSnapshot,
    isRefreshing,
    getState,
    subscribe,
    getProviderRegistry: () => registry,
  };
}
