// Strictly token-free persisted cache codec (schema v1), secret scrubber,
// dirty-check serializer, and optional legacy OMG Apple-Reference-Date importer.

import {
  buildQuotaWindow,
  canShareAccountAcrossHosts,
  formatPlanLabel,
  isFiniteNumber,
  makeAccountKey,
  normalizeAccountId,
  parseTimestampToMs,
} from "./format";
import type {
  AgentQuotaCredit,
  AgentQuotaProviderId,
  AgentQuotaWindow,
  IdentityConfidence,
  PersistedAttemptRecord,
  PersistedQuotaCacheV1,
  PersistedQuotaSnapshot,
  QuotaSource,
} from "./types";

export const PERSISTED_CACHE_VERSION = 1 as const;

const ALLOWED_SOURCES = new Set<QuotaSource>(["cli", "local_transcript", "status_line", "omg_seed"]);
const ALLOWED_CONFIDENCE = new Set<IdentityConfidence>(["verified", "inferred", "unconfirmed"]);
const ALLOWED_WINDOW_KINDS = new Set<AgentQuotaWindow["kind"]>(["session", "weekly", "other"]);

export const FORBIDDEN_PERSISTENCE_KEYS = new Set<string>([
  "token",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "apikey",
  "api_key",
  "oauth",
  "oauthtoken",
  "oauth_token",
  "cookie",
  "cookies",
  "authorization",
  "secret",
  "password",
  "credential",
  "credentials",
  "stderr",
  "stdout",
  "rawstderr",
  "rawstdout",
  "env",
  "headers",
  "stack",
]);

const FORBIDDEN_SECRET_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i },
  { name: "openai_or_anthropic_key", re: /\bsk-[A-Za-z0-9_-]{8,}/ },
  { name: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{12,}/ },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{16,}/ },
  { name: "jwt_token", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/ },
  { name: "gitlab_token", re: /\bglpat-[A-Za-z0-9_-]{8,}/i },
  { name: "credential_assignment", re: /\b(?:api.?key|secret|password|token)\s*[:=]/i },
  { name: "auth_header", re: /\bAuthorization\s*:/i },
  { name: "cookie_header", re: /\b(?:Set-)?Cookie\s*:/i },
  { name: "oauth_secret_field", re: /\b(?:refresh_token|access_token|oauth_token|client_secret)\b/i },
];

