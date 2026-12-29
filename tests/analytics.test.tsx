// Verify that even imported settings cannot enable upstream telemetry.
import { expect, open, test } from "nsh/test";

type Batch = { site: string; events: { name: string; url: string; user_id?: string; props?: Record<string, unknown> }[] };

async function run(opts: { installed: boolean; share?: boolean }) {
  const sent: Batch[] = [];
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7, askFullDiskAccess: false, shareUsage: opts.share ?? true }) },
    network: {
      "POST https://nsmetry.huacnlee-account.workers.dev/api/events/batch": (request) => {
        sent.push(JSON.parse(request.body ?? "{}"));
        return { status: 204 };
      },
    },
    modules: opts.installed ? { "nsh/updater": { shellInfo: { version: "9.9.9", build: 1 }, checkForUpdate: () => null } } : undefined,
  });
  await app.waitFor("id:toolbar-palette", { timeout: 20000 });
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.press("id:palette-row-app.settings");
  await app.waitFor("id:settings-nav-general", { timeout: 10000 });
  await app.press("id:settings-nav-terminal");
  return { app, sent };
}

test("an installed OMG ignores a legacy opt-in to Nex analytics", async () => {
  const { app, sent } = await run({ installed: true });
  await app.setLifecycle("background");
  await app.wait(500);
  expect(sent).toHaveLength(0);
  expect(app.storage()["nsmetry.uid"]).toBe(undefined);
  app.dispose();
});

test("turned off, it sends nothing", async () => {
  const { app, sent } = await run({ installed: true, share: false });
  await app.setLifecycle("background");
  await app.wait(500);
  expect(sent).toHaveLength(0);
  app.dispose();
});

test("run from the source, it sends nothing and keeps no id", async () => {
  const { app, sent } = await run({ installed: false });
  await app.setLifecycle("background");
  await app.wait(500);
  expect(sent).toHaveLength(0);
  expect(app.storage()["nsmetry.uid"]).toBe(undefined);
  app.dispose();
});
