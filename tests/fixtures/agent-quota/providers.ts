// Sanitized provider fixtures for Agent Quota tests (ZERO real credentials/tokens/emails).

export const FIXTURE_NOW_SEC = 1_800_000_000;
export const FIXTURE_NOW_MS = FIXTURE_NOW_SEC * 1000;

function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

// ---------------------------------------------------------------------------
// Codex fixtures
// ---------------------------------------------------------------------------

export const CODEX_CLI_LIMITS_FULL = {
  rateLimits: {
    limitId: "codex",
    planType: "plus",
    primary: {
      usedPercent: 40,
      windowDurationMins: 300,
      resetsAt: FIXTURE_NOW_SEC + 3600,
    },
    secondary: {
      usedPercent: 80,
      windowDurationMins: 10_080,
      resetsAt: FIXTURE_NOW_SEC + 500_000,
    },
    credits: {
      hasCredits: true,
      balance: "$12.50",
    },
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      limitName: "Codex",
      primary: { usedPercent: 40, windowDurationMins: 300 },
    },
    zebra: {
      limitId: "zebra",
      limitName: "Zebra",
      primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: FIXTURE_NOW_SEC + 7200 },
    },
    spark: {
      limitId: "spark",
      limitName: "Spark",
      primary: { usedPercent: 95, windowDurationMins: 1440, resetsAt: FIXTURE_NOW_SEC + 50_000 },
    },
  },
  rateLimitResetCredits: {
    availableCount: 2,
  },
} as const;

export const CODEX_CLI_ACCOUNT_PRO = {
  account: {
    email: "dev@example.com",
    planType: "pro",
  },
} as const;

export const CODEX_ZERO_CREDIT_BALANCES = ["0", "0.00", "$0.00", "0E-10", "-0.0"] as const;

export function makeCodexProWeeklyOnlyLimits(balance: string): Record<string, unknown> {
  return {
    rateLimits: {
      planType: "pro",
      primary: {
        usedPercent: 15,
        windowDurationMins: 10_080,
        resetsAt: FIXTURE_NOW_SEC + 400_000,
      },
      credits: {
        hasCredits: true,
        balance,
      },
    },
    rateLimitResetCredits: {
      availableCount: 0,
    },
  };
}

export const CODEX_CLI_EMPTY_LIMITS = {
  rateLimits: {
    planType: "plus",
    primary: null,
    secondary: null,
  },
} as const;

export const CODEX_TRANSCRIPT_VALID_LINE = JSON.stringify({
  timestamp: "2026-11-30T10:00:00.000Z",
  payload: {
    rate_limits: {
      plan_type: "pro",
      primary: { used_percent: 12.0, window_minutes: 300, resets_at: FIXTURE_NOW_SEC + 3600 },
      secondary: { used_percent: 25.0, window_minutes: 10_080, resets_at: FIXTURE_NOW_SEC + 500_000 },
      credits: { has_credits: false, balance: "0" },
    },
  },
});

export const CODEX_TRANSCRIPT_NULL_LINE = JSON.stringify({
  timestamp: "2026-11-30T10:05:00.000Z",
  payload: {
    rate_limits: {
      plan_type: "pro",
      primary: null,
      secondary: null,
    },
  },
});

export const CODEX_TRANSCRIPT_LATEST_NON_EMPTY_JSONL =
  `${CODEX_TRANSCRIPT_VALID_LINE}\n${CODEX_TRANSCRIPT_NULL_LINE}\n`;

export const CODEX_TRANSCRIPT_OVER_256K_PADDED_JSONL =
  `${JSON.stringify({ pad: "x".repeat(270 * 1024) })}\n${CODEX_TRANSCRIPT_VALID_LINE}\n${CODEX_TRANSCRIPT_NULL_LINE}\n`;

export const CODEX_TRANSCRIPT_NULL_ONLY_JSONL = `${CODEX_TRANSCRIPT_NULL_LINE}\n`;

export const CODEX_TRANSCRIPT_MALFORMED_AND_VALID_JSONL = [
  '{"truncated_json": true',
  "not json at all rate_limits",
  JSON.stringify({
    timestamp: "2026-11-30T09:50:00.000Z",
    rate_limits: {
      planType: "team",
      primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: FIXTURE_NOW_SEC + 1800 },
    },
  }),
  "[]",
  '{"payload":{"rate_limits":"not-an-object"}}',
].join("\n");

