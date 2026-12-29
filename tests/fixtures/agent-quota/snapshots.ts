// Strictly sanitized UI snapshot fixtures for OMG 1.x Agent Quota.
//
// ZERO real credentials, emails, tokens, or personal hostnames. Every
// timestamp is relative to FIXTURE_NOW_MS for deterministic countdowns and ages.

import { buildQuotaWindow } from "../../../src/extensions/agent-quota/format";
import type { AgentQuotaSnapshot } from "../../../src/extensions/agent-quota/types";

/** Fixed deterministic clock for all UI snapshot fixtures (2026-04-15T14:30:00Z). */
export const FIXTURE_NOW_MS = Date.UTC(2026, 3, 15, 14, 30, 0);

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Codex live healthy snapshot with credits and read-only reset card count. */
export const CODEX_LIVE_HEALTHY: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "available",
  provenance: "live",
  source: "cli",
  accountEmail: "dev@example.com",
  accountId: "dev@example.com",
  accountDisplayLabel: "dev@example.com",
  identityConfidence: "verified",
  planLabel: "Pro",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 25,
      resetsAt: FIXTURE_NOW_MS + 2 * HOUR + 15 * MIN,
    }),
    buildQuotaWindow({
      id: "secondary",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 52,
      resetsAt: FIXTURE_NOW_MS + 4 * DAY + 6 * HOUR,
    }),
  ],
  credits: { label: "Credits", value: "$12.50" },
  resetCreditsCount: 2,
  fetchedAt: FIXTURE_NOW_MS - 3 * MIN,
  lastSuccessAt: FIXTURE_NOW_MS - 3 * MIN,
  lastAttemptAt: FIXTURE_NOW_MS - 3 * MIN,
  isStale: false,
  connectionState: "connected",
};

/** Codex multi-window snapshot including extra limit pools (Spark) across all tones. */
export const CODEX_EXTRA_POOLS: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "available",
  provenance: "live",
  source: "cli",
  accountEmail: "ops@example.net",
  accountId: "ops@example.net",
  accountDisplayLabel: "ops@example.net",
  identityConfidence: "verified",
  planLabel: "Team",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 78,
      resetsAt: FIXTURE_NOW_MS + 55 * MIN,
    }),
    buildQuotaWindow({
      id: "secondary",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 40,
      resetsAt: FIXTURE_NOW_MS + 3 * DAY + 2 * HOUR,
    }),
    buildQuotaWindow({
      id: "spark:primary",
      label: "Spark · 24-hour",
      shortLabel: "Spark 24h",
      kind: "other",
      group: "Spark",
      usedPercent: 94,
      resetsAt: FIXTURE_NOW_MS + 6 * HOUR + 30 * MIN,
    }),
    buildQuotaWindow({
      id: "spark:secondary",
      label: "Spark · Weekly",
      shortLabel: "Spark wk",
      kind: "weekly",
      group: "Spark",
      usedPercent: 65,
      resetsAt: FIXTURE_NOW_MS + 5 * DAY,
    }),
  ],
  credits: { label: "Credits", value: "$48.00" },
  resetCreditsCount: 1,
  fetchedAt: FIXTURE_NOW_MS - 1 * MIN,
  lastSuccessAt: FIXTURE_NOW_MS - 1 * MIN,
  lastAttemptAt: FIXTURE_NOW_MS - 1 * MIN,
  isStale: false,
  connectionState: "connected",
};

/** Codex cached stale transcript snapshot with non-destructive refresh warning. */
export const CODEX_CACHED_STALE: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "available",
  provenance: "cached",
  source: "local_transcript",
  accountDisplayLabel: "Local session transcript",
  identityConfidence: "unconfirmed",
  planLabel: "Plus",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 72,
      resetsAt: FIXTURE_NOW_MS + 1 * HOUR + 30 * MIN,
    }),
    buildQuotaWindow({
      id: "secondary",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 48,
      resetsAt: FIXTURE_NOW_MS + 2 * DAY,
    }),
  ],
  lastSuccessAt: FIXTURE_NOW_MS - 25 * MIN,
  lastAttemptAt: FIXTURE_NOW_MS - 2 * MIN,
  isStale: true,
  refreshError: "codex app-server timed out after 12s",
  connectionState: "connected",
};

