// Comprehensive store & controller tests covering host/account isolation,
// cross-host verified sharing, SSH disconnect isolation, TTL/rollover,
// failure backoff, immutable lastSuccessAt, race/dedup protection,
// Remote Runtime adapter compatibility, and full enable/disable/dispose teardown.

import { expect, test } from "nsh/test";
import { buildQuotaWindow, formatAntigravityPlanLabel } from "../src/extensions/agent-quota/format";
import {
  createFakeQuotaHost,
  createRemoteRuntimeHostAdapter,
  LOCAL_TARGET,
  QuotaTransportError,
  targetFromRemoteRuntime,
} from "../src/extensions/agent-quota/host";
import { createAgentQuotaController } from "../src/extensions/agent-quota/store";
import type {
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaProvider,
  QuotaTarget,
  RemoteRuntimePaneTarget,
} from "../src/extensions/agent-quota/types";

const REMOTE_DEV: QuotaTarget = {
  kind: "remote",
  hostId: "user@dev-box",
  hostLabel: "user@dev-box",
  sessionId: "pty-dev",
  connectionState: "connected",
};

const REMOTE_WORK: QuotaTarget = {
  kind: "remote",
  hostId: "user@work-box",
  hostLabel: "user@work-box",
  sessionId: "pty-work",
  connectionState: "connected",
};

const REMOTE_DEV_DISCONNECTED: QuotaTarget = {
  ...REMOTE_DEV,
  connectionState: "disconnected",
};

function makeWindow(usedPercent: number, resetsAt?: number) {
  return buildQuotaWindow({
    id: "five_hour",
    label: "5-hour",
    shortLabel: "5h",
    kind: "session",
    usedPercent,
    resetsAt,
  });
}

function stubProvider(
  id: string,
  probeImpl: (ctx: ProviderProbeContext) => Promise<ProviderProbeResult> | ProviderProbeResult,
  extra: Partial<QuotaProvider> = {},
): QuotaProvider {
  return {
    id,
    displayName: id,
    defaultTtlMs: 15 * 60 * 1000,
    probe: async (ctx) => probeImpl(ctx),
    ...extra,
  };
}

test("local and remote hosts stay isolated, honor cache TTL, and persist/reload cleanly without no-op writes", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let calls = 0;

  const codex = stubProvider("codex", (ctx) => {
    calls += 1;
    const isRemote = ctx.target.kind === "remote";
    return {
      availability: "available",
      source: "cli",
      accountEmail: isRemote ? "remote@example.com" : "local@example.com",
      identityConfidence: "verified",
      planLabel: isRemote ? "Team" : "Pro",
      windows: [makeWindow(isRemote ? 60 : 20, ctx.nowMs + 3_600_000)],
      lastSuccessAt: ctx.nowMs,
    };
  });

  const controller = createAgentQuotaController({ host, providers: [codex] });
  const local1 = await controller.inspect("codex", LOCAL_TARGET);
  expect(local1.availability).toBe("available");
  expect(local1.provenance).toBe("live");
  expect(local1.windows[0]!.usedPercent).toBe(20);
  expect(calls).toBe(1);

  const remote1 = await controller.inspect("codex", REMOTE_DEV);
  expect(remote1.windows[0]!.usedPercent).toBe(60);
  expect(remote1.hostLabel).toBe("user@dev-box");
  expect(calls).toBe(2);

  // Repeat inspect within TTL hits memory cache with zero probes and zero extra storage writes.
  const writesBefore = host.storage.getWriteCount();
  const local2 = await controller.inspect("codex", LOCAL_TARGET);
  expect(local2.windows[0]!.usedPercent).toBe(20);
  expect(calls).toBe(2);
  expect(host.storage.getWriteCount()).toBe(writesBefore);

  // Manual refresh forces a new probe.
  await controller.refresh("codex", LOCAL_TARGET);
  expect(calls).toBe(3);

  // Reloading into a fresh controller restores both local and remote slots from storage.
  const host2 = createFakeQuotaHost({
    nowMs: host.clock.now(),
    initialStorage: host.storage.getValue(),
  });
  let reloadCalls = 0;
  const controller2 = createAgentQuotaController({
    host: host2,
    providers: [
      stubProvider("codex", () => {
        reloadCalls += 1;
        return { availability: "unavailable", reason: "should not probe" };
      }),
    ],
  });
  await controller2.hydrateFromStorage();
  const restoredLocal = await controller2.inspect("codex", LOCAL_TARGET);
  const restoredRemote = await controller2.inspect("codex", REMOTE_DEV);
  expect(restoredLocal.provenance).toBe("cached");
  expect(restoredLocal.windows[0]!.usedPercent).toBe(20);
  expect(restoredRemote.provenance).toBe("cached");
  expect(restoredRemote.windows[0]!.usedPercent).toBe(60);
  expect(reloadCalls).toBe(0);
  expect(host2.storage.getWriteCount()).toBe(0);
});

