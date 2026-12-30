// Pure formatting, clamping, tone classification, identity normalization,
// timestamp parsing (ISO-8601 + nanoseconds + Apple Reference Date), and
// slot/host key helpers shared across providers, store, persistence, and UI.

import type {
  AgentQuotaProviderId,
  AgentQuotaSettings,
  AgentQuotaSnapshot,
  AgentQuotaTone,
  AgentQuotaWindow,
  BuiltInAgentQuotaProviderId,
  IdentityConfidence,
  QuotaTarget,
} from "./types";

export const CANONICAL_PROVIDER_ORDER: readonly BuiltInAgentQuotaProviderId[] = [
  "codex",
  "claude",
  "antigravity",
];

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<BuiltInAgentQuotaProviderId, string>> = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
};

export const DEFAULT_QUOTA_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_REMOTE_CLAUDE_TTL_MS = 60 * 1000;
export const DEFAULT_FOREGROUND_TICK_MS = 60 * 1000;
export const DEFAULT_FAILURE_BASE_BACKOFF_MS = 60 * 1000;
export const DEFAULT_FAILURE_MAX_BACKOFF_MS = 15 * 60 * 1000;

export const DEFAULT_AGENT_QUOTA_SETTINGS: AgentQuotaSettings = {
  antigravityManualQuota: false,
  cacheTtlMs: DEFAULT_QUOTA_TTL_MS,
  remoteClaudeTtlMs: DEFAULT_REMOTE_CLAUDE_TTL_MS,
  foregroundTickMs: DEFAULT_FOREGROUND_TICK_MS,
  failureBaseBackoffMs: DEFAULT_FAILURE_BASE_BACKOFF_MS,
  failureMaxBackoffMs: DEFAULT_FAILURE_MAX_BACKOFF_MS,
};

/** Seconds between Unix epoch (1970-01-01) and Apple Reference Date (2001-01-01). */
export const APPLE_REFERENCE_DATE_OFFSET_SECONDS = 978_307_200;

export const TONE_SEVERITY: Readonly<Record<AgentQuotaTone, number>> = {
  neutral: 0,
  healthy: 1,
  warning: 2,
  danger: 3,
};

