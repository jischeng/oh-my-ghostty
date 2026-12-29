import { expect, test } from "nsh/test";
import { buildQuotaWindow } from "../src/extensions/agent-quota/format";
import { createFakeQuotaHost, LOCAL_TARGET } from "../src/extensions/agent-quota/host";
import { createAgentQuotaController } from "../src/extensions/agent-quota/store";
import type {
  AccountObservation, ProviderProbeContext, QuotaProvider, QuotaTarget,
} from "../src/extensions/agent-quota/types";

const remote: QuotaTarget = {
  kind: "remote", hostId: "test@build", hostLabel: "test@build", sessionId: "remote-pty",
  connectionState: "connected",
};
const oldId = "old@example.invalid";
const newId = "next@example.invalid";

function fixture() {
  const host = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
  let login: AccountObservation = { state: "verified", accountId: oldId };
  let reported = oldId;
  let fail = false;
  let checks = 0;
  const probes: ProviderProbeContext[] = [];
  const provider: QuotaProvider = {
    id: "codex", displayName: "Codex", defaultTtlMs: 900000,
    async checkAccount() { checks++; return login; },
    async probe(ctx) {
      probes.push(ctx);
      if (fail) return { availability: "error", reason: "Try later" };
      return {
        availability: "available", source: "cli", accountEmail: reported,
        identityConfidence: "verified", planLabel: reported === oldId ? "Pro" : "Team",
        windows: [buildQuotaWindow({
          id: "session", label: "5-hour", kind: "session", shortLabel: "5h",
          usedPercent: reported === oldId ? 90 : 12, resetsAt: ctx.nowMs + 3600000,
        })],
        lastSuccessAt: ctx.nowMs,
      };
    },
  };
  const controller = createAgentQuotaController({ host, providers: [provider] });
  controller.enable();
  return {
    host, controller, provider, probes, checks: () => checks,
    login: (id: string) => { login = { state: "verified", accountId: id }; reported = id; },
    identity: (observation: AccountObservation) => { login = observation; },
    fail: () => { fail = true; },
  };
}

test("fresh cache uses account-only checks, and concurrent checks are coalesced per host", async () => {
  const f = fixture();
  const initial = await f.controller.inspect("codex", remote);
  expect(initial.accountId).toBe(oldId);
  const writes = f.host.storage.getWriteCount();
  await Promise.all([f.controller.inspect("codex", remote), f.controller.inspect("codex", remote)]);
  expect(f.checks()).toBe(1);
  expect(f.probes.length).toBe(1);
  expect(f.host.storage.getWriteCount()).toBe(writes);
  await f.controller.inspect("codex", { ...remote, connectionState: "disconnected" });
  expect(f.checks()).toBe(1);
  f.login(newId);
  const changed = await f.controller.inspect("codex", remote);
  expect(changed.windows[0].usedPercent).toBe(12);
  expect(changed.accountId).toBe(newId);
  expect(f.probes.length).toBe(2);
  expect(f.probes[1].target).toBe(remote);
  expect(f.host.storage.getValue()).not.toContain(oldId);
  f.controller.dispose();
});

test("an explicit sign-out removes only the affected host and never consults a transcript", async () => {
  const f = fixture();
  await f.controller.inspect("codex", LOCAL_TARGET);
  await f.controller.inspect("codex", remote);
  const probes = f.probes.length;
  f.identity({ state: "signed-out" });
  const snap = await f.controller.inspect("codex", remote);
  expect(snap.availability).toBe("unavailable");
  expect(snap.windows).toEqual([]);
  expect(f.probes.length).toBe(probes);
  expect(f.controller.getSnapshot("codex", LOCAL_TARGET).accountId).toBe(oldId);
  const cache = JSON.parse(f.host.storage.getValue()!);
  expect(cache.slots.codex.accountId).toBe(oldId);
  expect(cache.slots["codex@test@build"]).toBeUndefined();
  f.controller.dispose();
});

test("a changed account cannot inherit the previous report on a failed or mismatched reload", async () => {
  for (const fail of [false, true]) {
    const f = fixture();
    await f.controller.inspect("codex", remote);
    f.identity({ state: "verified", accountId: newId });
    if (fail) f.fail();
    const result = await f.controller.inspect("codex", remote);
    expect(result.windows).toEqual([]);
    expect(f.controller.getSnapshot("codex", remote).accountId).toBeUndefined();
    expect(f.host.storage.getValue()).not.toContain(oldId);
    f.controller.dispose();
  }
});

test("a late identity reply cannot erase a newer manual report or mutate a disposed controller", async () => {
  for (const dispose of [false, true]) {
    const f = fixture();
    await f.controller.inspect("codex", LOCAL_TARGET);
    let finish!: (observation: AccountObservation) => void;
    const wait = new Promise<AccountObservation>(resolve => { finish = resolve; });
    f.provider.checkAccount = () => wait;
    const pending = f.controller.inspect("codex", LOCAL_TARGET);
    if (dispose) f.controller.dispose();
    else {
      f.provider.checkAccount = async () => ({ state: "verified", accountId: newId });
      f.login(newId);
      await f.controller.refresh("codex", LOCAL_TARGET);
    }
    const before = f.host.storage.getValue();
    finish({ state: "signed-out" });
    await pending;
    expect(f.host.storage.getValue()).toBe(before);
    expect(before).toContain(dispose ? oldId : newId);
    f.controller.dispose();
  }
});