test("cross-host sharing works ONLY for verified matching emails, isolates different/inferred/unconfirmed accounts, and supports rebinding", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let workEmail = "work@company.com";
  let sharedUsage = 25;
  const callsByHost: Record<string, number> = {};

  const codex = stubProvider("codex", (ctx) => {
    const key = ctx.target.kind === "local" ? "local" : ctx.target.hostId;
    callsByHost[key] = (callsByHost[key] ?? 0) + 1;
    if (key === "user@work-box") {
      return {
        availability: "available",
        source: "cli",
        accountEmail: workEmail,
        identityConfidence: "verified",
        windows: [makeWindow(workEmail === "work@company.com" ? 80 : sharedUsage)],
        lastSuccessAt: ctx.nowMs,
      };
    }
    return {
      availability: "available",
      source: "cli",
      accountEmail: key === "local" ? "Shared@Example.com" : "shared@example.com",
      identityConfidence: "verified",
      windows: [makeWindow(sharedUsage)],
      lastSuccessAt: ctx.nowMs,
    };
  });

  const unconfirmedProvider = stubProvider("claude", (ctx) => {
    const isRemote = ctx.target.kind === "remote";
    return {
      availability: "available",
      source: "status_line",
      accountEmail: "maybe@example.com",
      accountDisplayLabel: "Claude Opus",
      // "inferred" on local, "unconfirmed" on remote — neither may share!
      identityConfidence: isRemote ? "unconfirmed" : "inferred",
      windows: [makeWindow(isRemote ? 77 : 11)],
      lastSuccessAt: ctx.nowMs,
    };
  });

  const controller = createAgentQuotaController({
    host,
    providers: [codex, unconfirmedProvider],
  });

  // Initial fetch on local, dev-box (same verified email), and work-box (different email).
  await controller.inspect("codex", LOCAL_TARGET);
  await controller.inspect("codex", REMOTE_DEV);
  await controller.inspect("codex", REMOTE_WORK);
  expect(controller.getSnapshot("codex", LOCAL_TARGET).windows[0]!.usedPercent).toBe(25);
  expect(controller.getSnapshot("codex", REMOTE_DEV).windows[0]!.usedPercent).toBe(25);
  expect(controller.getSnapshot("codex", REMOTE_WORK).windows[0]!.usedPercent).toBe(80);

  // Advance past 15m TTL and refresh local -> dev-box updates automatically without re-fetching dev-box!
  host.clock.advance(15 * 60 * 1000 + 1000);
  sharedUsage = 55;
  await controller.inspect("codex", LOCAL_TARGET);
  const devCallsBefore = callsByHost["user@dev-box"];
  const devAfter = await controller.inspect("codex", REMOTE_DEV);
  expect(devAfter.windows[0]!.usedPercent).toBe(55);
  expect(callsByHost["user@dev-box"]).toBe(devCallsBefore);
  // work-box remains completely isolated.
  expect(controller.getSnapshot("codex", REMOTE_WORK).windows[0]!.usedPercent).toBe(80);

  // Rebind work-box to shared@example.com via manual refresh -> merges into shared group.
  workEmail = "shared@example.com";
  sharedUsage = 68;
  await controller.refresh("codex", REMOTE_WORK);
  expect(controller.getSnapshot("codex", LOCAL_TARGET).windows[0]!.usedPercent).toBe(68);
  expect(controller.getSnapshot("codex", REMOTE_DEV).windows[0]!.usedPercent).toBe(68);
  expect(controller.getSnapshot("codex", REMOTE_WORK).windows[0]!.usedPercent).toBe(68);

  // Strictly verify inferred & unconfirmed identities NEVER share across hosts.
  await controller.inspect("claude", LOCAL_TARGET);
  await controller.inspect("claude", REMOTE_DEV);
  expect(controller.getSnapshot("claude", LOCAL_TARGET).windows[0]!.usedPercent).toBe(11);
  expect(controller.getSnapshot("claude", REMOTE_DEV).windows[0]!.usedPercent).toBe(77);
});