/** Codex window whose resetsAt is in the past (reset rollover -> hide negative countdown). */
export const CODEX_RESET_ROLLOVER: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "available",
  provenance: "cached",
  source: "cli",
  accountEmail: "dev@example.com",
  accountId: "dev@example.com",
  accountDisplayLabel: "dev@example.com",
  identityConfidence: "verified",
  planLabel: "Pro",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 85,
      resetsAt: FIXTURE_NOW_MS - 5 * MIN,
    }),
    buildQuotaWindow({
      id: "secondary",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 34,
      resetsAt: FIXTURE_NOW_MS + 2 * DAY + 4 * HOUR,
    }),
  ],
  lastSuccessAt: FIXTURE_NOW_MS - 18 * MIN,
  isStale: true,
  connectionState: "connected",
};

/** Unknown quota values (enabled window without percentage -> neutral "—"). */
export const CODEX_UNKNOWN_QUOTA: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "available",
  provenance: "live",
  source: "cli",
  accountEmail: "dev@example.com",
  accountId: "dev@example.com",
  accountDisplayLabel: "dev@example.com",
  identityConfidence: "verified",
  planLabel: "Pro",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      isEnabled: true,
      usedPercent: undefined,
    }),
  ],
  fetchedAt: FIXTURE_NOW_MS - 30 * 1000,
  lastSuccessAt: FIXTURE_NOW_MS - 30 * 1000,
  isStale: false,
  connectionState: "connected",
};

/** Claude live danger snapshot (92.5% used -> 8% left, half-away rounding). */
export const CLAUDE_LIVE_DANGER: AgentQuotaSnapshot = {
  provider: "claude",
  hostKey: "local",
  availability: "available",
  provenance: "live",
  source: "status_line",
  accountEmail: "dev@example.com",
  accountId: "dev@example.com",
  accountDisplayLabel: "dev@example.com",
  identityConfidence: "verified",
  planLabel: "Max",
  windows: [
    buildQuotaWindow({
      id: "five_hour",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 92.5,
      resetsAt: FIXTURE_NOW_MS + 42 * MIN,
    }),
    buildQuotaWindow({
      id: "seven_day",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 30,
      resetsAt: FIXTURE_NOW_MS + 3 * DAY + 8 * HOUR,
    }),
  ],
  fetchedAt: FIXTURE_NOW_MS - 2 * MIN,
  lastSuccessAt: FIXTURE_NOW_MS - 2 * MIN,
  lastAttemptAt: FIXTURE_NOW_MS - 2 * MIN,
  isStale: false,
  claudeStatusLineState: "installed",
  connectionState: "connected",
};

/** Claude passive read-only statusLine: absent in ~/.claude/settings.json. */
export const CLAUDE_STATUS_LINE_ABSENT: AgentQuotaSnapshot = {
  provider: "claude",
  hostKey: "local",
  availability: "claude_status_line_not_enabled",
  provenance: "live",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  claudeStatusLineState: "absent",
  connectionState: "connected",
};

/** Claude passive read-only statusLine: foreign command configured. */
export const CLAUDE_STATUS_LINE_FOREIGN: AgentQuotaSnapshot = {
  provider: "claude",
  hostKey: "local",
  availability: "claude_status_line_not_enabled",
  provenance: "live",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  claudeStatusLineState: "foreign",
  claudeForeignCommand: "python3 ~/.local/bin/custom-claude-statusline.py --compact",
  connectionState: "connected",
};

/** Claude passive read-only statusLine: settings.json unreadable. */
export const CLAUDE_STATUS_LINE_UNREADABLE: AgentQuotaSnapshot = {
  provider: "claude",
  hostKey: "local",
  availability: "claude_status_line_not_enabled",
  provenance: "live",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  claudeStatusLineState: "unreadable",
  connectionState: "connected",
};

/** Antigravity default manual-only state before user clicks Check Quota. */
export const ANTIGRAVITY_AWAITING_MANUAL: AgentQuotaSnapshot = {
  provider: "antigravity",
  hostKey: "local",
  availability: "awaiting_manual_trigger",
  provenance: "cached",
  accountEmail: "dev@example.com",
  accountDisplayLabel: "dev@example.com",
  identityConfidence: "inferred",
  planLabel: "Ultra",
  windows: [],
  isStale: false,
  connectionState: "connected",
};