export const CODEX_TRANSCRIPT_ROLLOVER_JSONL = JSON.stringify({
  timestamp: "2026-11-30T08:00:00.000Z",
  payload: {
    rate_limits: {
      plan_type: "plus",
      primary: { used_percent: 88, window_minutes: 300, resets_at: FIXTURE_NOW_SEC - 120 },
    },
  },
});

export const CODEX_REMOTE_CLI_PAYLOAD_WITH_MOTD = [
  "Welcome to dev-box Linux 6.8",
  "Last login: Mon Nov 30 09:00:00 2026",
  JSON.stringify({
    mode: "cli",
    limits: {
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: FIXTURE_NOW_SEC + 3600 },
      },
      rateLimitResetCredits: { availableCount: 1 },
    },
    account: { account: { email: "remote@example.com", planType: "team" } },
  }),
].join("\n");

export const CODEX_REMOTE_TRANSCRIPT_PAYLOAD = JSON.stringify({
  mode: "transcript",
  data: encodeUtf8Base64(CODEX_TRANSCRIPT_VALID_LINE),
});

export const CODEX_REMOTE_ERROR_PAYLOAD = JSON.stringify({
  error: "codex is not installed",
});

// ---------------------------------------------------------------------------
// Claude Code fixtures
// ---------------------------------------------------------------------------

export const CLAUDE_STATUS_LINE_EPOCH_AND_ISO = JSON.stringify({
  subscription_type: "max",
  model: { display_name: "Claude Opus" },
  recorded_at: "2026-12-02T12:00:00Z",
  rate_limits: {
    five_hour: { used_percentage: 92.5, resets_at: "2026-12-02T17:00:00Z" },
    seven_day: { used_percentage: 30, resets_at: FIXTURE_NOW_SEC + 500_000 },
  },
});

export const CLAUDE_STATUS_LINE_OLDER = JSON.stringify({
  subscription_type: "pro",
  model: { display_name: "Claude Sonnet" },
  recorded_at: "2026-12-01T10:00:00Z",
  rate_limits: {
    five_hour: { used_percentage: 20, resets_at: FIXTURE_NOW_SEC + 3600 },
  },
});

export const CLAUDE_STATUS_LINE_NO_LIMITS = JSON.stringify({
  subscription_type: "api",
  model: { display_name: "Claude Sonnet" },
  recorded_at: "2026-12-02T12:00:00Z",
});

export const CLAUDE_STATUS_LINE_EMPTY_LIMITS = JSON.stringify({
  subscription_type: "pro",
  recorded_at: "2026-12-02T12:00:00Z",
  rate_limits: {},
});

export const CLAUDE_STATUS_LINE_ROLLOVER = JSON.stringify({
  subscription_type: "max",
  recorded_at: "2026-12-02T12:00:00Z",
  rate_limits: {
    five_hour: { used_percentage: 64, resets_at: FIXTURE_NOW_SEC - 60 },
  },
});

export const CLAUDE_ACCOUNT_JSON = JSON.stringify({
  oauthAccount: {
    emailAddress: "claude-user@example.com",
  },
});

export const CLAUDE_SETTINGS_INSTALLED_OMG = JSON.stringify({
  theme: "dark",
  statusLine: {
    type: "command",
    command: "'/usr/bin/python3' '/Users/tester/Library/Application Support/OMG/AgentQuota/claude-statusline.py' #omg-claude-quota",
  },
});

export const CLAUDE_SETTINGS_INSTALLED_REX = JSON.stringify({
  statusLine: {
    type: "command",
    command: "'/usr/bin/python3' '/Users/tester/.cache/rex-agent-quota/claude-statusline.py' #rex-agent-quota-claude",
  },
});

export const CLAUDE_SETTINGS_FOREIGN = JSON.stringify({
  theme: "dark",
  statusLine: {
    type: "command",
    command: "custom-statusline --compact",
  },
});

export const CLAUDE_SETTINGS_NO_STATUS_LINE = JSON.stringify({
  theme: "dark",
});

export const CLAUDE_SETTINGS_UNREADABLE = "{not valid json!!!";