test("SSH disconnect NEVER falls back to local Mac cache or local probes", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let localProbes = 0;
  let remoteProbes = 0;

  const codex = stubProvider("codex", (ctx) => {
    if (ctx.target.kind === "local") {
      localProbes += 1;
      return {
        availability: "available",
        source: "cli",
        accountEmail: "mac@example.com",
        identityConfidence: "verified",
        windows: [makeWindow(15)],
        lastSuccessAt: ctx.nowMs,
      };
    }
    remoteProbes += 1;
    throw new QuotaTransportError("SSH tunnel dropped");
  });

  const controller = createAgentQuotaController({ host, providers: [codex] });

  // Populate local Mac cache first.
  const localSnap = await controller.inspect("codex", LOCAL_TARGET);
  expect(localSnap.windows[0]!.usedPercent).toBe(15);
  expect(localProbes).toBe(1);

  // 1. Disconnected remote target directly -> NEVER probes local, NEVER shows local's 15%.
  const discSnap = await controller.inspect("codex", REMOTE_DEV_DISCONNECTED);
  expect(discSnap.availability).toBe("disconnected");
  expect(discSnap.connectionState).toBe("disconnected");
  expect(discSnap.windows.length).toBe(0);
  expect(localProbes).toBe(1);
  expect(remoteProbes).toBe(0);

  // 2. Connected remote that throws QuotaTransportError mid-flight -> disconnected, zero local fallback.
  const errSnap = await controller.inspect("codex", REMOTE_DEV);
  expect(errSnap.availability).toBe("disconnected");
  expect(errSnap.connectionState).toBe("disconnected");
  expect(errSnap.windows.length).toBe(0);
  expect(localProbes).toBe(1);
  expect(remoteProbes).toBe(1);
});

test("failed refresh NEVER overwrites lastSuccessAt or drops last good windows, and applies exponential backoff", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  const initialTime = host.clock.now();
  let shouldFail = false;
  let probes = 0;

  const codex = stubProvider("codex", (ctx) => {
    probes += 1;
    if (shouldFail) {
      throw new Error("temporary network timeout");
    }
    return {
      availability: "available",
      source: "cli",
      accountEmail: "dev@example.com",
      identityConfidence: "verified",
      windows: [makeWindow(35, ctx.nowMs + 3_600_000)],
      lastSuccessAt: ctx.nowMs,
    };
  });

  const controller = createAgentQuotaController({ host, providers: [codex] });
  const okSnap = await controller.inspect("codex", LOCAL_TARGET);
  expect(okSnap.lastSuccessAt).toBe(initialTime);
  expect(okSnap.windows[0]!.usedPercent).toBe(35);
  expect(probes).toBe(1);

  // Advance past 15m TTL and fail the auto refresh.
  host.clock.advance(16 * 60 * 1000);
  shouldFail = true;
  const fail1 = await controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(2);
  expect(fail1.availability).toBe("available");
  expect(fail1.lastSuccessAt).toBe(initialTime); // IMMUTABLE!
  expect(fail1.windows[0]!.usedPercent).toBe(35); // Preserved!
  expect(fail1.isStale).toBe(true);
  expect(fail1.refreshError).toContain("temporary network timeout");

  // 30s later: still within 60s failure backoff -> auto inspect skips probe.
  host.clock.advance(30 * 1000);
  await controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(2);

  // 61s after failure 1: auto retry runs and fails again -> backoff doubles to 120s.
  host.clock.advance(31 * 1000);
  await controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(3);

  // 90s after failure 2: still inside 120s exponential backoff -> skipped.
  host.clock.advance(90 * 1000);
  await controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(3);

  // Manual refresh bypasses backoff, fails, and STILL preserves lastSuccessAt!
  const manualFail = await controller.refresh("codex", LOCAL_TARGET);
  expect(probes).toBe(4);
  expect(manualFail.lastSuccessAt).toBe(initialTime);
  expect(manualFail.windows[0]!.usedPercent).toBe(35);
});