/** Antigravity mock multi-group snapshot covering healthy, warning, danger, and disabled neutral. */
export const ANTIGRAVITY_MOCK_MULTI_GROUP: AgentQuotaSnapshot = {
  provider: "antigravity",
  hostKey: "local",
  availability: "available",
  provenance: "mock",
  source: "mock",
  accountEmail: "demo@example.com",
  accountId: "demo@example.com",
  accountDisplayLabel: "demo@example.com",
  identityConfidence: "verified",
  planLabel: "Ultra",
  windows: [
    buildQuotaWindow({
      id: "gemini-5h",
      label: "Gemini · 5h",
      shortLabel: "Gemini 5h",
      kind: "session",
      group: "Gemini",
      usedPercent: 25,
      resetsAt: FIXTURE_NOW_MS + 3 * HOUR + 10 * MIN,
    }),
    buildQuotaWindow({
      id: "gemini-weekly",
      label: "Gemini · weekly",
      shortLabel: "Gemini wk",
      kind: "weekly",
      group: "Gemini",
      usedPercent: 70,
      resetsAt: FIXTURE_NOW_MS + 2 * DAY + 5 * HOUR,
    }),
    buildQuotaWindow({
      id: "3p-5h",
      label: "Claude/GPT · 5h",
      shortLabel: "Claude/GPT 5h",
      kind: "session",
      group: "Claude/GPT",
      usedPercent: 95,
      resetsAt: FIXTURE_NOW_MS + 19 * MIN,
    }),
    buildQuotaWindow({
      id: "3p-weekly",
      label: "Claude/GPT · weekly",
      shortLabel: "Claude/GPT wk",
      kind: "weekly",
      group: "Claude/GPT",
      isEnabled: false,
    }),
  ],
  fetchedAt: FIXTURE_NOW_MS - 4 * MIN,
  lastSuccessAt: FIXTURE_NOW_MS - 4 * MIN,
  isStale: false,
  connectionState: "connected",
};

/** Remote SSH target disconnected with no cached remote snapshot (never shows local Mac data). */
export const REMOTE_DISCONNECTED_EMPTY: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "remote:gpu-node-01",
  hostLabel: "dev@gpu-node-01.internal",
  availability: "disconnected",
  provenance: "cached",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  reason: "SSH transport disconnected for dev@gpu-node-01.internal.",
  connectionState: "disconnected",
};

/** Remote SSH target disconnected while preserving its own prior cached remote snapshot. */
export const REMOTE_DISCONNECTED_CACHED: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "remote:dev-box",
  hostLabel: "alice@dev-box.internal",
  availability: "available",
  provenance: "cached",
  source: "cli",
  accountEmail: "alice@example.org",
  accountId: "alice@example.org",
  accountDisplayLabel: "alice@example.org",
  identityConfidence: "verified",
  planLabel: "Pro",
  windows: [
    buildQuotaWindow({
      id: "primary",
      label: "5-hour",
      shortLabel: "5h",
      kind: "session",
      usedPercent: 60,
      resetsAt: FIXTURE_NOW_MS + 1 * HOUR + 45 * MIN,
    }),
    buildQuotaWindow({
      id: "secondary",
      label: "Weekly",
      shortLabel: "wk",
      kind: "weekly",
      usedPercent: 35,
      resetsAt: FIXTURE_NOW_MS + 5 * DAY,
    }),
  ],
  lastSuccessAt: FIXTURE_NOW_MS - 32 * MIN,
  isStale: true,
  connectionState: "disconnected",
};

/** Provider unavailable state (e.g. CLI binary missing). */
export const PROVIDER_UNAVAILABLE: AgentQuotaSnapshot = {
  provider: "codex",
  hostKey: "local",
  availability: "unavailable",
  provenance: "live",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  reason: "codex binary not found in PATH",
  connectionState: "connected",
};

/** Provider error state (unexpected probe failure). */
export const PROVIDER_ERROR: AgentQuotaSnapshot = {
  provider: "antigravity",
  hostKey: "local",
  availability: "error",
  provenance: "live",
  identityConfidence: "unconfirmed",
  windows: [],
  isStale: false,
  reason: "agy usage exited with status 1",
  connectionState: "connected",
};

