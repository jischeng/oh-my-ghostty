// Security, privacy, provenance, and persistence audit tests:
// - Strictly token-free persisted JSON (zero tokens, Bearer, sk-, OAuth,
//   cookies, Authorization, raw stderr, or forbidden keys).
// - Redaction of credential-bearing error messages & stack traces.
// - Legacy OMG Apple Reference Date seed import safety.
// - Zero mutation of user config / Claude settings.json & zero Codex reset-credit consumption.
// - Clear provenance distinction (live vs cached vs mock; mock never persisted).

import { expect, test } from "nsh/test";
import { APPLE_REFERENCE_DATE_OFFSET_SECONDS, buildQuotaWindow } from "../src/extensions/agent-quota/format";
import { createFakeQuotaHost, LOCAL_TARGET } from "../src/extensions/agent-quota/host";
import {
  assertNoSecretsInSerializedCache,
  containsForbiddenSecret,
  deserializePersistedCache,
  importLegacyOmgSeed,
  redactErrorMessage,
  sanitizePersistedSnapshot,
  serializePersistedCache,
} from "../src/extensions/agent-quota/persistence";
import { createAgentQuotaController } from "../src/extensions/agent-quota/store";
import type { PersistedQuotaCacheV1, QuotaProvider } from "../src/extensions/agent-quota/types";

test("persisted cache strictly excludes all tokens, credentials, stderr, and mock snapshots", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });

  const codexProvider: QuotaProvider = {
    id: "codex",
    displayName: "Codex",
    defaultTtlMs: 900_000,
    async probe(ctx) {
      return {
        availability: "available",
        source: "cli",
        accountEmail: "dev@example.com",
        identityConfidence: "verified",
        planLabel: "Pro",
        windows: [
          buildQuotaWindow({
            id: "primary",
            label: "5-hour",
            shortLabel: "5h",
            kind: "session",
            usedPercent: 30,
            resetsAt: ctx.nowMs + 3_600_000,
          }),
        ],
        credits: { label: "Credits", value: "$12.50" },
        resetCreditsCount: 2,
        lastSuccessAt: ctx.nowMs,
      };
    },
  };

  const failingProvider: QuotaProvider = {
    id: "claude",
    displayName: "Claude",
    defaultTtlMs: 900_000,
    async probe() {
      throw new Error(
        "HTTP 401 Authorization: Bearer sk-ant-secret1234567890\nCookie: session=abc\nrefresh_token=xyz\n    at secretFn (/internal/path.ts:42)",
      );
    },
  };

  const mockProvider: QuotaProvider = {
    id: "antigravity",
    displayName: "Antigravity",
    defaultTtlMs: 900_000,
    async probe(ctx) {
      return {
        availability: "available",
        provenance: "mock",
        source: "mock",
        accountEmail: "mock@example.com",
        identityConfidence: "verified",
        planLabel: "Ultra",
        windows: [
          buildQuotaWindow({
            id: "gemini-5h",
            label: "Gemini · 5h",
            shortLabel: "5h",
            kind: "session",
            usedPercent: 10,
          }),
        ],
        lastSuccessAt: ctx.nowMs,
      };
    },
  };

  const controller = createAgentQuotaController({
    host,
    providers: [codexProvider, failingProvider, mockProvider],
  });

  const liveSnap = await controller.inspect("codex", LOCAL_TARGET);
  const errSnap = await controller.inspect("claude", LOCAL_TARGET);
  const mockSnap = await controller.refresh("antigravity", LOCAL_TARGET);

  // Provenance distinction verified.
  expect(liveSnap.provenance).toBe("live");
  expect(mockSnap.provenance).toBe("mock");

  // Error reason is single-line and strictly redacted.
  expect(errSnap.reason).not.toContain("sk-ant-secret1234567890");
  expect(errSnap.reason).not.toContain("refresh_token");
  expect(errSnap.reason).not.toContain("\n");
  expect(containsForbiddenSecret(errSnap.reason ?? "")).toBe(false);

  // Full persisted cache passes recursive secret/forbidden-key audit and excludes mock snapshots.
  const persistedJson = host.storage.getValue();
  expect(persistedJson !== null).toBe(true);
  const audit = assertNoSecretsInSerializedCache(persistedJson!);
  expect(audit).toEqual({ ok: true, violations: [] });
  expect(persistedJson!).not.toContain("mock@example.com");
  expect(persistedJson!).not.toContain("Bearer");
  expect(persistedJson!).not.toContain("sk-");
  expect(persistedJson!).not.toContain("refresh_token");
  expect(persistedJson!).not.toContain("Authorization");
  expect(persistedJson!).not.toContain("Cookie");

  // Reloading from storage restores codex as "cached" provenance (distinct from "live").
  const host2 = createFakeQuotaHost({
    nowMs: host.clock.now(),
    initialStorage: persistedJson,
  });
  const controller2 = createAgentQuotaController({ host: host2, providers: [codexProvider] });
  await controller2.hydrateFromStorage();
  expect(controller2.getSnapshot("codex", LOCAL_TARGET).provenance).toBe("cached");
});