export const CLAUDE_REMOTE_OK_PAYLOAD = JSON.stringify({
  state: "ok",
  settings_state: "installed",
  data: encodeUtf8Base64(CLAUDE_STATUS_LINE_EPOCH_AND_ISO),
  account_email: "remote-claude@example.com",
});

export const CLAUDE_REMOTE_NOT_INSTALLED_FOREIGN_PAYLOAD = JSON.stringify({
  state: "not_installed",
  settings_state: "foreign",
  foreign_command: "custom-remote-statusline",
});

export const CLAUDE_REMOTE_NOT_INSTALLED_ABSENT_PAYLOAD = JSON.stringify({
  state: "not_installed",
  settings_state: "absent",
});

export const CLAUDE_REMOTE_NO_CACHE_PAYLOAD = JSON.stringify({
  state: "no_cache",
  settings_state: "installed",
});

export const CLAUDE_REMOTE_ERROR_PAYLOAD = JSON.stringify({
  error: "python3 is not installed on remote host",
});

// ---------------------------------------------------------------------------
// Antigravity fixtures
// ---------------------------------------------------------------------------

export const ANTIGRAVITY_USAGE_FULL_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini models",
          buckets: [
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.75,
              reset_time: "2026-12-02T15:00:00Z",
            },
            {
              id: "gemini-weekly",
              window: "weekly",
              disabled: true,
            },
          ],
        },
        {
          name: "Claude and GPT Models",
          buckets: [
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1.0,
            },
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 0.2,
              reset_time: "2026-12-08T15:00:00.123456789Z",
            },
          ],
        },
      ],
    },
  },
});

export const ANTIGRAVITY_USAGE_WITH_INLINE_ACCOUNT_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      email: "verified-agy@example.com",
      tier: "Google AI Ultra",
      groups: [
        {
          name: "Gemini models",
          buckets: [
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.85,
              reset_time: "2026-12-02T15:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

export const ANTIGRAVITY_USAGE_SINGLE_GROUP_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini models",
          buckets: [
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.5,
            },
            {
              id: "gemini-monthly",
              window: "monthly",
              remaining_fraction: 0.9,
            },
          ],
        },
      ],
    },
  },
});

export const ANTIGRAVITY_USAGE_FAILURE_JSON = JSON.stringify({
  status: "ERROR",
  error: "Not authenticated with Antigravity",
});

export const ANTIGRAVITY_USAGE_EMPTY_GROUPS_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    data: {
      groups: [],
    },
  },
});

export const ANTIGRAVITY_CLI_LOG_SAMPLE = [
  "I1204 13:35:37.209620 1 server_oauth.go:221] applyAuthResult: email=first@example.com, authMethod=consumer",
  "I1204 13:36:01.000000 1 server_oauth.go:226] OAuth: authenticated successfully as latest@example.com",
].join("\n");

export const ANTIGRAVITY_APP_STORAGE_JSON = JSON.stringify({
  "agy.onboarding.lastLoginUsername": "desktop-user@example.com",
});

export const ANTIGRAVITY_BANNER_ULTRA = [
  "Antigravity CLI 1.5.24",
  "alice@example.com (Google AI Ultra)",
  "Gemini 4 Neon (Medium)",
  "~/workspace/project",
].join("\n");

export const ANTIGRAVITY_BANNER_DOWNGRADE_PRO = [
  "Antigravity CLI 1.6.0",
  "alice@example.com (Google AI Pro)",
].join("\n");

export const ANTIGRAVITY_BANNER_NO_MATCH = "just normal shell output\n$ ls -la\n";

export const ANTIGRAVITY_BANNER_8K_BOUNDARY = (() => {
  const header = "\nAntigravity CLI 1.5.24\n";
  const pad = "a".repeat(8192 - header.length);
  return `${pad}${header}carol@example.com (Google AI Ultra)\nmore output\n`;
})();

export const ANTIGRAVITY_REMOTE_WRAPPED_OK_PAYLOAD = JSON.stringify({
  omg_agy_data: encodeUtf8Base64(ANTIGRAVITY_USAGE_FULL_JSON),
  account_email: "remote-agy@example.com",
});

export const ANTIGRAVITY_REMOTE_ERROR_PAYLOAD = JSON.stringify({
  omg_error: "agy is not installed",
});