/** Narrow-panel stress fixture with very long email, remote host, and long window labels. */
export const NARROW_STRESS_SNAPSHOT: AgentQuotaSnapshot = {
  provider: "antigravity",
  hostKey: "remote:engineering-builder-west-04",
  hostLabel: "buildbot@engineering-builder-west-04.internal",
  availability: "available",
  provenance: "live",
  source: "cli",
  accountEmail: "very.long.engineering.account.name+prod@subdomain.enterprise-example.com",
  accountId: "very.long.engineering.account.name+prod@subdomain.enterprise-example.com",
  accountDisplayLabel: "very.long.engineering.account.name+prod@subdomain.enterprise-example.com",
  identityConfidence: "verified",
  planLabel: "Ultra",
  windows: [
    buildQuotaWindow({
      id: "cg-5h",
      label: "Claude/GPT · 5h",
      shortLabel: "Claude/GPT 5h",
      kind: "session",
      group: "Claude/GPT",
      usedPercent: 99,
      resetsAt: FIXTURE_NOW_MS + 14 * MIN,
    }),
    buildQuotaWindow({
      id: "cg-wk",
      label: "Claude/GPT · weekly",
      shortLabel: "Claude/GPT wk",
      kind: "weekly",
      group: "Claude/GPT",
      usedPercent: 74,
      resetsAt: FIXTURE_NOW_MS + 1 * DAY + 12 * HOUR,
    }),
    buildQuotaWindow({
      id: "spark-24h",
      label: "Spark · 24-hour",
      shortLabel: "Spark 24h",
      kind: "other",
      group: "Spark",
      usedPercent: 18,
      resetsAt: FIXTURE_NOW_MS + 19 * HOUR + 40 * MIN,
    }),
  ],
  credits: { label: "Extra Credits", value: "$1,250.75" },
  resetCreditsCount: 3,
  fetchedAt: FIXTURE_NOW_MS - 5 * MIN,
  lastSuccessAt: FIXTURE_NOW_MS - 5 * MIN,
  isStale: false,
  connectionState: "connected",
};

/** Default multi-provider bundle (Codex live, Claude live danger, Antigravity mock). */
export const MULTI_PROVIDER_DEFAULT: readonly AgentQuotaSnapshot[] = [
  CODEX_LIVE_HEALTHY,
  CLAUDE_LIVE_DANGER,
  ANTIGRAVITY_MOCK_MULTI_GROUP,
];

/** Multi-provider bundle with extra pools + passive Claude setup + Antigravity manual trigger. */
export const MULTI_PROVIDER_MIXED: readonly AgentQuotaSnapshot[] = [
  CODEX_EXTRA_POOLS,
  CLAUDE_STATUS_LINE_FOREIGN,
  ANTIGRAVITY_AWAITING_MANUAL,
];

/** Remote multi-provider bundle with disconnected host states. */
export const MULTI_PROVIDER_REMOTE_DISCONNECTED: readonly AgentQuotaSnapshot[] = [
  REMOTE_DISCONNECTED_CACHED,
  CLAUDE_STATUS_LINE_ABSENT,
  {
    ...REMOTE_DISCONNECTED_EMPTY,
    provider: "antigravity",
    hostKey: "remote:dev-box",
    hostLabel: "alice@dev-box.internal",
  },
];

export type QuotaUiScenarioId =
  | "healthy"
  | "extra-pools"
  | "stale-error"
  | "rollover"
  | "unknown"
  | "claude-danger"
  | "claude-absent"
  | "claude-foreign"
  | "claude-unreadable"
  | "manual-trigger"
  | "mock-multi"
  | "remote-disconnected"
  | "remote-cached-disconnected"
  | "unavailable"
  | "error"
  | "narrow-stress";

export interface QuotaUiScenario {
  readonly id: QuotaUiScenarioId;
  readonly label: string;
  readonly primary: AgentQuotaSnapshot;
  readonly detailSnapshots: readonly AgentQuotaSnapshot[];
  readonly activeProvider: AgentQuotaSnapshot["provider"];
}