export function containsForbiddenSecret(text: string): boolean {
  for (const { re } of FORBIDDEN_SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

/**
 * Redacts potential secrets/tokens and collapses multiline noise/stack traces
 * so raw stderr or credentials never enter snapshots, UI strings, or logs.
 */
export function redactErrorMessage(raw: unknown, maxLen = 220): string {
  let text =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : raw == null
          ? ""
          : String(raw);
  // Keep first non-empty line only (drop stack traces).
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  text = firstLine ?? "";
  if (!text) return "Quota check failed";
  text = text
    .replace(/\b(?:Authorization|Set-Cookie|Cookie)\s*:\s*[^;\r\n]+/gi, "[REDACTED]")
    .replace(/\b(?:Authorization|Set-Cookie|Cookie)\s*:/gi, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]+/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]+/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, "[REDACTED]")
    .replace(/\b(?:refresh_token|access_token|oauth_token|api_key|client_secret)\s*[:=]\s*\S+/gi, "[REDACTED]")
    .replace(/\b(?:refresh_token|access_token|oauth_token|api_key|client_secret)\b/gi, "[REDACTED]");
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 1)}…`;
  }
  return text;
}

function safeCleanString(raw: unknown, maxLen = 160): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  if (containsForbiddenSecret(trimmed)) return undefined;
  return trimmed;
}

function sanitizeWindow(
  raw: unknown,
  options?: { readonly acceptAppleReferenceDate?: boolean },
): AgentQuotaWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = safeCleanString(obj.id, 120);
  const label = safeCleanString(obj.label, 120);
  if (!id || !label) return null;
  const shortLabel = typeof obj.shortLabel === "string" && !containsForbiddenSecret(obj.shortLabel)
    ? obj.shortLabel.trim().slice(0, 60)
    : "";
  const kind: AgentQuotaWindow["kind"] =
    typeof obj.kind === "string" && ALLOWED_WINDOW_KINDS.has(obj.kind as AgentQuotaWindow["kind"])
      ? (obj.kind as AgentQuotaWindow["kind"])
      : "other";
  const group = safeCleanString(obj.group, 80);
  const isEnabled = typeof obj.isEnabled === "boolean" ? obj.isEnabled : true;
  const usedPercent = isFiniteNumber(obj.usedPercent) ? obj.usedPercent : undefined;
  const resetsAt = parseTimestampToMs(obj.resetsAt, options);
  return buildQuotaWindow({
    id,
    label,
    shortLabel,
    kind,
    group,
    isEnabled,
    usedPercent,
    resetsAt,
  });
}

function sanitizeCredit(raw: unknown): AgentQuotaCredit | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const label = safeCleanString(obj.label, 60);
  const value = safeCleanString(obj.value, 60);
  if (!label || !value) return undefined;
  const detail = safeCleanString(obj.detail, 120);
  return detail ? { label, value, detail } : { label, value };
}

export function sanitizePersistedSnapshot(
  raw: unknown,
  options?: {
    readonly acceptAppleReferenceDate?: boolean;
    readonly allowedProviders?: ReadonlySet<string>;
  },
): PersistedQuotaSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const provider = safeCleanString(obj.provider, 64) as AgentQuotaProviderId | undefined;
  if (!provider) return null;
  if (options?.allowedProviders && !options.allowedProviders.has(provider)) return null;

  // Never persist mock data.
  if (obj.source === "mock" || obj.provenance === "mock") return null;
  const source: QuotaSource | undefined =
    typeof obj.source === "string" && ALLOWED_SOURCES.has(obj.source as QuotaSource)
      ? (obj.source as QuotaSource)
      : undefined;

  const lastSuccessAt = parseTimestampToMs(obj.lastSuccessAt ?? obj.readAt, options);
  if (lastSuccessAt === undefined) return null;

  const rawWindows = Array.isArray(obj.windows) ? obj.windows : [];
  const windows: AgentQuotaWindow[] = [];
  for (const item of rawWindows) {
    const win = sanitizeWindow(item, options);
    if (win) windows.push(win);
  }
  if (windows.length === 0) return null;

  const accountEmailRaw = safeCleanString(obj.accountEmail, 160);
  const accountId = normalizeAccountId(safeCleanString(obj.accountId, 160) ?? accountEmailRaw);
  const accountEmail = accountEmailRaw && normalizeAccountId(accountEmailRaw) ? accountEmailRaw : undefined;
  const rawConfidence = obj.identityConfidence;
  let identityConfidence: IdentityConfidence =
    typeof rawConfidence === "string" && ALLOWED_CONFIDENCE.has(rawConfidence as IdentityConfidence)
      ? (rawConfidence as IdentityConfidence)
      : accountId
        ? "inferred"
        : "unconfirmed";
  if (!accountId) {
    identityConfidence = "unconfirmed";
  }

  const accountDisplayLabel =
    safeCleanString(obj.accountDisplayLabel, 160) ?? accountEmail;
  const planLabel = safeCleanString(formatPlanLabel(obj.planLabel), 64);
  const credits = sanitizeCredit(obj.credits);
  const resetCreditsCount =
    isFiniteNumber(obj.resetCreditsCount) &&
    Number.isInteger(obj.resetCreditsCount) &&
    obj.resetCreditsCount > 0
      ? obj.resetCreditsCount
      : undefined;

  return {
    provider,
    ...(source ? { source } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountDisplayLabel ? { accountDisplayLabel } : {}),
    ...(accountId ? { accountId } : {}),
    identityConfidence,
    windows,
    ...(credits ? { credits } : {}),
    ...(resetCreditsCount !== undefined ? { resetCreditsCount } : {}),
    lastSuccessAt,
  };
}

export function createEmptyPersistedCache(): PersistedQuotaCacheV1 {
  return {
    version: PERSISTED_CACHE_VERSION,
    slots: {},
    hostAccounts: {},
    accountReports: {},
    accountPlans: {},
    lastAttempts: {},
  };
}

function sortedRecord<T>(input: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(input).sort()) {
    out[key] = input[key]!;
  }
  return out;
}

/**
 * Produces canonical, strictly whitelisted, token-free JSON for storage.
 * Throws if any secret pattern were ever detected after sanitization.
 */
export function serializePersistedCache(cache: PersistedQuotaCacheV1): string {
  const slots: Record<string, PersistedQuotaSnapshot> = {};
  for (const [slotKey, snap] of Object.entries(cache.slots)) {
    const cleanKey = safeCleanString(slotKey, 160);
    if (!cleanKey) continue;
    const clean = sanitizePersistedSnapshot(snap);
    if (clean && clean.provider === cleanKey.split("@")[0]) slots[cleanKey] = clean;
  }

  const hostAccounts: Record<string, string> = {};
  for (const [slotKey, email] of Object.entries(cache.hostAccounts)) {
    const cleanKey = safeCleanString(slotKey, 160);
    const norm = normalizeAccountId(email);
    if (cleanKey && norm && !containsForbiddenSecret(norm)) {
      hostAccounts[cleanKey] = norm;
    }
  }

  const accountReports: Record<string, PersistedQuotaSnapshot> = {};
  for (const [accountKey, snap] of Object.entries(cache.accountReports)) {
    const cleanKey = safeCleanString(accountKey, 200);
    if (!cleanKey) continue;
    const clean = sanitizePersistedSnapshot(snap);
    // STRICT invariant: ONLY verified accounts enter shared accountReports.
    if (clean && canShareAccountAcrossHosts(clean.accountId, clean.identityConfidence) &&
        cleanKey === makeAccountKey(clean.provider, clean.accountId!)) {
      accountReports[cleanKey] = clean;
    }
  }

  const accountPlans: Record<string, string> = {};
  for (const [accountKey, plan] of Object.entries(cache.accountPlans)) {
    const cleanKey = safeCleanString(accountKey, 200);
    const cleanPlan = safeCleanString(formatPlanLabel(plan), 64);
    if (cleanKey && cleanPlan) {
      accountPlans[cleanKey] = cleanPlan;
    }
  }

  const lastAttempts: Record<string, PersistedAttemptRecord> = {};
  for (const [slotKey, attempt] of Object.entries(cache.lastAttempts)) {
    const cleanKey = safeCleanString(slotKey, 160);
    if (!cleanKey || !attempt || !isFiniteNumber(attempt.timestamp) || attempt.timestamp <= 0) {
      continue;
    }
    lastAttempts[cleanKey] = {
      timestamp: Math.round(attempt.timestamp),
      ok: Boolean(attempt.ok),
    };
  }

  const cleanCache: PersistedQuotaCacheV1 = {
    version: PERSISTED_CACHE_VERSION,
    slots: sortedRecord(slots),
    hostAccounts: sortedRecord(hostAccounts),
    accountReports: sortedRecord(accountReports),
    accountPlans: sortedRecord(accountPlans),
    lastAttempts: sortedRecord(lastAttempts),
  };

  const json = JSON.stringify(cleanCache);
  const audit = assertNoSecretsInSerializedCache(json);
  if (!audit.ok) {
    throw new Error(`Refusing to persist cache containing forbidden fields: ${audit.violations.join(", ")}`);
  }
  return json;
}

/**
 * Parses and validates v1 cache JSON, dropping malformed/unrecognized entries
 * and reconciling newest lastSuccessAt across matching verified accounts.
 */
export function deserializePersistedCache(
  rawJson: string | null | undefined,
  options?: { readonly allowedProviders?: ReadonlySet<string> },
): PersistedQuotaCacheV1 {
  const empty = createEmptyPersistedCache();
  if (typeof rawJson !== "string" || !rawJson.trim()) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const root = parsed as Record<string, unknown>;
  if (root.version !== PERSISTED_CACHE_VERSION) return empty;

  const slots: Record<string, PersistedQuotaSnapshot> = {};
  if (root.slots && typeof root.slots === "object") {
    for (const [key, value] of Object.entries(root.slots as Record<string, unknown>)) {
      const cleanKey = safeCleanString(key, 160);
      if (!cleanKey) continue;
      const clean = sanitizePersistedSnapshot(value, options);
      if (clean && clean.provider === cleanKey.split("@")[0]) slots[cleanKey] = clean;
    }
  }

  const hostAccounts: Record<string, string> = {};
  if (root.hostAccounts && typeof root.hostAccounts === "object") {
    for (const [key, value] of Object.entries(root.hostAccounts as Record<string, unknown>)) {
      const cleanKey = safeCleanString(key, 160);
      const norm = normalizeAccountId(value);
      if (cleanKey && norm && !containsForbiddenSecret(norm)) hostAccounts[cleanKey] = norm;
    }
  }

  const accountReports: Record<string, PersistedQuotaSnapshot> = {};
  if (root.accountReports && typeof root.accountReports === "object") {
    for (const [key, value] of Object.entries(root.accountReports as Record<string, unknown>)) {
      const cleanKey = safeCleanString(key, 200);
      if (!cleanKey) continue;
      const clean = sanitizePersistedSnapshot(value, options);
      if (clean && canShareAccountAcrossHosts(clean.accountId, clean.identityConfidence) &&
        cleanKey === makeAccountKey(clean.provider, clean.accountId!)) {
        accountReports[cleanKey] = clean;
      }
    }
  }

  const accountPlans: Record<string, string> = {};
  if (root.accountPlans && typeof root.accountPlans === "object") {
    for (const [key, value] of Object.entries(root.accountPlans as Record<string, unknown>)) {
      const cleanKey = safeCleanString(key, 200);
      const cleanPlan = safeCleanString(formatPlanLabel(value), 64);
      if (cleanKey && cleanPlan) accountPlans[cleanKey] = cleanPlan;
    }
  }

  const lastAttempts: Record<string, PersistedAttemptRecord> = {};
  if (root.lastAttempts && typeof root.lastAttempts === "object") {
    for (const [key, value] of Object.entries(root.lastAttempts as Record<string, unknown>)) {
      const cleanKey = safeCleanString(key, 160);
      if (!cleanKey || !value || typeof value !== "object") continue;
      const rec = value as Record<string, unknown>;
      const ts = parseTimestampToMs(rec.timestamp);
      if (ts !== undefined) {
        lastAttempts[cleanKey] = { timestamp: ts, ok: Boolean(rec.ok) };
      }
    }
  }

  // Reconcile verified accountReports with bound slots: newest lastSuccessAt wins.
  for (const [slotKey, snap] of Object.entries(slots)) {
    if (canShareAccountAcrossHosts(snap.accountId, snap.identityConfidence)) {
      const accountId = snap.accountId!;
      const accountKey = makeAccountKey(snap.provider, accountId);
      hostAccounts[slotKey] = accountId;
      const existing = accountReports[accountKey];
      if (!existing || snap.lastSuccessAt > existing.lastSuccessAt) {
        accountReports[accountKey] = snap;
      }
    }
  }
  for (const [slotKey, accountId] of Object.entries(hostAccounts)) {
    const existingSlot = slots[slotKey];
    if (existingSlot && existingSlot.identityConfidence !== "verified") {
      delete hostAccounts[slotKey];
      continue;
    }
    const provider = existingSlot?.provider ?? (slotKey.split("@")[0] as AgentQuotaProviderId);
    if (!provider) continue;
    const accountKey = makeAccountKey(provider, accountId);
    const shared = accountReports[accountKey];
    if (shared && (!existingSlot || shared.lastSuccessAt > existingSlot.lastSuccessAt)) {
      const planLabel = shared.planLabel ?? accountPlans[accountKey];
      slots[slotKey] = planLabel ? { ...shared, planLabel } : shared;
    }
  }

  return {
    version: PERSISTED_CACHE_VERSION,
    slots,
    hostAccounts,
    accountReports,
    accountPlans,
    lastAttempts,
  };
}

/**
 * Optional read-only importer for legacy OMG 0.x Swift `quota-cache.json` seeds.
 * Handles Apple Reference Date (+978307200s) and discards <= 0 Unix timestamps.
 */
export function importLegacyOmgSeed(
  rawJson: string | null | undefined,
  options?: { readonly allowedProviders?: ReadonlySet<string> },
): PersistedQuotaCacheV1 {
  const empty = createEmptyPersistedCache();
  if (typeof rawJson !== "string" || !rawJson.trim()) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const root = parsed as Record<string, unknown>;
  const rawReports = (root.reports ?? root.slots) as Record<string, unknown> | undefined;
  const slots: Record<string, PersistedQuotaSnapshot> = {};
  const hostAccounts: Record<string, string> = {};
  const accountReports: Record<string, PersistedQuotaSnapshot> = {};

  if (rawReports && typeof rawReports === "object") {
    for (const [slotKey, value] of Object.entries(rawReports)) {
      const cleanKey = safeCleanString(slotKey, 160);
      if (!cleanKey || !value || typeof value !== "object") continue;
      const obj = value as Record<string, unknown>;
      const provider = safeCleanString(obj.provider ?? cleanKey.split("@")[0], 64);
      if (!provider) continue;
      const patched = {
        ...obj,
        provider,
        source: "omg_seed" as const,
        identityConfidence:
          normalizeAccountId(obj.accountId ?? obj.accountEmail) ? "verified" : "unconfirmed",
      };
      const clean = sanitizePersistedSnapshot(patched, {
        acceptAppleReferenceDate: true,
        allowedProviders: options?.allowedProviders,
      });
      if (!clean) continue;
      slots[cleanKey] = clean;
      if (canShareAccountAcrossHosts(clean.accountId, clean.identityConfidence)) {
        const accountId = clean.accountId!;
        hostAccounts[cleanKey] = accountId;
        const accountKey = makeAccountKey(clean.provider, accountId);
        const existing = accountReports[accountKey];
        if (!existing || clean.lastSuccessAt > existing.lastSuccessAt) {
          accountReports[accountKey] = clean;
        }
      }
    }
  }

  return {
    version: PERSISTED_CACHE_VERSION,
    slots,
    hostAccounts,
    accountReports,
    accountPlans: {},
    lastAttempts: {},
  };
}

/**
 * Recursively audits serialized cache JSON to guarantee zero forbidden keys
 * or credential/token patterns exist anywhere in the output.
 */
export function assertNoSecretsInSerializedCache(
  serialized: string,
): { readonly ok: boolean; readonly violations: readonly string[] } {
  const violations: string[] = [];
  for (const { name, re } of FORBIDDEN_SECRET_PATTERNS) {
    if (re.test(serialized)) {
      violations.push(`pattern:${name}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return { ok: false, violations: [...violations, "invalid_json"] };
  }
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      if (containsForbiddenSecret(node)) {
        violations.push(`secret_value:${path}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = path ? `${path}.${key}` : key;
        if (FORBIDDEN_PERSISTENCE_KEYS.has(key.toLowerCase())) {
          violations.push(`forbidden_key:${nextPath}`);
        }
        walk(val, nextPath);
      }
    }
  };
  walk(parsed, "");
  return { ok: violations.length === 0, violations };
}
