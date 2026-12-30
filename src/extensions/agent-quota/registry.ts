// Reactive pluggable Quota Provider registry for OMG 1.x Agent Quota.
//
// Combines bundled built-in providers (Codex, Claude, Antigravity) with
// externally registered plugin providers (`registerQuotaProvider` or
// declarative `ExtensionDescriptor.quotaProviders`).
//
// Returning `null` or `{ status: "unavailable" }` (or `availability: "unavailable"`)
// from `ExternalQuotaProvider.fetch` automatically hides the provider from the
// vertical Quota Inspector column.

import { computed, signal } from "nsh";
import type { IconName } from "../../ui/icons";
import { DEFAULT_QUOTA_TTL_MS } from "./format";
import {
  antigravityQuotaProvider,
  claudeQuotaProvider,
  codexQuotaProvider,
} from "./providers/index";
import type {
  AgentQuotaHost,
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  ExecResult,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaAvailability,
  QuotaProvider,
  QuotaTarget,
  RunCommandOptions,
} from "./types";

/** Context passed to `ExternalQuotaProvider.fetch`. */
export interface QuotaFetchContext {
  readonly target: QuotaTarget;
  readonly host: AgentQuotaHost;
  readonly manual: boolean;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  /** Runs a non-interactive argv command scoped strictly to `target` (never falls back local). */
  readonly runCommand: (
    argv: readonly string[],
    options?: RunCommandOptions,
  ) => Promise<ExecResult | null>;
}

/** Return value accepted from `ExternalQuotaProvider.fetch`.
 * Returning `null` or `status: "unavailable"` auto-hides the provider. */
export type ExternalQuotaResult =
  | (AgentQuotaSnapshot & { readonly status?: QuotaAvailability })
  | { readonly status: "unavailable"; readonly reason?: string }
  | null;

/** Public plugin contract for contributing custom quota providers to the Quota Inspector. */
export interface ExternalQuotaProvider {
  readonly id: AgentQuotaProviderId;
  readonly title: string;
  /** Optional Lucide icon name from `src/ui/icons.ts` (defaults to `"sparkles"`). */
  readonly icon?: IconName;
  /** Sort order in the vertical stack (built-ins: Codex=10, Claude=20, Antigravity=30; plugins default 100). */
  readonly order?: number;
  /** Freshness cache TTL in ms (defaults to 15 minutes). */
  readonly ttlMs?: number;
  fetch(ctx: QuotaFetchContext): Promise<ExternalQuotaResult> | ExternalQuotaResult;
}

/** Metadata + adapted runtime provider entry exposed by `registeredQuotaProviders()`. */
export interface RegisteredQuotaProvider {
  readonly id: AgentQuotaProviderId;
  readonly title: string;
  readonly icon?: IconName;
  readonly order: number;
  readonly source: "builtin" | "external";
  readonly provider: QuotaProvider;
}

interface ExternalProviderEntry {
  readonly token: symbol;
  readonly seq: number;
  readonly external: ExternalQuotaProvider;
  readonly enabled: () => boolean;
  readonly registered: RegisteredQuotaProvider;
}

const DEFAULT_EXTERNAL_ORDER = 100;

const BUILTIN_REGISTERED: readonly RegisteredQuotaProvider[] = [
  {
    id: codexQuotaProvider.id,
    title: codexQuotaProvider.displayName,
    order: 10,
    source: "builtin",
    provider: codexQuotaProvider,
  },
  {
    id: claudeQuotaProvider.id,
    title: claudeQuotaProvider.displayName,
    order: 20,
    source: "builtin",
    provider: claudeQuotaProvider,
  },
  {
    id: antigravityQuotaProvider.id,
    title: antigravityQuotaProvider.displayName,
    order: 30,
    source: "builtin",
    provider: antigravityQuotaProvider,
  },
];