test("serializer strips adversarial secret fields and never persists unverified accounts in accountReports", () => {
  const poisoned = {
    provider: "codex",
    source: "cli",
    planLabel: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature",
    accountEmail: "dev@example.com",
    accountId: "dev@example.com",
    identityConfidence: "unconfirmed",
    token: "sk-live-secret-999999999",
    oauth_token: "oauth-secret",
    stderr: "raw stderr line",
    windows: [
      buildQuotaWindow({ id: "primary", label: "5-hour", shortLabel: "5h", kind: "session", usedPercent: 40 }),
    ],
    lastSuccessAt: 1_800_000_000_000,
  };

  const sanitized = sanitizePersistedSnapshot(poisoned);
  expect(sanitized !== null).toBe(true);
  expect(sanitized!.planLabel).toBe(undefined);
  expect("token" in (sanitized as unknown as Record<string, unknown>)).toBe(false);
  expect("stderr" in (sanitized as unknown as Record<string, unknown>)).toBe(false);

  const cache: PersistedQuotaCacheV1 = {
    version: 1,
    slots: { codex: sanitized! },
    hostAccounts: {},
    accountReports: { "codex::dev@example.com": sanitized! },
    accountPlans: {},
    lastAttempts: {},
  };
  const json = serializePersistedCache(cache);
  expect(assertNoSecretsInSerializedCache(json).ok).toBe(true);

  const decoded = deserializePersistedCache(json);
  // Unconfirmed snapshot must NOT survive in shared accountReports.
  expect(Object.keys(decoded.accountReports).length).toBe(0);
});

test("redactErrorMessage neutralizes tokens, API keys, JWTs, cookies, and stack traces", () => {
  const dirty = new Error(
    "Failed with Bearer abcdef123456 and sk-proj-999999999 and AIzaSyA12345678901234567890\n    at internal.ts:10",
  );
  const clean = redactErrorMessage(dirty);
  expect(clean).not.toContain("abcdef123456");
  expect(clean).not.toContain("sk-proj-999999999");
  expect(clean).not.toContain("AIzaSyA12345678901234567890");
  expect(clean).not.toContain("internal.ts");
  expect(containsForbiddenSecret(clean)).toBe(false);
});

