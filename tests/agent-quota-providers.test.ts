// Exhaustive provider & fixture unit tests for OMG 1.x Agent Quota.
// Covers Codex, Claude Code, Antigravity (local + remote + pure parsers + edge cases + security).

import { expect, test } from "nsh/test";
import {
  DEFAULT_AGENT_QUOTA_SETTINGS,
  formatResetCountdown,
  hasSnapshotRolledOver,
} from "../src/extensions/agent-quota/format";
import {
  antigravityQuotaProvider,
  claudeQuotaProvider,
  codexQuotaProvider,
  createBuiltInQuotaProviders,
  createProviderRegistry,
  parseAntigravityBannerText,
  parseAntigravityUsagePayload,
  parseClaudeSettingsReadOnly,
  parseClaudeStatusLinePayload,
  parseCodexRateLimitsPayload,
  parseCodexTranscriptJsonl,
} from "../src/extensions/agent-quota/providers/index";
import {
  buildAntigravityProbeScript,
  parseAntigravityAppStorageEmail,
  parseAntigravityCommandOutput,
  parseAntigravityEmailFromLog,
} from "../src/extensions/agent-quota/providers/antigravity";
import {
  buildClaudeRemoteProbeScript,
  claudeUsageCandidatePaths,
  parseClaudeRemoteOutput,
} from "../src/extensions/agent-quota/providers/claude";
import {
  buildCodexProbeScript,
  parseCodexCommandOutput,
} from "../src/extensions/agent-quota/providers/codex";
import {
  decodeBase64Utf8,
  decodeLastJSONObject,
  decodeUtf8,
  encodeBase64Utf8,
  encodeUtf8,
  redactSensitiveText,
} from "../src/extensions/agent-quota/providers/shared";
import type {
  AgentQuotaHost,
  ExecResult,
  HostDirEntry,
  HostEnvironment,
  HostFileStat,
  HostFileSystem,
  ProviderProbeContext,
  QuotaProvider,
  QuotaTarget,
} from "../src/extensions/agent-quota/types";
import {
  ANTIGRAVITY_APP_STORAGE_JSON,
  ANTIGRAVITY_BANNER_8K_BOUNDARY,
  ANTIGRAVITY_BANNER_DOWNGRADE_PRO,
  ANTIGRAVITY_BANNER_NO_MATCH,
  ANTIGRAVITY_BANNER_ULTRA,
  ANTIGRAVITY_CLI_LOG_SAMPLE,
  ANTIGRAVITY_REMOTE_ERROR_PAYLOAD,
  ANTIGRAVITY_REMOTE_WRAPPED_OK_PAYLOAD,
  ANTIGRAVITY_USAGE_EMPTY_GROUPS_JSON,
  ANTIGRAVITY_USAGE_FAILURE_JSON,
  ANTIGRAVITY_USAGE_FULL_JSON,
  ANTIGRAVITY_USAGE_SINGLE_GROUP_JSON,
  ANTIGRAVITY_USAGE_WITH_INLINE_ACCOUNT_JSON,
  CLAUDE_ACCOUNT_JSON,
  CLAUDE_REMOTE_ERROR_PAYLOAD,
  CLAUDE_REMOTE_NOT_INSTALLED_ABSENT_PAYLOAD,
  CLAUDE_REMOTE_NOT_INSTALLED_FOREIGN_PAYLOAD,
  CLAUDE_REMOTE_NO_CACHE_PAYLOAD,
  CLAUDE_REMOTE_OK_PAYLOAD,
  CLAUDE_SETTINGS_FOREIGN,
  CLAUDE_SETTINGS_INSTALLED_OMG,
  CLAUDE_SETTINGS_INSTALLED_REX,
  CLAUDE_SETTINGS_NO_STATUS_LINE,
  CLAUDE_SETTINGS_UNREADABLE,
  CLAUDE_STATUS_LINE_EMPTY_LIMITS,
  CLAUDE_STATUS_LINE_EPOCH_AND_ISO,
  CLAUDE_STATUS_LINE_NO_LIMITS,
  CLAUDE_STATUS_LINE_OLDER,
  CLAUDE_STATUS_LINE_ROLLOVER,
  CODEX_CLI_ACCOUNT_PRO,
  CODEX_CLI_EMPTY_LIMITS,
  CODEX_CLI_LIMITS_FULL,
  CODEX_REMOTE_CLI_PAYLOAD_WITH_MOTD,
  CODEX_REMOTE_ERROR_PAYLOAD,
  CODEX_REMOTE_TRANSCRIPT_PAYLOAD,
  CODEX_TRANSCRIPT_LATEST_NON_EMPTY_JSONL,
  CODEX_TRANSCRIPT_MALFORMED_AND_VALID_JSONL,
  CODEX_TRANSCRIPT_NULL_ONLY_JSONL,
  CODEX_TRANSCRIPT_OVER_256K_PADDED_JSONL,
  CODEX_TRANSCRIPT_ROLLOVER_JSONL,
  CODEX_ZERO_CREDIT_BALANCES,
  FIXTURE_NOW_MS,
  FIXTURE_NOW_SEC,
  makeCodexProWeeklyOnlyLimits,
} from "./fixtures/agent-quota/providers";

// ---------------------------------------------------------------------------
// In-memory symlink-aware fake Host & FS helpers (100% isolated from real FS)
// ---------------------------------------------------------------------------

interface FakeFsNode {
  readonly kind: "file" | "dir" | "symlink";
  readonly content?: Uint8Array;
  readonly mtimeMs?: number;
}