test("rate-limit reset rollover marks snapshot stale and eligible for refresh", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let used = 92;
  let probes = 0;

  const codex = stubProvider("codex", (ctx) => {
    probes += 1;
    return {
      availability: "available",
      source: "cli",
      windows: [makeWindow(used, ctx.nowMs + 5 * 60 * 1000)],
      lastSuccessAt: ctx.nowMs,
    };
  });

  const controller = createAgentQuotaController({ host, providers: [codex] });
  const snap1 = await controller.inspect("codex", LOCAL_TARGET);
  expect(snap1.isStale).toBe(false);
  expect(probes).toBe(1);

  // Advance 5 minutes (less than 15m TTL, but window resetsAt has rolled over!).
  host.clock.advance(5 * 60 * 1000);
  expect(controller.getSnapshot("codex", LOCAL_TARGET).isStale).toBe(true);

  used = 5;
  const snap2 = await controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(2);
  expect(snap2.windows[0]!.usedPercent).toBe(5);
  expect(snap2.isStale).toBe(false);
});

test("in-flight dedup, tab-switch dedup, and out-of-order race protection", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let resolveSlow!: (res: ProviderProbeResult) => void;
  let resolveFast!: (res: ProviderProbeResult) => void;
  let probes = 0;

  const codex = stubProvider("codex", () => {
    probes += 1;
    if (probes === 1) {
      return new Promise<ProviderProbeResult>((resolve) => {
        resolveSlow = resolve;
      });
    }
    return new Promise<ProviderProbeResult>((resolve) => {
      resolveFast = resolve;
    });
  });

  const controller = createAgentQuotaController({ host, providers: [codex] });

  // Concurrent auto inspects (e.g. rapid tab switching back and forth) coalesce onto 1 fetch.
  const p1 = controller.inspect("codex", LOCAL_TARGET);
  const p2 = controller.inspect("codex", LOCAL_TARGET);
  expect(probes).toBe(1);
  expect(controller.isRefreshing("codex", LOCAL_TARGET)).toBe(true);

  // Manual refresh supersedes slow auto fetch; fast manual resolves FIRST, then slow resolves LATE.
  const pManual = controller.refresh("codex", LOCAL_TARGET);
  expect(probes).toBe(2);

  resolveFast({
    availability: "available",
    source: "cli",
    windows: [makeWindow(10)],
    lastSuccessAt: host.clock.now() + 100,
  });
  const fastSnap = await pManual;
  expect(fastSnap.windows[0]!.usedPercent).toBe(10);

  // Late slow response MUST NOT overwrite the newer manual snapshot!
  resolveSlow({
    availability: "available",
    source: "cli",
    windows: [makeWindow(95)],
    lastSuccessAt: host.clock.now(),
  });
  await Promise.all([p1, p2]);
  expect(controller.getSnapshot("codex", LOCAL_TARGET).windows[0]!.usedPercent).toBe(10);
  expect(controller.isRefreshing("codex", LOCAL_TARGET)).toBe(false);
});