test("importLegacyOmgSeed converts Apple Reference Date and drops negative/zero timestamps and secrets", () => {
  const appleSec = 820_000_000;
  const rawSeed = JSON.stringify({
    reports: {
      codex: {
        provider: "codex",
        planLabel: "pro",
        accountEmail: "dev@example.com",
        token: "sk-must-be-dropped-123456",
        windows: [
          {
            id: "primary",
            label: "5-hour",
            shortLabel: "5h",
            kind: "session",
            usedPercent: 45,
            resetsAt: appleSec + 3600,
          },
          {
            id: "secondary",
            label: "Weekly",
            shortLabel: "wk",
            kind: "weekly",
            usedPercent: 20,
            resetsAt: -APPLE_REFERENCE_DATE_OFFSET_SECONDS,
          },
        ],
        readAt: appleSec,
      },
    },
  });

  const imported = importLegacyOmgSeed(rawSeed);
  const slot = imported.slots["codex"];
  expect(slot !== undefined).toBe(true);
  expect(slot!.source).toBe("omg_seed");
  expect(slot!.lastSuccessAt).toBe((appleSec + APPLE_REFERENCE_DATE_OFFSET_SECONDS) * 1000);
  expect(slot!.windows[0]!.resetsAt).toBe((appleSec + 3600 + APPLE_REFERENCE_DATE_OFFSET_SECONDS) * 1000);
  expect(slot!.windows[1]!.resetsAt).toBe(undefined);
  expect(assertNoSecretsInSerializedCache(serializePersistedCache(imported)).ok).toBe(true);
});

test("store and host never invoke reset-credit consume or mutate files during lifecycle", async () => {
  const settingsPath = "/virtual/home/.claude/settings.json";
  const originalSettings = JSON.stringify({ statusLine: { command: "custom-user-bar" } });
  const host = createFakeQuotaHost({
    nowMs: 1_800_000_000_000,
    files: { [settingsPath]: { content: originalSettings, mtimeMs: 1_700_000_000_000 } },
  });

  const passiveProvider: QuotaProvider = {
    id: "claude",
    displayName: "Claude",
    defaultTtlMs: 900_000,
    localPassiveReadOnly: true,
    async probe(ctx) {
      const bytes = await ctx.host.fs?.readFile(settingsPath);
      expect(bytes !== null).toBe(true);
      return {
        availability: "claude_status_line_not_enabled",
        claudeStatusLineState: "foreign",
        reason: "Foreign Claude statusLine configured",
      };
    },
  };

  const controller = createAgentQuotaController({ host, providers: [passiveProvider] });
  controller.enable();
  const snap = await controller.inspect("claude", LOCAL_TARGET);
  expect(snap.availability).toBe("claude_status_line_not_enabled");
  expect(snap.claudeStatusLineState).toBe("foreign");

  // Verify settings.json is untouched and zero dangerous commands were issued.
  const afterStat = await host.fs!.lstat(settingsPath);
  const afterBytes = await host.fs!.readFile(settingsPath);
  expect(afterStat?.mtimeMs).toBe(1_700_000_000_000);
  expect(new TextDecoder().decode(afterBytes!)).toBe(originalSettings);
  expect(
    host.commandCalls.some((c) => c.argv.join(" ").includes("rateLimitResetCredit/consume")),
  ).toBe(false);

  controller.dispose();
});

test("invalid slot and account bindings are rejected on reload", () => {
  const report = {
    provider: "codex", source: "cli", accountId: "dev@example.invalid", identityConfidence: "verified",
    windows: [buildQuotaWindow({ id: "primary", label: "5-hour", shortLabel: "5h", kind: "session", usedPercent: 40 })],
    lastSuccessAt: 1800000000000,
  };
  const raw = JSON.stringify({
    version: 1,
    slots: { "claude@dev": report, codex: { ...report, accountId: "sk-rejected-fixture@example.invalid" } },
    hostAccounts: { "codex@dev": "wrong@example.invalid" },
    accountReports: { "codex::wrong@example.invalid": report },
  });
  const restored = deserializePersistedCache(raw);
  expect(restored.slots["claude@dev"]).toBe(undefined);
  expect(restored.slots["codex@dev"]).toBe(undefined);
  expect(restored.slots.codex?.accountId).toBe(undefined);
  expect(restored.slots.codex?.identityConfidence).toBe("unconfirmed");
});