function createFakeFs(entries: Record<string, FakeFsNode>): {
  fs: HostFileSystem;
  reads: string[];
} {
  const nodes = new Map<string, FakeFsNode>();
  const ensureParentDirs = (filePath: string) => {
    const parts = filePath.split("/").filter(Boolean);
    let curr = "";
    for (let i = 0; i < parts.length - 1; i++) {
      curr += `/${parts[i]}`;
      if (!nodes.has(curr)) {
        nodes.set(curr, { kind: "dir", mtimeMs: FIXTURE_NOW_MS });
      }
    }
  };
  for (const [p, node] of Object.entries(entries)) {
    const normalized = p.replace(/\/+$/, "") || "/";
    ensureParentDirs(normalized);
    nodes.set(normalized, node);
  }

  const reads: string[] = [];

  const fs: HostFileSystem = {
    async lstat(filePath: string): Promise<HostFileStat | null> {
      const normalized = filePath.replace(/\/+$/, "") || "/";
      const node = nodes.get(normalized);
      if (!node) return null;
      return {
        size: node.content?.byteLength ?? 0,
        mtimeMs: node.mtimeMs ?? FIXTURE_NOW_MS,
        isFile: node.kind === "file",
        isDirectory: node.kind === "dir",
        isSymbolicLink: node.kind === "symlink",
      };
    },
    async readFile(
      filePath: string,
      opts?: { readonly offset?: number; readonly maxBytes?: number },
    ): Promise<Uint8Array | null> {
      const normalized = filePath.replace(/\/+$/, "") || "/";
      reads.push(normalized);
      const node = nodes.get(normalized);
      if (!node || node.kind !== "file" || !node.content) return null;
      const offset = Math.max(0, opts?.offset ?? 0);
      const end =
        opts?.maxBytes !== undefined
          ? Math.min(node.content.byteLength, offset + opts.maxBytes)
          : node.content.byteLength;
      return node.content.subarray(offset, end);
    },
    async readdir(dirPath: string): Promise<readonly HostDirEntry[]> {
      const normalized = dirPath.replace(/\/+$/, "") || "/";
      const prefix = normalized === "/" ? "/" : `${normalized}/`;
      const result: HostDirEntry[] = [];
      for (const [path, node] of nodes.entries()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        result.push({
          name: rest,
          isDirectory: node.kind === "dir",
          isSymbolicLink: node.kind === "symlink",
        });
      }
      return result;
    },
  };

  return { fs, reads };
}

function fakeFile(text: string, mtimeMs = FIXTURE_NOW_MS): FakeFsNode {
  return { kind: "file", content: encodeUtf8(text), mtimeMs };
}

function fakeSymlink(text = "secret", mtimeMs = FIXTURE_NOW_MS): FakeFsNode {
  return { kind: "symlink", content: encodeUtf8(text), mtimeMs };
}