function adaptExternalQuotaProvider(ext: ExternalQuotaProvider): QuotaProvider {
  const ttlMs =
    typeof ext.ttlMs === "number" && Number.isFinite(ext.ttlMs) && ext.ttlMs > 0
      ? Math.round(ext.ttlMs)
      : DEFAULT_QUOTA_TTL_MS;

  return {
    id: ext.id,
    displayName: ext.title,
    defaultTtlMs: ttlMs,
    async probe(ctx: ProviderProbeContext): Promise<ProviderProbeResult> {
      const fetchCtx: QuotaFetchContext = {
        target: ctx.target,
        host: ctx.host,
        manual: ctx.manual,
        nowMs: ctx.nowMs,
        signal: ctx.signal,
        runCommand: (argv, opts) =>
          ctx.host.runCommand(ctx.target, argv, {
            ...opts,
            signal: opts?.signal ?? ctx.signal,
          }),
      };

      const result = await ext.fetch(fetchCtx);
      if (!result) {
        return { availability: "unavailable", invalidateAccount: true };
      }

      const status = "status" in result ? result.status : undefined;
      if (status === "unavailable") {
        return {
          availability: "unavailable",
          invalidateAccount: true,
          ...(typeof result.reason === "string" && result.reason.trim()
            ? { reason: result.reason }
            : {}),
        };
      }

      if (!("availability" in result)) {
        return { availability: "unavailable", invalidateAccount: true };
      }

      const availability = status ?? result.availability;
      if (availability === "unavailable") {
        return {
          availability: "unavailable",
          invalidateAccount: true,
          ...(result.reason ? { reason: result.reason } : {}),
        };
      }

      return {
        availability,
        source: result.source ?? "cli",
        provenance: result.provenance ?? "live",
        ...(result.accountEmail ? { accountEmail: result.accountEmail } : {}),
        ...(result.accountId ? { accountId: result.accountId } : {}),
        ...(result.accountDisplayLabel ? { accountDisplayLabel: result.accountDisplayLabel } : {}),
        ...(result.identityConfidence ? { identityConfidence: result.identityConfidence } : {}),
        ...(result.planLabel ? { planLabel: result.planLabel } : {}),
        windows: result.windows,
        ...(result.credits ? { credits: result.credits } : {}),
        ...(result.resetCreditsCount !== undefined
          ? { resetCreditsCount: result.resetCreditsCount }
          : {}),
        lastSuccessAt: result.lastSuccessAt ?? result.fetchedAt ?? ctx.nowMs,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.claudeStatusLineState
          ? { claudeStatusLineState: result.claudeStatusLineState }
          : {}),
        ...(result.connectionState === "disconnected" || availability === "disconnected"
          ? { disconnected: true }
          : {}),
      };
    },
  };
}

const externalEntries = signal<readonly ExternalProviderEntry[]>([]);
let entrySeq = 0;

function sameRegisteredList(
  a: readonly RegisteredQuotaProvider[],
  b: readonly RegisteredQuotaProvider[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Registers an external quota provider reactively.
 * Returns an idempotent disposer that cleanly removes the provider.
 */
export function registerQuotaProvider(
  provider: ExternalQuotaProvider,
  enabled: () => boolean = () => true,
): () => void {
  const id = provider.id?.trim();
  const title = provider.title?.trim();
  if (!id || !title || typeof provider.fetch !== "function") {
    throw new Error(`Invalid quota provider registration: ${String(provider?.id)}`);
  }

  const order =
    typeof provider.order === "number" && Number.isFinite(provider.order)
      ? provider.order
      : DEFAULT_EXTERNAL_ORDER;
  const normalized: ExternalQuotaProvider = { ...provider, id, title, order };
  const token = Symbol(`quota-provider:${id}`);
  const seq = ++entrySeq;
  const registered: RegisteredQuotaProvider = {
    id,
    title,
    ...(provider.icon ? { icon: provider.icon } : {}),
    order,
    source: "external",
    provider: adaptExternalQuotaProvider(normalized),
  };

  const entry: ExternalProviderEntry = {
    token,
    seq,
    external: normalized,
    enabled,
    registered,
  };

  externalEntries.update((items) => [...items, entry]);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    externalEntries.update((items) => items.filter((item) => item.token !== token));
  };
}

/** Reactive list combining built-in and currently enabled external quota providers,
 * sorted deterministically by `order` ascending then registration sequence. */
export const registeredQuotaProviders = computed<readonly RegisteredQuotaProvider[]>(() => {
  const byId = new Map<AgentQuotaProviderId, { item: RegisteredQuotaProvider; seq: number }>();
  for (let i = 0; i < BUILTIN_REGISTERED.length; i++) {
    const item = BUILTIN_REGISTERED[i]!;
    byId.set(item.id, { item, seq: i });
  }
  for (const entry of externalEntries()) {
    if (!entry.enabled()) continue;
    byId.set(entry.registered.id, {
      item: entry.registered,
      seq: BUILTIN_REGISTERED.length + entry.seq,
    });
  }
  return Array.from(byId.values())
    .sort((a, b) => a.item.order - b.item.order || a.seq - b.seq || a.item.id.localeCompare(b.item.id))
    .map((x) => x.item);
}, { equals: sameRegisteredList });

const registeredById = computed<ReadonlyMap<AgentQuotaProviderId, RegisteredQuotaProvider>>(
  () => new Map(registeredQuotaProviders().map((item) => [item.id, item])),
);

/** Reactive metadata lookup for rendering custom provider titles, icons, and order. */
export function quotaProviderMeta(
  id: AgentQuotaProviderId,
): RegisteredQuotaProvider | undefined {
  return registeredById().get(id);
}