test("Antigravity auto-refresh default, optional manual-only opt-in, verified sharing, and banner plan upgrades & downgrades", async () => {
  const host = createFakeQuotaHost({
    nowMs: 1_800_000_000_000,
    accountHints: {
      local: [{ provider: "antigravity", email: "dev@example.com", confidence: "verified" }],
    },
  });
  let probes = 0;

  const antigravity = stubProvider(
    "antigravity",
    (ctx) => {
      probes += 1;
      return {
        availability: "available",
        source: "cli",
        accountEmail: "dev@example.com",
        identityConfidence: "verified",
        windows: [makeWindow(25, ctx.nowMs + 3_600_000)],
        lastSuccessAt: ctx.nowMs,
      };
    },
    {
      manualOnlySettingAware: true,
      parseViewportBanner(text) {
        const match = /Antigravity CLI[^\n]*\n\s*(\S+@\S+)\s*\(([^)]+)\)/.exec(text);
        if (!match) return null;
        return {
          provider: "antigravity",
          email: match[1],
          planLabel: formatAntigravityPlanLabel(match[2]),
          confidence: "verified",
        };
      },
    },
  );

  // Default settings auto-refresh Antigravity automatically without manual trigger!
  const autoController = createAgentQuotaController({ host, providers: [antigravity] });
  const defaultAutoSnap = await autoController.inspect("antigravity", LOCAL_TARGET);
  expect(defaultAutoSnap.availability).toBe("available");
  expect(probes).toBe(1);
  autoController.dispose();

  // Explicit manual-only opt-in blocks automatic inspect (0 additional probes) when enabled.
  const host2 = createFakeQuotaHost({
    nowMs: 1_800_000_000_000,
    accountHints: {
      local: [{ provider: "antigravity", email: "dev@example.com", confidence: "verified" }],
    },
  });
  probes = 0;
  const controller = createAgentQuotaController({
    host: host2,
    providers: [antigravity],
    settings: { antigravityManualQuota: true },
  });

  const autoSnap = await controller.inspect("antigravity", LOCAL_TARGET);
  expect(autoSnap.availability).toBe("awaiting_manual_trigger");
  expect(probes).toBe(0);

  // Manual check on remote shares immediately to local via verified host hint (0 local CLI calls!).
  const remoteSnap = await controller.refresh("antigravity", REMOTE_DEV);
  expect(remoteSnap.availability).toBe("available");
  expect(probes).toBe(1);

  const localShared = await controller.inspect("antigravity", LOCAL_TARGET);
  expect(localShared.availability).toBe("available");
  expect(localShared.provenance).toBe("cached");
  expect(localShared.windows[0]!.usedPercent).toBe(25);
  expect(probes).toBe(1);

  // Remote banner upgrades plan to Ultra across all bound hosts, then downgrades to Pro.
  expect(
    controller.observeViewportText("Antigravity CLI 1.5.24\ndev@example.com (Google AI Ultra)", REMOTE_DEV),
  ).toBe(true);
  expect(controller.getSnapshot("antigravity", LOCAL_TARGET).planLabel).toBe("Ultra");
  expect(controller.getSnapshot("antigravity", REMOTE_DEV).planLabel).toBe("Ultra");

  expect(
    controller.observeViewportText("Antigravity CLI 1.5.25\ndev@example.com (Google AI Pro)", REMOTE_DEV),
  ).toBe(true);
  expect(controller.getSnapshot("antigravity", LOCAL_TARGET).planLabel).toBe("Pro");
  expect(controller.getSnapshot("antigravity", REMOTE_DEV).planLabel).toBe("Pro");

  // Turning antigravityManualQuota off reuses fresh cache, then refreshes at 15m + 1s.
  controller.setSettings({ antigravityManualQuota: false });
  await controller.inspect("antigravity", LOCAL_TARGET);
  expect(probes).toBe(1);
  host2.clock.advance(15 * 60 * 1000 + 1000);
  await controller.inspect("antigravity", LOCAL_TARGET);
  expect(probes).toBe(2);
});