function createFakeHost(options?: {
  readonly fs?: HostFileSystem;
  readonly env?: HostEnvironment;
  readonly runCommand?: AgentQuotaHost["runCommand"];
}): {
  host: AgentQuotaHost;
  commands: Array<{ target: QuotaTarget; argv: readonly string[] }>;
} {
  const commands: Array<{ target: QuotaTarget; argv: readonly string[] }> = [];
  const host: AgentQuotaHost = {
    fs: options?.fs,
    env: options?.env ?? { homeDir: "/Users/tester", env: { HOME: "/Users/tester" } },
    async runCommand(target, argv, runOpts): Promise<ExecResult | null> {
      commands.push({ target, argv });
      if (options?.runCommand) {
        return options.runCommand(target, argv, runOpts);
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { host, commands };
}

function makeProbeCtx(
  host: AgentQuotaHost,
  overrides?: Partial<ProviderProbeContext>,
): ProviderProbeContext {
  return {
    target: { kind: "local" },
    host,
    manual: false,
    nowMs: FIXTURE_NOW_MS,
    signal: new AbortController().signal,
    settings: { ...DEFAULT_AGENT_QUOTA_SETTINGS },
    ...overrides,
  };
}

const REMOTE_CONNECTED: QuotaTarget = {
  kind: "remote",
  hostId: "dev-box",
  hostLabel: "user@dev-box",
  connectionState: "connected",
};

const REMOTE_DISCONNECTED: QuotaTarget = {
  kind: "remote",
  hostId: "dev-box",
  hostLabel: "user@dev-box",
  connectionState: "disconnected",
};

// ---------------------------------------------------------------------------
// 1. Shared Utilities & Redaction
// ---------------------------------------------------------------------------

test("shared: decodeLastJSONObject handles MOTD banners and ignores non-objects", () => {
  const withMotd = "Welcome!\nWarning: LC_ALL unset\n[1,2,3]\n{\"ok\":true,\"n\":42}\n";
  expect(decodeLastJSONObject(withMotd)).toEqual({ ok: true, n: 42 });
  expect(decodeLastJSONObject("not json at all")).toBe(null);
  expect(decodeLastJSONObject("[1, 2, 3]")).toBe(null);
  expect(decodeLastJSONObject("")).toBe(null);
});

test("shared: base64 UTF-8 roundtrip and truncated multibyte UTF-8 prefix safety", () => {
  const sample = "订阅额度 · 5h 82% left";
  const encoded = encodeBase64Utf8(sample);
  expect(decodeBase64Utf8(encoded)).toBe(sample);
  expect(decodeBase64Utf8("!!!not-base64!!!")).toBe(null);

  // Truncate mid-3-byte UTF-8 CJK character
  const rawBytes = encodeUtf8("email=ok@example.com\n中文");
  const truncated = rawBytes.subarray(0, rawBytes.byteLength - 1);
  expect(decodeUtf8(truncated, true)).toBe("email=ok@example.com\n中");
});

test("shared: redactSensitiveText strips Bearer, headers, JWTs, API keys, and OAuth tokens", () => {
  const fakeBearer = ["Bearer", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123"].join(" ");
  const fakeOpenAiKey = ["sk", "proj", "ABCDEF1234567890"].join("-");
  const fakeAnthropicKey = ["sk", "ant", "api03", "SECRETVALUE999"].join("-");
  const fakeGoogleKey = ["AIza", "SyFakeKeyValue123456789"].join("");
  const raw = [
    `Authorization: ${fakeBearer}`,
    `Cookie: sid=supersecretcookie`,
    `failed with key ${fakeOpenAiKey} and ${fakeAnthropicKey} and ${fakeGoogleKey}`,
    `refresh_token="rt_secret_abc" access_token=at_secret_xyz`,
  ].join("\n");

  const safe = redactSensitiveText(raw, 400);
  expect(safe.includes("signature123")).toBe(false);
  expect(safe.includes("supersecretcookie")).toBe(false);
  expect(safe.includes("ABCDEF1234567890")).toBe(false);
  expect(safe.includes("SECRETVALUE999")).toBe(false);
  expect(safe.includes("SyFakeKeyValue")).toBe(false);
  expect(safe.includes("rt_secret_abc")).toBe(false);
  expect(safe.includes("at_secret_xyz")).toBe(false);
  expect(safe.includes("[REDACTED]")).toBe(true);
});

// ---------------------------------------------------------------------------
// 2. Codex Provider Tests
// ---------------------------------------------------------------------------

test("codex: parseCodexRateLimitsPayload maps camelCase, account override, sorted pools, credits, and reset cards", () => {
  const res = parseCodexRateLimitsPayload(
    CODEX_CLI_LIMITS_FULL,
    CODEX_CLI_ACCOUNT_PRO,
    FIXTURE_NOW_MS,
  );
  expect(res.availability).toBe("available");
  expect(res.source).toBe("cli");
  expect(res.provenance).toBe("live");
  expect(res.planLabel).toBe("Pro");
  expect(res.accountEmail).toBe("dev@example.com");
  expect(res.accountId).toBe("dev@example.com");
  expect(res.identityConfidence).toBe("verified");
  expect(res.credits?.value).toBe("$12.50");
  expect(res.resetCreditsCount).toBe(2);

  // Duplicate "codex" limitId skipped; extra pools sorted deterministically: Spark then Zebra
  expect(res.windows?.length).toBe(4);
  expect(res.windows?.[0].label).toBe("5-hour");
  expect(res.windows?.[0].shortLabel).toBe("5h");
  expect(res.windows?.[0].tone).toBe("healthy");
  expect(res.windows?.[1].label).toBe("Weekly");
  expect(res.windows?.[1].shortLabel).toBe("wk");
  expect(res.windows?.[1].tone).toBe("warning");
  expect(res.windows?.[2].label).toBe("Spark · 24-hour");
  expect(res.windows?.[2].group).toBe("Spark");
  expect(res.windows?.[2].tone).toBe("danger");
  expect(res.windows?.[3].label).toBe("Zebra · 5-hour");
  expect(res.windows?.[3].group).toBe("Zebra");
});

test("codex: Pro weekly-only hides all zero/scientific credits and zero reset cards", () => {
  for (const zeroBal of CODEX_ZERO_CREDIT_BALANCES) {
    const res = parseCodexRateLimitsPayload(
      makeCodexProWeeklyOnlyLimits(zeroBal),
      null,
      FIXTURE_NOW_MS,
    );
    expect(res.availability).toBe("available");
    expect(res.credits).toBe(undefined);
    expect(res.resetCreditsCount).toBe(undefined);
    expect(res.identityConfidence).toBe("unconfirmed");
    expect(res.accountId).toBe(undefined);
    expect(res.windows?.length).toBe(1);
    expect(res.windows?.[0].kind).toBe("weekly");
    expect(res.windows?.[0].label).toBe("Weekly");
    expect(res.windows?.[0].shortLabel).toBe("wk");
  }

  const empty = parseCodexRateLimitsPayload(CODEX_CLI_EMPTY_LIMITS, null, FIXTURE_NOW_MS);
  expect(empty.availability).toBe("unavailable");
});

test("codex: parseCodexTranscriptJsonl skips trailing null entries, handles malformed lines, and tags unconfirmed", () => {
  const res = parseCodexTranscriptJsonl(CODEX_TRANSCRIPT_LATEST_NON_EMPTY_JSONL, FIXTURE_NOW_MS);
  expect(res !== null).toBe(true);
  expect(res?.availability).toBe("available");
  expect(res?.source).toBe("local_transcript");
  expect(res?.identityConfidence).toBe("unconfirmed");
  expect(res?.accountId).toBe(undefined);
  expect(res?.planLabel).toBe("Pro");
  expect(res?.credits).toBe(undefined);
  expect(res?.windows?.length).toBe(2);
  expect(res?.windows?.[0].usedPercent).toBe(12);
  expect(res?.windows?.[1].usedPercent).toBe(25);

  const malformed = parseCodexTranscriptJsonl(
    CODEX_TRANSCRIPT_MALFORMED_AND_VALID_JSONL,
    FIXTURE_NOW_MS,
  );
  expect(malformed?.planLabel).toBe("Team");
  expect(malformed?.windows?.[0].usedPercent).toBe(55);

  // Rollover window: resetsAt <= now produces null countdown and rolled-over detection
  const rolled = parseCodexTranscriptJsonl(CODEX_TRANSCRIPT_ROLLOVER_JSONL, FIXTURE_NOW_MS);
  expect(rolled?.windows?.[0].resetsAt).toBe((FIXTURE_NOW_SEC - 120) * 1000);
  expect(formatResetCountdown(rolled?.windows?.[0].resetsAt, FIXTURE_NOW_MS)).toBe(null);
  expect(hasSnapshotRolledOver({ windows: rolled?.windows ?? [] }, FIXTURE_NOW_MS)).toBe(true);
});

test("codex: probe script is strictly read-only (never calls reset-credit consume) and sets excludeResetCreditDetails", () => {
  const script = buildCodexProbeScript({ manual: false, conversationId: "conv-1" });
  expect(script.includes("account/rateLimits/read")).toBe(true);
  expect(script.includes("excludeResetCreditDetails")).toBe(true);
  expect(script.includes("account/read")).toBe(true);
  expect(script.includes("rateLimitResetCredit/consume")).toBe(false);
  expect(script.includes("consume")).toBe(false);
});

test("codex: local probe falls back across 20 newest JSONL files, skips null-only & symlinks, reads >256 KiB tail", async () => {
  const { fs } = createFakeFs({
    "/Users/tester/.codex/sessions/2026/12/01-older-valid.jsonl": fakeFile(
      CODEX_TRANSCRIPT_OVER_256K_PADDED_JSONL,
      FIXTURE_NOW_MS - 30_000,
    ),
    "/Users/tester/.codex/sessions/2026/12/02-newer-null.jsonl": fakeFile(
      CODEX_TRANSCRIPT_NULL_ONLY_JSONL,
      FIXTURE_NOW_MS - 10_000,
    ),
    "/Users/tester/.codex/sessions/2026/12/03-symlink.jsonl": fakeSymlink(
      JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 99, window_minutes: 300 } } } }),
      FIXTURE_NOW_MS,
    ),
  });

  const { host } = createFakeHost({
    fs,
    runCommand: async () => ({
      code: 0,
      stdout: JSON.stringify({ error: "codex app-server failed" }),
      stderr: "",
    }),
  });

  // Auto inspect falls back to older valid transcript file (skips symlink + null-only newer file)
  const autoRes = await codexQuotaProvider.probe(makeProbeCtx(host, { manual: false }));
  expect(autoRes.availability).toBe("available");
  expect(autoRes.source).toBe("local_transcript");
  expect(autoRes.identityConfidence).toBe("unconfirmed");
  expect(autoRes.windows?.[0].usedPercent).toBe(12);
  expect(autoRes.windows?.[1].usedPercent).toBe(25);

  // Explicit manual refresh when CLI failed surfaces redacted CLI error instead of old transcript
  const manualRes = await codexQuotaProvider.probe(makeProbeCtx(host, { manual: true }));
  expect(manualRes.availability).toBe("unavailable");
  expect(manualRes.reason).toBe("codex app-server failed");
});

