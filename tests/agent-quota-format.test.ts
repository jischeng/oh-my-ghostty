// Unit tests for Agent Quota formatting, clamping, rounding, tone thresholds,
// countdowns, ISO-8601/nanoseconds, Apple Reference Date, and identity rules.

import { expect, test } from "nsh/test";
import {
  APPLE_REFERENCE_DATE_OFFSET_SECONDS,
  buildQuotaWindow,
  canShareAccountAcrossHosts,
  clampPercent,
  deriveRemainingPercent,
  formatAntigravityPlanLabel,
  formatPercent,
  formatPlanLabel,
  formatRelativeAge,
  formatRemainingPercent,
  formatResetCountdown,
  hasSnapshotRolledOver,
  isFiniteNumber,
  makeAccountKey,
  makeHostKey,
  makeSlotKey,
  normalizeAccountId,
  normalizeAntigravityGroupName,
  parseISO8601ToMs,
  parsePositiveCreditValue,
  parseTimestampToMs,
  quotaToneForUsage,
  roundHalfAwayPercent,
  sortProviderSnapshots,
  tightestQuotaWindow,
  usedPercentFromRemainingFraction,
  worstQuotaTone,
} from "../src/extensions/agent-quota/format";
import type { AgentQuotaSnapshot } from "../src/extensions/agent-quota/types";

test("percent clamping, half-away rounding, and finite checks", () => {
  expect(clampPercent(-10)).toBe(0);
  expect(clampPercent(105)).toBe(100);
  expect(clampPercent(42.5)).toBe(42.5);

  expect(isFiniteNumber(0)).toBe(true);
  expect(isFiniteNumber(true)).toBe(false);
  expect(isFiniteNumber(false)).toBe(false);
  expect(isFiniteNumber(Number.NaN)).toBe(false);
  expect(isFiniteNumber(Number.POSITIVE_INFINITY)).toBe(false);
  expect(isFiniteNumber("50")).toBe(false);

  // Round half away from zero matching Swift Double.rounded()
  expect(roundHalfAwayPercent(0.5)).toBe(1);
  expect(roundHalfAwayPercent(7.5)).toBe(8);
  expect(roundHalfAwayPercent(92.5)).toBe(93);
  expect(formatPercent(0.5)).toBe("1%");
  expect(formatPercent(7.5)).toBe("8%");
  expect(formatPercent(92.5)).toBe("93%");
  expect(formatRemainingPercent(24.5)).toBe("25% left");

  expect(deriveRemainingPercent(25, true)).toBe(75);
  expect(deriveRemainingPercent(25, false)).toBe(undefined);
  expect(usedPercentFromRemainingFraction(0.75)).toBe(25);
  expect(usedPercentFromRemainingFraction(-0.5)).toBe(100);
  expect(usedPercentFromRemainingFraction(1.5)).toBe(0);
});

test("exact tone thresholds and worst/tightest window selection", () => {
  expect(quotaToneForUsage(69.9)).toBe("healthy");
  expect(quotaToneForUsage(70.0)).toBe("warning");
  expect(quotaToneForUsage(90.0)).toBe("warning");
  expect(quotaToneForUsage(90.01)).toBe("danger");
  expect(quotaToneForUsage(undefined)).toBe("neutral");
  expect(quotaToneForUsage(95, false)).toBe("neutral");

  const windows = [
    buildQuotaWindow({ id: "w1", label: "5-hour", shortLabel: "5h", kind: "session", usedPercent: 40 }),
    buildQuotaWindow({ id: "w2", label: "Weekly", shortLabel: "wk", kind: "weekly", usedPercent: 85 }),
    buildQuotaWindow({ id: "w3", label: "Off", shortLabel: "off", kind: "other", isEnabled: false, usedPercent: 99 }),
  ];
  expect(worstQuotaTone(windows)).toBe("warning");
  expect(tightestQuotaWindow(windows)?.id).toBe("w2");
  expect(tightestQuotaWindow(windows)?.remainingPercent).toBe(15);
});

test("reset countdown and relative age boundaries", () => {
  const now = 1_800_000_000_000;
  const sec = 1000;
  const min = 60 * sec;
  const hr = 60 * min;
  const day = 24 * hr;

  expect(formatResetCountdown(now, now)).toBe(null);
  expect(formatResetCountdown(now - 5 * sec, now)).toBe(null);
  expect(formatResetCountdown(now + 20 * sec, now)).toBe("1m");
  expect(formatResetCountdown(now + 59 * min, now)).toBe("59m");
  expect(formatResetCountdown(now + 60 * min, now)).toBe("1h");
  expect(formatResetCountdown(now + 90 * min, now)).toBe("1h30m");
  expect(formatResetCountdown(now + 23 * hr + 45 * min, now)).toBe("23h45m");
  expect(formatResetCountdown(now + 24 * hr, now)).toBe("1d");
  expect(formatResetCountdown(now + 26 * hr, now)).toBe("1d2h");
  expect(formatResetCountdown(now + 48 * hr, now)).toBe("2d");

  expect(formatRelativeAge(now - 10 * sec, now)).toBe("just now");
  expect(formatRelativeAge(now - 3 * min, now)).toBe("3m ago");
  expect(formatRelativeAge(now - 2 * hr, now)).toBe("2h ago");
  expect(formatRelativeAge(now - 2 * day, now)).toBe("2d ago");

  expect(
    hasSnapshotRolledOver(
      {
        windows: [
          buildQuotaWindow({ id: "five_hour", label: "5-hour", shortLabel: "5h", kind: "session", usedPercent: 50, resetsAt: now }),
        ],
      },
      now,
    ),
  ).toBe(true);
});