export const QUOTA_UI_SCENARIOS: Readonly<Record<QuotaUiScenarioId, QuotaUiScenario>> = {
  healthy: {
    id: "healthy",
    label: "Healthy",
    primary: CODEX_LIVE_HEALTHY,
    detailSnapshots: MULTI_PROVIDER_DEFAULT,
    activeProvider: "claude",
  },
  "extra-pools": {
    id: "extra-pools",
    label: "Extra Pools",
    primary: CODEX_EXTRA_POOLS,
    detailSnapshots: MULTI_PROVIDER_MIXED,
    activeProvider: "codex",
  },
  "stale-error": {
    id: "stale-error",
    label: "Stale+Warn",
    primary: CODEX_CACHED_STALE,
    detailSnapshots: [CODEX_CACHED_STALE, CLAUDE_LIVE_DANGER, ANTIGRAVITY_AWAITING_MANUAL],
    activeProvider: "codex",
  },
  rollover: {
    id: "rollover",
    label: "Rollover",
    primary: CODEX_RESET_ROLLOVER,
    detailSnapshots: [CODEX_RESET_ROLLOVER, CLAUDE_LIVE_DANGER],
    activeProvider: "codex",
  },
  unknown: {
    id: "unknown",
    label: "Unknown",
    primary: CODEX_UNKNOWN_QUOTA,
    detailSnapshots: [CODEX_UNKNOWN_QUOTA],
    activeProvider: "codex",
  },
  "claude-danger": {
    id: "claude-danger",
    label: "Claude Danger",
    primary: CLAUDE_LIVE_DANGER,
    detailSnapshots: MULTI_PROVIDER_DEFAULT,
    activeProvider: "claude",
  },
  "claude-absent": {
    id: "claude-absent",
    label: "Claude Absent",
    primary: CLAUDE_STATUS_LINE_ABSENT,
    detailSnapshots: [CODEX_LIVE_HEALTHY, CLAUDE_STATUS_LINE_ABSENT, ANTIGRAVITY_AWAITING_MANUAL],
    activeProvider: "claude",
  },
  "claude-foreign": {
    id: "claude-foreign",
    label: "Claude Foreign",
    primary: CLAUDE_STATUS_LINE_FOREIGN,
    detailSnapshots: [CODEX_LIVE_HEALTHY, CLAUDE_STATUS_LINE_FOREIGN, ANTIGRAVITY_AWAITING_MANUAL],
    activeProvider: "claude",
  },
  "claude-unreadable": {
    id: "claude-unreadable",
    label: "Claude BadJSON",
    primary: CLAUDE_STATUS_LINE_UNREADABLE,
    detailSnapshots: [CODEX_LIVE_HEALTHY, CLAUDE_STATUS_LINE_UNREADABLE],
    activeProvider: "claude",
  },
  "manual-trigger": {
    id: "manual-trigger",
    label: "Manual Check",
    primary: ANTIGRAVITY_AWAITING_MANUAL,
    detailSnapshots: [CODEX_LIVE_HEALTHY, CLAUDE_LIVE_DANGER, ANTIGRAVITY_AWAITING_MANUAL],
    activeProvider: "antigravity",
  },
  "mock-multi": {
    id: "mock-multi",
    label: "Mock Multi",
    primary: ANTIGRAVITY_MOCK_MULTI_GROUP,
    detailSnapshots: MULTI_PROVIDER_DEFAULT,
    activeProvider: "antigravity",
  },
  "remote-disconnected": {
    id: "remote-disconnected",
    label: "Remote Offline",
    primary: REMOTE_DISCONNECTED_EMPTY,
    detailSnapshots: [REMOTE_DISCONNECTED_EMPTY, CLAUDE_STATUS_LINE_ABSENT],
    activeProvider: "codex",
  },
  "remote-cached-disconnected": {
    id: "remote-cached-disconnected",
    label: "Remote Cached",
    primary: REMOTE_DISCONNECTED_CACHED,
    detailSnapshots: MULTI_PROVIDER_REMOTE_DISCONNECTED,
    activeProvider: "codex",
  },
  unavailable: {
    id: "unavailable",
    label: "Unavailable",
    primary: PROVIDER_UNAVAILABLE,
    detailSnapshots: [PROVIDER_UNAVAILABLE],
    activeProvider: "codex",
  },
  error: {
    id: "error",
    label: "Error",
    primary: PROVIDER_ERROR,
    detailSnapshots: [PROVIDER_ERROR],
    activeProvider: "antigravity",
  },
  "narrow-stress": {
    id: "narrow-stress",
    label: "Narrow Stress",
    primary: NARROW_STRESS_SNAPSHOT,
    detailSnapshots: [NARROW_STRESS_SNAPSHOT, CODEX_EXTRA_POOLS, CLAUDE_LIVE_DANGER],
    activeProvider: "antigravity",
  },
};

export const QUOTA_UI_SCENARIO_LIST: readonly QuotaUiScenario[] = Object.values(QUOTA_UI_SCENARIOS);