test("codex: remote parses MOTD CLI, transcript base64, and NEVER falls back to local FS on disconnect or error", async () => {
  const { fs, reads } = createFakeFs({
    "/Users/tester/.codex/sessions/local.jsonl": fakeFile(CODEX_TRANSCRIPT_LATEST_NON_EMPTY_JSONL),
  });

  // 1. Remote CLI with MOTD banner
  const cliOut = parseCodexCommandOutput(CODEX_REMOTE_CLI_PAYLOAD_WITH_MOTD, FIXTURE_NOW_MS, true);
  expect(cliOut.result.availability).toBe("available");
  expect(cliOut.result.source).toBe("cli");
  expect(cliOut.result.planLabel).toBe("Team");
  expect(cliOut.result.accountEmail).toBe("remote@example.com");
  expect(cliOut.result.identityConfidence).toBe("verified");
  expect(cliOut.result.resetCreditsCount).toBe(1);

  // 2. Remote transcript base64
  const trOut = parseCodexCommandOutput(CODEX_REMOTE_TRANSCRIPT_PAYLOAD, FIXTURE_NOW_MS, true);
  expect(trOut.result.availability).toBe("available");
  expect(trOut.result.source).toBe("local_transcript");
  expect(trOut.result.identityConfidence).toBe("unconfirmed");
  expect(trOut.result.windows?.[0].usedPercent).toBe(12);

  // 3. Remote disconnected target: zero commands, zero local reads!
  const { host: discHost, commands: discCmds } = createFakeHost({ fs });
  const discRes = await codexQuotaProvider.probe(
    makeProbeCtx(discHost, { target: REMOTE_DISCONNECTED }),
  );
  expect(discRes.availability).toBe("disconnected");
  expect(discRes.disconnected).toBe(true);
  expect(discCmds.length).toBe(0);
  expect(reads.length).toBe(0);

  // 4. Remote SSH error / missing binary: NEVER touches local FS!
  const { host: errHost } = createFakeHost({
    fs,
    runCommand: async () => ({ code: 0, stdout: CODEX_REMOTE_ERROR_PAYLOAD, stderr: "" }),
  });
  const errRes = await codexQuotaProvider.probe(
    makeProbeCtx(errHost, { target: REMOTE_CONNECTED }),
  );
  expect(errRes.availability).toBe("unavailable");
  expect(errRes.reason).toBe("codex is not installed");
  expect(reads.length).toBe(0);

  // 5. Remote transport exception -> disconnected + secret redaction + zero local reads
  const { host: throwHost } = createFakeHost({
    fs,
    runCommand: async () => {
      throw new Error(`SSH transport disconnected (Bearer fake_secret_tok_999)`);
    },
  });
  const throwRes = await codexQuotaProvider.probe(
    makeProbeCtx(throwHost, { target: REMOTE_CONNECTED }),
  );
  expect(throwRes.availability).toBe("disconnected");
  expect(throwRes.disconnected).toBe(true);
  expect(throwRes.reason?.includes("fake_secret_tok_999")).toBe(false);
  expect(reads.length).toBe(0);
});