export function providerDisplayName(provider: AgentQuotaProviderId): string {
  const known = PROVIDER_DISPLAY_NAMES[provider as BuiltInAgentQuotaProviderId];
  if (known) return known;
  const trimmed = provider.trim();
  if (!trimmed) return "Agent";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Rejects booleans, NaN, Infinity, strings, and nullish values. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function clampPercent(value: number): number {
  return clampNumber(value, 0, 100);
}

/**
 * Round half away from zero to match Swift Double.rounded() / legacy OMG:
 * 0.5 -> 1, 7.5 -> 8, 92.5 -> 93.
 */
export function roundHalfAwayPercent(value: number): number {
  const clamped = clampPercent(value);
  return Math.floor(clamped + 0.5);
}

export function formatPercent(value: number): string {
  return `${roundHalfAwayPercent(value)}%`;
}

export function formatRemainingPercent(remainingPercent: number): string {
  return `${roundHalfAwayPercent(remainingPercent)}% left`;
}

export function deriveRemainingPercent(
  usedPercent: number | undefined,
  isEnabled = true,
): number | undefined {
  if (!isEnabled || !isFiniteNumber(usedPercent)) return undefined;
  return clampPercent(100 - clampPercent(usedPercent));
}

/** Single canonical conversion for Antigravity remaining_fraction (0..1) -> usedPercent (0..100). */
export function usedPercentFromRemainingFraction(remainingFraction: number): number {
  const clamped = clampNumber(remainingFraction, 0, 1);
  return clampPercent((1 - clamped) * 100);
}

/**
 * Exact usage thresholds:
 * - disabled or unknown -> "neutral"
 * - used > 90 (90.0 is warning, 90.01 is danger) -> "danger"
 * - used >= 70 (70..90 inclusive) -> "warning"
 * - used < 70 -> "healthy"
 */
export function quotaToneForUsage(
  usedPercent: number | undefined,
  isEnabled = true,
): AgentQuotaTone {
  if (!isEnabled || !isFiniteNumber(usedPercent)) return "neutral";
  const clamped = clampPercent(usedPercent);
  if (clamped > 90) return "danger";
  if (clamped >= 70) return "warning";
  return "healthy";
}

export function worstQuotaTone(windows: readonly AgentQuotaWindow[]): AgentQuotaTone {
  let worst: AgentQuotaTone = "neutral";
  for (const w of windows) {
    if (!w.isEnabled) continue;
    if (TONE_SEVERITY[w.tone] > TONE_SEVERITY[worst]) {
      worst = w.tone;
    }
  }
  return worst;
}

/** Picks the enabled window with the lowest remainingPercent (highest pressure). */
export function tightestQuotaWindow(
  windows: readonly AgentQuotaWindow[],
): AgentQuotaWindow | undefined {
  let best: AgentQuotaWindow | undefined;
  let bestRemaining = Number.POSITIVE_INFINITY;
  for (const w of windows) {
    if (!w.isEnabled || !isFiniteNumber(w.remainingPercent)) continue;
    if (w.remainingPercent < bestRemaining) {
      bestRemaining = w.remainingPercent;
      best = w;
    }
  }
  return best;
}

export function hasWindowRolledOver(
  window: Pick<AgentQuotaWindow, "isEnabled" | "resetsAt">,
  nowMs: number,
): boolean {
  return window.isEnabled && isFiniteNumber(window.resetsAt) && window.resetsAt <= nowMs;
}

export function hasSnapshotRolledOver(
  snapshot: Pick<AgentQuotaSnapshot, "windows">,
  nowMs: number,
): boolean {
  return snapshot.windows.some((w) => hasWindowRolledOver(w, nowMs));
}

/**
 * Countdown formatter matching legacy OMG & Rex boundaries:
 * - <= 0s -> null (never negative!)
 * - < 60m -> "${Math.max(1, mins)}m" (e.g. 20s -> "1m", 59m -> "59m")
 * - < 24h -> "${hours}h" or "${hours}h${rem}m"
 * - >= 24h -> "${days}d" or "${days}d${rem}h"
 */
export function formatResetCountdown(
  resetsAtMs: number | undefined,
  nowMs: number,
): string | null {
  if (!isFiniteNumber(resetsAtMs) || !isFiniteNumber(nowMs)) return null;
  const intervalSec = (resetsAtMs - nowMs) / 1000;
  if (intervalSec <= 0) return null;
  const totalMinutes = Math.floor(intervalSec / 60);
  if (totalMinutes < 60) {
    return `${Math.max(1, totalMinutes)}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const remMinutes = totalMinutes % 60;
    return remMinutes === 0 ? `${totalHours}h` : `${totalHours}h${remMinutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours === 0 ? `${days}d` : `${days}d${remHours}h`;
}

export function formatRelativeAge(
  timestampMs: number | undefined,
  nowMs: number,
): string | null {
  if (!isFiniteNumber(timestampMs) || !isFiniteNumber(nowMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatClockTime(timestampMs: number | undefined): string | null {
  if (!isFiniteNumber(timestampMs) || timestampMs <= 0) return null;
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parses ISO-8601 timestamps including arbitrary fractional/9-digit nanosecond
 * precision and Z / ±HH:MM / ±HHMM timezone offsets. Rejects <= 0 epoch values.
 */
export function parseISO8601ToMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = ISO_RE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const frac = match[7] ?? "";
    const tz = match[8]!;
    if (
      month < 1 || month > 12 ||
      day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 60
    ) {
      return undefined;
    }
    const msPart = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59), msPart);
    // Validate calendar date rollover (e.g. Feb 30).
    const check = new Date(utcMs);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return undefined;
    }
    let offsetMs = 0;
    if (tz.toUpperCase() !== "Z") {
      const sign = tz[0] === "-" ? -1 : 1;
      const digits = tz.slice(1).replace(":", "");
      const offH = Number(digits.slice(0, 2));
      const offM = Number(digits.slice(2, 4));
      if (offH > 23 || offM > 59) return undefined;
      offsetMs = sign * (offH * 60 + offM) * 60 * 1000;
    }
    const result = utcMs - offsetMs;
    return Number.isFinite(result) && result > 0 ? result : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parses Unix seconds, Unix milliseconds, ISO-8601 strings, or optionally
 * Swift Apple Reference Date (epoch 2001-01-01, +978307200s).
 * Always returns positive Unix epoch milliseconds or undefined.
 */
export function parseTimestampToMs(
  raw: unknown,
  options?: { readonly acceptAppleReferenceDate?: boolean },
): number | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampToMs(Number(trimmed), options);
    }
    return parseISO8601ToMs(trimmed);
  }
  if (!isFiniteNumber(raw)) return undefined;
  if (options?.acceptAppleReferenceDate && raw < 1_500_000_000) {
    const unixSec = raw + APPLE_REFERENCE_DATE_OFFSET_SECONDS;
    return unixSec > 0 ? Math.round(unixSec * 1000) : undefined;
  }
  if (raw <= 0) return undefined;
  // Distinguish Unix seconds vs milliseconds (~year 5138 threshold).
  return raw >= 100_000_000_000 ? Math.round(raw) : Math.round(raw * 1000);
}

/**
 * Normalizes an email into a cross-host accountId.
 * Valid ONLY when trimmed text contains "@" and zero whitespace.
 * Non-email display names (e.g. "Claude Opus") always return undefined.
 */
export function normalizeAccountId(email: unknown): string | undefined {
  if (typeof email !== "string") return undefined;
  const trimmed = email.trim();
  if (!trimmed || !trimmed.includes("@") || /\s/.test(trimmed)) return undefined;
  const parts = trimmed.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return trimmed.toLowerCase();
}

/**
 * STRICT cross-host sharing invariant:
 * ONLY "verified" identities with a valid normalized email may share cached
 * quota across hosts. "inferred" and "unconfirmed" MUST remain isolated per host.
 */
export function canShareAccountAcrossHosts(
  accountId: string | undefined,
  confidence: IdentityConfidence | undefined,
): boolean {
  return confidence === "verified" && normalizeAccountId(accountId) !== undefined;
}

export function formatPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function formatAntigravityPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^google\s+ai\s+/i, "").trim();
  return formatPlanLabel(stripped || trimmed);
}