test("ISO-8601 (nanoseconds & offsets) and Apple Reference Date timestamps", () => {
  const baseMs = Date.UTC(2026, 11, 29, 10, 30, 0, 123);
  expect(parseISO8601ToMs("2026-12-29T10:30:00.123456789Z")).toBe(baseMs);
  expect(parseISO8601ToMs("2026-12-29T18:30:00+08:00")).toBe(Date.UTC(2026, 11, 29, 10, 30, 0, 0));
  expect(parseISO8601ToMs("2026-12-29T05:30:00.5-05:00")).toBe(Date.UTC(2026, 11, 29, 10, 30, 0, 500));
  expect(parseISO8601ToMs("2026-02-30T10:00:00Z")).toBe(undefined);
  expect(parseISO8601ToMs("1970-01-01T00:00:00Z")).toBe(undefined);

  // Apple Reference Date (+978307200s) and negative/zero rejection.
  const appleTs = 820_000_000;
  expect(parseTimestampToMs(appleTs, { acceptAppleReferenceDate: true })).toBe(
    (appleTs + APPLE_REFERENCE_DATE_OFFSET_SECONDS) * 1000,
  );
  expect(parseTimestampToMs(-APPLE_REFERENCE_DATE_OFFSET_SECONDS, { acceptAppleReferenceDate: true })).toBe(undefined);
  expect(parseTimestampToMs(0)).toBe(undefined);
  expect(parseTimestampToMs(1_800_000_000)).toBe(1_800_000_000_000);
  expect(parseTimestampToMs(1_800_000_000_500)).toBe(1_800_000_000_500);
});

test("account normalization, strict cross-host sharing guard, plans, groups, credits, and sorting", () => {
  expect(normalizeAccountId("  Shared@Example.COM ")).toBe("shared@example.com");
  expect(normalizeAccountId("Claude Opus")).toBe(undefined);
  expect(normalizeAccountId("bad email@example.com")).toBe(undefined);
  expect(normalizeAccountId("@example.com")).toBe(undefined);

  expect(canShareAccountAcrossHosts("shared@example.com", "verified")).toBe(true);
  expect(canShareAccountAcrossHosts("shared@example.com", "inferred")).toBe(false);
  expect(canShareAccountAcrossHosts("shared@example.com", "unconfirmed")).toBe(false);
  expect(canShareAccountAcrossHosts(undefined, "verified")).toBe(false);

  expect(formatPlanLabel("plus")).toBe("Plus");
  expect(formatPlanLabel("  max  ")).toBe("Max");
  expect(formatAntigravityPlanLabel("Google AI Ultra")).toBe("Ultra");
  expect(formatAntigravityPlanLabel("google ai pro")).toBe("Pro");
  expect(normalizeAntigravityGroupName("Gemini models")).toBe("Gemini");
  expect(normalizeAntigravityGroupName("Claude and GPT Models")).toBe("Claude/GPT");
  expect(normalizeAntigravityGroupName("Claude & GPT")).toBe("Claude/GPT");

  expect(parsePositiveCreditValue("0", false)).toBe(undefined);
  expect(parsePositiveCreditValue("0.00", false)).toBe(undefined);
  expect(parsePositiveCreditValue("$0.00", true)).toBe(undefined);
  expect(parsePositiveCreditValue("0E-10", true)).toBe(undefined);
  expect(parsePositiveCreditValue("-0.0", true)).toBe(undefined);
  expect(parsePositiveCreditValue("$12.50", true)).toBe("$12.50");

  expect(makeHostKey({ kind: "local" })).toBe("local");
  expect(makeHostKey({ kind: "remote", hostId: "dev-box", connectionState: "connected" })).toBe("remote:dev-box");
  expect(makeSlotKey("codex", { kind: "local" })).toBe("codex");
  expect(makeSlotKey("codex", { kind: "remote", hostId: "dev-box", connectionState: "connected" })).toBe("codex@dev-box");
  expect(makeAccountKey("codex", "Dev@Example.com")).toBe("codex::dev@example.com");

  const mk = (provider: string): AgentQuotaSnapshot => ({
    provider,
    hostKey: "local",
    availability: "available",
    provenance: "cached",
    identityConfidence: "unconfirmed",
    windows: [],
    isStale: false,
  });
  const sorted = sortProviderSnapshots(
    [mk("antigravity"), mk("custom-z"), mk("claude"), mk("codex"), mk("custom-a")],
    "claude",
  );
  expect(sorted.map((s) => s.provider)).toEqual([
    "claude",
    "codex",
    "antigravity",
    "custom-a",
    "custom-z",
  ]);
});