// ---------------------------------------------------------------------------
// 3. Claude Code Provider Tests (Strictly Passive / Read-Only)
// ---------------------------------------------------------------------------

test("claude: parseClaudeSettingsReadOnly detects absent, installed, foreign, and unreadable", () => {
  expect(parseClaudeSettingsReadOnly(null)).toEqual({ state: "absent" });
  expect(parseClaudeSettingsReadOnly(CLAUDE_SETTINGS_NO_STATUS_LINE)).toEqual({ state: "absent" });
  expect(parseClaudeSettingsReadOnly(CLAUDE_SETTINGS_INSTALLED_OMG).state).toBe("installed");
  expect(parseClaudeSettingsReadOnly(CLAUDE_SETTINGS_INSTALLED_REX).state).toBe("installed");
  expect(parseClaudeSettingsReadOnly(CLAUDE_SETTINGS_FOREIGN)).toEqual({
    state: "foreign",
    command: "custom-statusline --compact",
  });
  expect(parseClaudeSettingsReadOnly(CLAUDE_SETTINGS_UNREADABLE)).toEqual({ state: "unreadable" });
  expect(parseClaudeSettingsReadOnly("[]")).toEqual({ state: "unreadable" });
});

test("claude: parseClaudeStatusLinePayload handles epoch + ISO-8601 resets, tones, email vs model fallback, and rollover", () => {
  const withoutEmail = parseClaudeStatusLinePayload(CLAUDE_STATUS_LINE_EPOCH_AND_ISO, {
    nowMs: FIXTURE_NOW_MS,
  });
  expect(withoutEmail.availability).toBe("available");
  expect(withoutEmail.source).toBe("status_line");
  expect(withoutEmail.planLabel).toBe("Max");
  expect(withoutEmail.accountDisplayLabel).toBe("Claude Opus");
  expect(withoutEmail.accountId).toBe(undefined);
  expect(withoutEmail.identityConfidence).toBe("unconfirmed");
  expect(withoutEmail.windows?.length).toBe(2);
  expect(withoutEmail.windows?.[0].tone).toBe("danger");
  expect(withoutEmail.windows?.[0].resetsAt).toBe(Date.parse("2026-12-02T17:00:00Z"));
  expect(withoutEmail.windows?.[1].tone).toBe("healthy");
  expect(withoutEmail.windows?.[1].resetsAt).toBe((FIXTURE_NOW_SEC + 500_000) * 1000);

  const withEmail = parseClaudeStatusLinePayload(CLAUDE_STATUS_LINE_EPOCH_AND_ISO, {
    accountEmail: "claude-user@example.com",
    nowMs: FIXTURE_NOW_MS,
  });
  expect(withEmail.accountEmail).toBe("claude-user@example.com");
  expect(withEmail.accountId).toBe("claude-user@example.com");
  expect(withEmail.identityConfidence).toBe("verified");

  expect(
    parseClaudeStatusLinePayload(CLAUDE_STATUS_LINE_NO_LIMITS, { nowMs: FIXTURE_NOW_MS })
      .availability,
  ).toBe("unavailable");
  expect(
    parseClaudeStatusLinePayload(CLAUDE_STATUS_LINE_EMPTY_LIMITS, { nowMs: FIXTURE_NOW_MS })
      .availability,
  ).toBe("unavailable");

  const rolled = parseClaudeStatusLinePayload(CLAUDE_STATUS_LINE_ROLLOVER, {
    nowMs: FIXTURE_NOW_MS,
  });
  expect(formatResetCountdown(rolled.windows?.[0].resetsAt, FIXTURE_NOW_MS)).toBe(null);
  expect(hasSnapshotRolledOver({ windows: rolled.windows ?? [] }, FIXTURE_NOW_MS)).toBe(true);
});