test("enable/disable/dispose lifecycle strictly releases all listeners, timers, and aborts/drops in-flight tasks", async () => {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let resolveHanging!: (res: ProviderProbeResult) => void;
  let observedAbort = false;
  let probes = 0;

  const codex = stubProvider("codex", (ctx) => {
    probes += 1;
    ctx.signal.addEventListener("abort", () => {
      observedAbort = true;
    });
    return new Promise<ProviderProbeResult>((resolve) => {
      resolveHanging = resolve;
    });
  });

  const controller = createAgentQuotaController({
    host,
    providers: [codex],
    settings: { foregroundTickMs: 60_000 },
  });

  // Disabled initially: zero listeners, zero timers.
  expect(controller.isEnabled()).toBe(false);
  expect(host.activePaneListenerCount()).toBe(0);
  expect(host.activeFocusListenerCount()).toBe(0);
  expect(host.clock.activeTimerCount()).toBe(0);

  let stateNotifications = 0;
  controller.subscribe(() => {
    stateNotifications += 1;
  });

  // Enable: attaches listeners and 1 foreground interval.
  controller.enable();
  expect(controller.isEnabled()).toBe(true);
  expect(host.activePaneListenerCount()).toBe(1);
  expect(host.activeFocusListenerCount()).toBe(1);
  expect(host.clock.activeIntervalCount()).toBe(1);

  // Hiding panel pauses foreground interval immediately.
  controller.setVisible(false);
  expect(host.clock.activeIntervalCount()).toBe(0);
  controller.setVisible(true);
  expect(host.clock.activeIntervalCount()).toBe(1);

  // Start an in-flight probe, then disable() mid-flight!
  const pending = controller.inspect("codex", LOCAL_TARGET);
  expect(controller.isRefreshing("codex", LOCAL_TARGET)).toBe(true);

  controller.disable();
  expect(controller.isEnabled()).toBe(false);
  expect(observedAbort).toBe(true);
  expect(host.activePaneListenerCount()).toBe(0);
  expect(host.activeFocusListenerCount()).toBe(0);
  expect(host.clock.activeTimerCount()).toBe(0);
  expect(controller.isRefreshing("codex", LOCAL_TARGET)).toBe(false);

  // Late completion of aborted task MUST NOT mutate cache!
  resolveHanging({
    availability: "available",
    source: "cli",
    windows: [makeWindow(99)],
    lastSuccessAt: host.clock.now(),
  });
  await pending;
  expect(controller.getSnapshot("codex", LOCAL_TARGET).windows.length).toBe(0);

  // Advancing clock while disabled triggers zero ticks/probes.
  const probesAtDisable = probes;
  host.clock.advance(5 * 60 * 1000);
  expect(probes).toBe(probesAtDisable);

  // dispose() permanently clears subscribers and ignores subsequent enable().
  controller.dispose();
  expect(controller.isDisposed()).toBe(true);
  const notificationsAtDispose = stateNotifications;
  controller.enable();
  expect(controller.isEnabled()).toBe(false);
  expect(stateNotifications).toBe(notificationsAtDispose);
  expect(host.clock.activeTimerCount()).toBe(0);
});

test("createRemoteRuntimeHostAdapter enforces target isolation, disconnect semantics, and timeout clamping", async () => {
  let focusedTarget: RemoteRuntimePaneTarget | null = {
    pane: 2,
    location: { Ssh: { host: "alice@prod", session: "pty-1" } },
    cwd: "/srv/app",
    generation: "ssh-gen-1",
    serverGeneration: 1,
  };
  let lastTimeout = 0;

  const adapter = createRemoteRuntimeHostAdapter({
    getFocusedTarget: () => focusedTarget,
    getFocusedPane: () => ({
      id: 2,
      cwd: "/srv/app",
      program: "codex",
      title: "codex",
      context: {
        location: { Ssh: { host: "alice@prod", session: "pty-1" } },
        state: focusedTarget ? "Ready" : "Disconnected",
        generation: "ssh-gen-1",
      },
    }),
    runPaneCommand: async (_target, _argv, timeoutMs) => {
      lastTimeout = timeoutMs ?? 0;
      return { code: 0, stdout: Array.from(new TextEncoder().encode("ok")), stderr: [] };
    },
  });

  const activePane = adapter.getActivePane!();
  expect(activePane?.target.kind).toBe("remote");
  expect(activePane?.activeProvider).toBe("codex");

  // Clamps excessive timeout to 30_000 ms (execution.rs limit) and decodes UTF-8 bytes.
  const res = await adapter.runCommand(activePane!.target, ["echo", "ok"], { timeoutMs: 99_999 });
  expect(res?.stdout).toBe("ok");
  expect(lastTimeout).toBe(30_000);

  // Target mismatch (requesting local while focused pane is remote) returns null, never runs cross-host.
  expect(await adapter.runCommand(LOCAL_TARGET, ["echo", "ok"])).toBe(null);

  // When SSH disconnects (focusedPaneTarget() becomes null), targetFromRemoteRuntime stays remote disconnected!
  focusedTarget = null;
  const disconnectedPane = adapter.getActivePane!();
  expect(disconnectedPane?.target.kind).toBe("remote");
  if (disconnectedPane?.target.kind === "remote") {
    expect(disconnectedPane.target.connectionState).toBe("disconnected");
  }
  const disconnectedTarget = targetFromRemoteRuntime(null, {
    paneId: 2,
    context: {
      location: { Ssh: { host: "alice@prod", session: "pty-1" } },
      state: "Reconnecting",
      generation: "ssh-gen-1",
    },
  });
  expect(disconnectedTarget?.kind).toBe("remote");
  if (disconnectedTarget?.kind === "remote") {
    expect(disconnectedTarget.connectionState).toBe("connecting");
  }

  // Attempting runCommand on disconnected remote throws QuotaTransportError (never runs locally!).
  let threwTransport = false;
  try {
    await adapter.runCommand(disconnectedPane!.target, ["echo", "ok"]);
  } catch (err) {
    threwTransport = err instanceof QuotaTransportError;
  }
  expect(threwTransport).toBe(true);
});