/**
 * Normalizes Antigravity model group labels for narrow panels:
 * - Strips trailing case-insensitive "models"
 * - Normalizes "Claude and GPT" / "Claude & GPT" -> "Claude/GPT"
 */
export function normalizeAntigravityGroupName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.trim().replace(/\s+models$/i, "").trim();
  s = s.replace(/\bClaude\s+(?:and|&)\s+GPT\b/i, "Claude/GPT");
  return s;
}

/**
 * Parses positive Codex credit balances while rejecting all zero/negative
 * representations ("0", "0.00", "$0.00", "0E-10", "-0.0") and non-positive
 * values when hasCredits === false.
 */
export function parsePositiveCreditValue(
  balance: unknown,
  hasCredits?: unknown,
): string | undefined {
  let rawText: string;
  if (isFiniteNumber(balance)) {
    if (balance <= 0) return undefined;
    rawText = String(balance);
  } else if (typeof balance === "string") {
    rawText = balance.trim();
    if (!rawText) return undefined;
  } else {
    return undefined;
  }
  const numericText = rawText.replace(/[$,\s]/g, "");
  const numeric = Number(numericText);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return undefined;
    return rawText;
  }
  if (hasCredits === false) return undefined;
  return undefined;
}

export function makeHostKey(target: QuotaTarget): string {
  if (target.kind === "local") return "local";
  return `remote:${target.hostId.trim()}`;
}

export function makeSlotKey(provider: AgentQuotaProviderId, target: QuotaTarget): string {
  if (target.kind === "local") return provider;
  return `${provider}@${target.hostId.trim()}`;
}

export function makeAccountKey(provider: AgentQuotaProviderId, accountId: string): string {
  return `${provider}::${accountId.trim().toLowerCase()}`;
}

/**
 * Determines whether a snapshot should appear in the unified vertical Quota
 * column. Unconfigured / unavailable providers (such as Claude without an
 * active statusLine or uninstalled CLIs) are auto-hidden so only active
 * providers take vertical space.
 */
export function isQuotaSnapshotVisible(
  snapshot: Pick<AgentQuotaSnapshot, "availability" | "windows" | "credits">,
): boolean {
  if (snapshot.availability === "available") {
    return snapshot.windows.length > 0 || Boolean(snapshot.credits);
  }
  if (snapshot.availability === "awaiting_manual_trigger") {
    return true;
  }
  return false;
}

/**
 * Pins activeProvider first, followed by built-ins in canonical order
 * (codex -> claude -> antigravity), then any custom providers alphabetically.
 */
export function sortProviderSnapshots(
  snapshots: readonly AgentQuotaSnapshot[],
  activeProvider?: AgentQuotaProviderId | null,
): AgentQuotaSnapshot[] {
  const rank = (id: AgentQuotaProviderId): number => {
    if (activeProvider && id === activeProvider) return -1;
    const idx = CANONICAL_PROVIDER_ORDER.indexOf(id as BuiltInAgentQuotaProviderId);
    return idx >= 0 ? idx : CANONICAL_PROVIDER_ORDER.length;
  };
  return [...snapshots].sort((a, b) => {
    const diff = rank(a.provider) - rank(b.provider);
    if (diff !== 0) return diff;
    return a.provider.localeCompare(b.provider);
  });
}

export function buildQuotaWindow(params: {
  id: string;
  label: string;
  shortLabel: string;
  kind: AgentQuotaWindow["kind"];
  group?: string;
  isEnabled?: boolean;
  usedPercent?: number;
  resetsAt?: number;
}): AgentQuotaWindow {
  const isEnabled = params.isEnabled ?? true;
  const usedPercent =
    isEnabled && isFiniteNumber(params.usedPercent)
      ? clampPercent(params.usedPercent)
      : undefined;
  const remainingPercent = deriveRemainingPercent(usedPercent, isEnabled);
  const tone = quotaToneForUsage(usedPercent, isEnabled);
  const resetsAt =
    isEnabled && isFiniteNumber(params.resetsAt) && params.resetsAt > 0
      ? Math.round(params.resetsAt)
      : undefined;
  return {
    id: params.id,
    label: params.label,
    shortLabel: params.shortLabel,
    kind: params.kind,
    ...(params.group ? { group: params.group } : {}),
    isEnabled,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    tone,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}