test("claude: local probe discovers newest valid multi-dir cache, skips symlinks, and NEVER runs commands or mutates settings", async () => {
  const paths = claudeUsageCandidatePaths({
    homeDir: "/Users/tester",
    cacheDir: "/Users/tester/.cache/omg-quota",
    env: { HOME: "/Users/tester" },
  });
  expect(paths.some((p) => p.includes("OMG Dev Workspace"))).toBe(true);

  const { fs } = createFakeFs({
    "/Users/tester/.claude.json": fakeFile(CLAUDE_ACCOUNT_JSON),
    "/Users/tester/.claude/settings.json": fakeFile(CLAUDE_SETTINGS_FOREIGN),
    // Older snapshot in plugin cache
    "/Users/tester/.cache/omg-quota/claude-usage.json": fakeFile(
      CLAUDE_STATUS_LINE_OLDER,
      FIXTURE_NOW_MS - 100_000,
    ),
    // Newer valid snapshot in OMG Dev Workspace
    "/Users/tester/Library/Application Support/OMG Dev Workspace/AgentQuota/claude-usage.json":
      fakeFile(CLAUDE_STATUS_LINE_EPOCH_AND_ISO, FIXTURE_NOW_MS - 10_000),
    // Symlink in OMG dir (MUST be skipped!)
    "/Users/tester/Library/Application Support/OMG/AgentQuota/claude-usage.json": fakeSymlink(
      CLAUDE_STATUS_LINE_OLDER,
      FIXTURE_NOW_MS,
    ),
  });

  const { host, commands } = createFakeHost({
    fs,
    env: {
      homeDir: "/Users/tester",
      cacheDir: "/Users/tester/.cache/omg-quota",
      env: { HOME: "/Users/tester" },
    },
  });

  const passiveId = await claudeQuotaProvider.resolvePassiveIdentity?.({
    target: { kind: "local" },
    host,
    nowMs: FIXTURE_NOW_MS,
  });
  expect(passiveId).toEqual({
    email: "claude-user@example.com",
    accountId: "claude-user@example.com",
    confidence: "verified",
  });

  const res = await claudeQuotaProvider.probe(makeProbeCtx(host));
  expect(res.availability).toBe("available");
  expect(res.planLabel).toBe("Max");
  expect(res.accountEmail).toBe("claude-user@example.com");
  expect(res.identityConfidence).toBe("verified");
  expect(res.claudeStatusLineState).toBe("foreign");
  expect(res.claudeForeignCommand).toBe("custom-statusline --compact");
  expect(commands.length).toBe(0);
});

test("claude: local absent/foreign/unreadable/installed states without cache never modify settings.json", async () => {
  // Foreign settings, no cache -> claude_status_line_not_enabled with foreign state
  const { fs: foreignFs } = createFakeFs({
    "/Users/tester/.claude/settings.json": fakeFile(CLAUDE_SETTINGS_FOREIGN),
  });
  const foreignRes = await claudeQuotaProvider.probe(
    makeProbeCtx(createFakeHost({ fs: foreignFs }).host),
  );
  expect(foreignRes.availability).toBe("claude_status_line_not_enabled");
  expect(foreignRes.claudeStatusLineState).toBe("foreign");
  expect(foreignRes.claudeForeignCommand).toBe("custom-statusline --compact");

  // Unreadable JSON settings -> unreadable
  const { fs: unreadableFs } = createFakeFs({
    "/Users/tester/.claude/settings.json": fakeFile(CLAUDE_SETTINGS_UNREADABLE),
  });
  const unreadableRes = await claudeQuotaProvider.probe(
    makeProbeCtx(createFakeHost({ fs: unreadableFs }).host),
  );
  expect(unreadableRes.availability).toBe("claude_status_line_not_enabled");
  expect(unreadableRes.claudeStatusLineState).toBe("unreadable");

  // Installed settings, no cache yet -> unavailable ("has not reported yet")
  const { fs: installedFs } = createFakeFs({
    "/Users/tester/.claude/settings.json": fakeFile(CLAUDE_SETTINGS_INSTALLED_OMG),
  });
  const installedRes = await claudeQuotaProvider.probe(
    makeProbeCtx(createFakeHost({ fs: installedFs }).host),
  );
  expect(installedRes.availability).toBe("unavailable");
  expect(installedRes.claudeStatusLineState).toBe("installed");
});

test("claude: remote probe is strictly read-only, parses all states, and never falls back to local FS", async () => {
  const script = buildClaudeRemoteProbeScript();
  expect(script.includes("write")).toBe(false);
  expect(script.includes("mkstemp")).toBe(false);
  expect(script.includes("omg-backup")).toBe(false);

  const okRes = parseClaudeRemoteOutput(CLAUDE_REMOTE_OK_PAYLOAD, FIXTURE_NOW_MS);
  expect(okRes.availability).toBe("available");
  expect(okRes.accountEmail).toBe("remote-claude@example.com");
  expect(okRes.identityConfidence).toBe("verified");
  expect(okRes.planLabel).toBe("Max");

  const foreignRes = parseClaudeRemoteOutput(
    CLAUDE_REMOTE_NOT_INSTALLED_FOREIGN_PAYLOAD,
    FIXTURE_NOW_MS,
  );
  expect(foreignRes.availability).toBe("claude_status_line_not_enabled");
  expect(foreignRes.claudeStatusLineState).toBe("foreign");
  expect(foreignRes.claudeForeignCommand).toBe("custom-remote-statusline");

  const absentRes = parseClaudeRemoteOutput(
    CLAUDE_REMOTE_NOT_INSTALLED_ABSENT_PAYLOAD,
    FIXTURE_NOW_MS,
  );
  expect(absentRes.availability).toBe("claude_status_line_not_enabled");
  expect(absentRes.claudeStatusLineState).toBe("absent");

  const noCacheRes = parseClaudeRemoteOutput(CLAUDE_REMOTE_NO_CACHE_PAYLOAD, FIXTURE_NOW_MS);
  expect(noCacheRes.availability).toBe("unavailable");
  expect(noCacheRes.claudeStatusLineState).toBe("installed");

  const errRes = parseClaudeRemoteOutput(CLAUDE_REMOTE_ERROR_PAYLOAD, FIXTURE_NOW_MS);
  expect(errRes.availability).toBe("unavailable");

  // Remote disconnect NEVER reads local claude-usage.json
  const { fs, reads } = createFakeFs({
    "/Users/tester/Library/Application Support/OMG/AgentQuota/claude-usage.json": fakeFile(
      CLAUDE_STATUS_LINE_EPOCH_AND_ISO,
    ),
  });
  const { host } = createFakeHost({ fs });
  const discRes = await claudeQuotaProvider.probe(
    makeProbeCtx(host, { target: REMOTE_DISCONNECTED }),
  );
  expect(discRes.availability).toBe("disconnected");
  expect(discRes.disconnected).toBe(true);
  expect(reads.length).toBe(0);
});