test("a recycled pane id or a stale raw Ready context cannot revive a quota request", async () => {
  const initial: RemoteRuntimePaneTarget = {
    pane: 1, generation: "same", serverGeneration: 1, location: "Local", cwd: "/work",
  };
  let focused: RemoteRuntimePaneTarget | null = initial;
  let calls = 0;
  const bridge = createRemoteRuntimeHostAdapter({
    getFocusedTarget: () => focused,
    getFocusedPane: () => ({
      id: 1, cwd: "/work", title: "Claude", program: "codex",
      context: { location: "Local", generation: "same", state: "Ready" },
    }),
    runPaneCommand: async () => {
      calls++;
      // Focused target identity changed before the reply.
      focused = { ...initial, serverGeneration: 2 };
      return { code: 0, stdout: [65], stderr: [] };
    },
  });
  const pane = bridge.getActivePane!()!;
  expect(pane.activeProvider).toBe("codex");
  expect(await bridge.runCommand(pane.target, ["true"])).toBe(null);
  expect(await bridge.runCommand(pane.target, ["true"])).toBe(null);
  expect(calls).toBe(1);
  focused = null;
  expect(bridge.getActivePane!()).toBe(null);
  const stale = targetFromRemoteRuntime(null, {
    context: { location: { Ssh: { host: "dev", session: "abc" } }, generation: "same", state: "Ready" },
  });
  expect(stale?.kind === "remote" && stale.connectionState === "disconnected").toBe(true);
});

test("a different account takes precedence over an older host timestamp, then losing identity detaches it", async () => {
  const host = createFakeQuotaHost();
  let account: string | undefined = "prior@example.invalid";
  let used = 10;
  const provider = stubProvider("codex", (ctx) => ({
    availability: "available", source: "cli", accountEmail: account,
    identityConfidence: account ? "verified" : "unconfirmed",
    windows: [makeWindow(used)],
    lastSuccessAt: ctx.nowMs - used * 1000,
  }));
  const controller = createAgentQuotaController({ host, providers: [provider] });
  await controller.inspect("codex");
  account = "current@example.invalid";
  used = 50;
  await controller.inspect("codex", LOCAL_TARGET, { force: true });
  expect(controller.getSnapshot("codex").accountEmail).toBe(account);
  expect(controller.getSnapshot("codex").windows[0].usedPercent).toBe(50);
  account = undefined;
  used = 60;
  await controller.inspect("codex", LOCAL_TARGET, { force: true });
  expect(controller.getSnapshot("codex").accountEmail).toBe(undefined);
  // An update elsewhere to the account previously bound here must not
  // replace the now-unconfirmed local report.
  account = "current@example.invalid";
  used = 15;
  await controller.refresh("codex", REMOTE_DEV);
  expect(controller.getSnapshot("codex").windows[0].usedPercent).toBe(60);
  const reloaded = createAgentQuotaController({ host, providers: [provider] });
  await reloaded.hydrateFromStorage();
  expect(reloaded.getSnapshot("codex").windows[0].usedPercent).toBe(60);
  expect(reloaded.getSnapshot("codex").accountId).toBe(undefined);
});