// ---------------------------------------------------------------------------
// 4. Antigravity Provider Tests
// ---------------------------------------------------------------------------

test("antigravity: parseAntigravityUsagePayload converts remaining_fraction, compacts Claude/GPT, handles disabled & omitted reset_time", () => {
  const res = parseAntigravityUsagePayload(ANTIGRAVITY_USAGE_FULL_JSON, {
    passiveAccountEmail: "inferred-agy@example.com",
    nowMs: FIXTURE_NOW_MS,
  });
  expect(res.availability).toBe("available");
  expect(res.source).toBe("cli");
  // Passive email must be tagged "inferred" (isolated per host)
  expect(res.accountEmail).toBe("inferred-agy@example.com");
  expect(res.identityConfidence).toBe("inferred");
  expect(res.windows?.length).toBe(4);

  // Gemini 5h: remaining 0.75 -> used 25% / remaining 75%
  expect(res.windows?.[0].label).toBe("Gemini · 5h");
  expect(res.windows?.[0].shortLabel).toBe("Gemini 5h");
  expect(res.windows?.[0].usedPercent).toBe(25);
  expect(res.windows?.[0].remainingPercent).toBe(75);
  expect(res.windows?.[0].tone).toBe("healthy");

  // Gemini weekly: disabled -> Off / neutral
  expect(res.windows?.[1].label).toBe("Gemini · weekly");
  expect(res.windows?.[1].shortLabel).toBe("Gemini wk");
  expect(res.windows?.[1].isEnabled).toBe(false);
  expect(res.windows?.[1].usedPercent).toBe(undefined);
  expect(res.windows?.[1].tone).toBe("neutral");

  // Claude and GPT Models -> Claude/GPT; 1.0 remaining with omitted reset_time
  expect(res.windows?.[2].label).toBe("Claude/GPT · 5h");
  expect(res.windows?.[2].shortLabel).toBe("Claude/GPT 5h");
  expect(res.windows?.[2].usedPercent).toBe(0);
  expect(res.windows?.[2].resetsAt).toBe(undefined);

  // 9-digit nanosecond ISO timestamp + warning tone (80% used)
  expect(res.windows?.[3].label).toBe("Claude/GPT · weekly");
  expect(res.windows?.[3].usedPercent).toBe(80);
  expect(res.windows?.[3].tone).toBe("warning");
  expect(res.windows?.[3].resetsAt).toBe(Date.parse("2026-12-08T15:00:00.123Z"));

  // Inline verified email & Google AI prefix stripping
  const verified = parseAntigravityUsagePayload(ANTIGRAVITY_USAGE_WITH_INLINE_ACCOUNT_JSON, {
    passiveAccountEmail: "ignored@example.com",
    nowMs: FIXTURE_NOW_MS,
  });
  expect(verified.accountEmail).toBe("verified-agy@example.com");
  expect(verified.identityConfidence).toBe("verified");
  expect(verified.planLabel).toBe("Ultra");

  // Single group omits group prefix in shortLabel
  const single = parseAntigravityUsagePayload(ANTIGRAVITY_USAGE_SINGLE_GROUP_JSON, {
    nowMs: FIXTURE_NOW_MS,
  });
  expect(single.windows?.[0].shortLabel).toBe("5h");
  expect(single.windows?.[1].shortLabel).toBe("mo");
  expect(single.identityConfidence).toBe("unconfirmed");

  expect(
    parseAntigravityUsagePayload(ANTIGRAVITY_USAGE_FAILURE_JSON, { nowMs: FIXTURE_NOW_MS })
      .availability,
  ).toBe("unavailable");
  expect(
    parseAntigravityUsagePayload(ANTIGRAVITY_USAGE_EMPTY_GROUPS_JSON, { nowMs: FIXTURE_NOW_MS })
      .availability,
  ).toBe("unavailable");
  expect(
    parseAntigravityUsagePayload("not json", { nowMs: FIXTURE_NOW_MS }).availability,
  ).toBe("unavailable");
});

test("antigravity: passive email logs, app_storage.json, and startup banner parsing (including 8 KiB boundary & downgrade)", async () => {
  expect(parseAntigravityEmailFromLog(ANTIGRAVITY_CLI_LOG_SAMPLE)).toBe("latest@example.com");
  expect(parseAntigravityAppStorageEmail(ANTIGRAVITY_APP_STORAGE_JSON)).toBe(
    "desktop-user@example.com",
  );

  expect(parseAntigravityBannerText(ANTIGRAVITY_BANNER_ULTRA)).toEqual({
    provider: "antigravity",
    email: "alice@example.com",
    accountId: "alice@example.com",
    planLabel: "Ultra",
    confidence: "verified",
  });
  expect(
    parseAntigravityBannerText(`${ANTIGRAVITY_BANNER_ULTRA}\n${ANTIGRAVITY_BANNER_DOWNGRADE_PRO}`),
  ).toEqual({
    provider: "antigravity",
    email: "alice@example.com",
    accountId: "alice@example.com",
    planLabel: "Pro",
    confidence: "verified",
  });
  expect(parseAntigravityBannerText(ANTIGRAVITY_BANNER_NO_MATCH)).toBe(null);
  expect(parseAntigravityBannerText(ANTIGRAVITY_BANNER_8K_BOUNDARY)).toEqual({
    provider: "antigravity",
    email: "carol@example.com",
    accountId: "carol@example.com",
    planLabel: "Ultra",
    confidence: "verified",
  });

  // resolvePassiveIdentity prefers cli.log / log/cli-*.log, falls back to app_storage.json, skips symlinks
  const { fs } = createFakeFs({
    "/Users/tester/.gemini/antigravity-cli/cli.log": fakeSymlink(ANTIGRAVITY_CLI_LOG_SAMPLE),
    "/Users/tester/Library/Application Support/Antigravity/app_storage.json": fakeFile(
      ANTIGRAVITY_APP_STORAGE_JSON,
    ),
  });
  const { host } = createFakeHost({ fs });
  const passive = await antigravityQuotaProvider.resolvePassiveIdentity?.({
    target: { kind: "local" },
    host,
    nowMs: FIXTURE_NOW_MS,
  });
  expect(passive).toEqual({
    email: "desktop-user@example.com",
    accountId: "desktop-user@example.com",
    confidence: "inferred",
  });
});

test("antigravity: respects manual-only guardrail, never invokes agy -p, parses remote payloads, and isolates disconnects", async () => {
  const script = buildAntigravityProbeScript();
  const unescapedScript = script.replaceAll("'\\''", "'");
  expect(unescapedScript.includes("'usage', '--json'")).toBe(true);
  expect(unescapedScript.includes("agy -p")).toBe(false);
  expect(unescapedScript.includes("'-p'")).toBe(false);

  const { host, commands } = createFakeHost({
    runCommand: async () => ({
      code: 0,
      stdout: ANTIGRAVITY_REMOTE_WRAPPED_OK_PAYLOAD,
      stderr: "",
    }),
  });

  // Auto-inspect with antigravityManualQuota=true -> awaiting_manual_trigger, ZERO commands!
  const manualGuard = await antigravityQuotaProvider.probe(
    makeProbeCtx(host, {
      manual: false,
      settings: { ...DEFAULT_AGENT_QUOTA_SETTINGS, antigravityManualQuota: true },
    }),
  );
  expect(manualGuard.availability).toBe("awaiting_manual_trigger");
  expect(commands.length).toBe(0);

  // Explicit manual refresh runs `agy usage --json`
  const manualRun = await antigravityQuotaProvider.probe(
    makeProbeCtx(host, {
      target: REMOTE_CONNECTED,
      manual: true,
    }),
  );
  expect(manualRun.availability).toBe("available");
  expect(manualRun.accountEmail).toBe("remote-agy@example.com");
  expect(manualRun.identityConfidence).toBe("inferred");
  expect(commands.length).toBe(1);

  // Wrapped error and raw fallback parsing
  expect(
    parseAntigravityCommandOutput(ANTIGRAVITY_REMOTE_ERROR_PAYLOAD, { nowMs: FIXTURE_NOW_MS })
      .reason,
  ).toBe("agy is not installed");
  const rawFallback = parseAntigravityCommandOutput(ANTIGRAVITY_USAGE_WITH_INLINE_ACCOUNT_JSON, {
    nowMs: FIXTURE_NOW_MS,
  });
  expect(rawFallback.availability).toBe("available");
  expect(rawFallback.identityConfidence).toBe("verified");

  // Disconnected remote NEVER invokes local CLI or local FS
  const { fs, reads } = createFakeFs({
    "/Users/tester/Library/Application Support/Antigravity/app_storage.json": fakeFile(
      ANTIGRAVITY_APP_STORAGE_JSON,
    ),
  });
  const { host: discHost, commands: discCmds } = createFakeHost({ fs });
  const discRes = await antigravityQuotaProvider.probe(
    makeProbeCtx(discHost, { target: REMOTE_DISCONNECTED, manual: true }),
  );
  expect(discRes.availability).toBe("disconnected");
  expect(discRes.disconnected).toBe(true);
  expect(discCmds.length).toBe(0);
  expect(reads.length).toBe(0);
});

// ---------------------------------------------------------------------------
// 5. Extensible Provider Registry
// ---------------------------------------------------------------------------

test("registry: built-in providers and custom provider registration/unregistration", () => {
  const builtIns = createBuiltInQuotaProviders();
  expect(builtIns.map((p) => p.id)).toEqual(["codex", "claude", "antigravity"]);

  const registry = createProviderRegistry();
  expect(registry.ids()).toEqual(["codex", "claude", "antigravity"]);
  expect(registry.has("codex")).toBe(true);
  expect(registry.has("custom-agent")).toBe(false);

  const customProvider: QuotaProvider = {
    id: "custom-agent",
    displayName: "Custom Agent",
    defaultTtlMs: 300_000,
    async probe() {
      return { availability: "unavailable", reason: "stub" };
    },
  };
  registry.register(customProvider);
  expect(registry.has("custom-agent")).toBe(true);
  expect(registry.get("custom-agent")?.displayName).toBe("Custom Agent");
  expect(registry.list().length).toBe(4);

  expect(registry.unregister("custom-agent")).toBe(true);
  expect(registry.has("custom-agent")).toBe(false);
});
