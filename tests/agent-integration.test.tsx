// Settings manages only the OMG integration. A saved preference alone
// must never install it on a machine that only has Rex.
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/agent-integration.test.tsx

import { expect, open, test } from "nsh/test";

const KEY = "nex.settings.v1";

async function start(saved: Record<string, unknown>, partial = true) {
  let installed = false;
  const asked: string[] = [];
  const app = await open("../App.tsx", {
    width: 1200,
    height: 720,
    platform: "macos",
    storage: { [KEY]: JSON.stringify({ onboarded: true, ...saved }) },
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
    modules: {
      "nex-native": {
        "Nex.agentIntegration": (action: string) => {
          asked.push(action);
          if (action === "setup" || action === "remove") {
            installed = action === "setup";
            partial = false;
          }
          return { installed, partly: installed || partial, changed: [], error: null };
        },
      },
    },
  });
  await app.waitUntil(() => asked.includes("status"), { timeout: 10000 });
  return { app, asked };
}

test("a value saved before revision 9 is no one's choice: nothing is set up", async () => {
  const { app, asked } = await start({ revision: 8, agentIntegration: true });
  expect(asked).not.toContain("setup");
  app.dispose();
});

test("turned on in OMG, a partial install is completed at launch", async () => {
  const { app, asked } = await start({ revision: 9, agentIntegration: true });
  await app.waitUntil(() => asked.includes("setup"), { timeout: 5000 });
  app.dispose();
});

test("never turned on, nothing is set up", async () => {
  const { app, asked } = await start({ revision: 9 });
  expect(asked).not.toContain("setup");
  app.dispose();
});

test("a Rex-only profile remains untouched until OMG is enabled explicitly", async () => {
  const { app, asked } = await start({ revision: 9, agentIntegration: true }, false);
  try {
    await app.waitFor("id:toolbar-palette");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.waitFor("id:agent-integration-toggle");
    expect(app.texts("id:agent-integration").join(" ")).toContain("OMG agent integration");
    expect(asked).toEqual(["status"]);
    await app.press("id:agent-integration-toggle");
    await app.waitUntil(() => asked.includes("setup"));
    await app.press("id:agent-integration-toggle");
    await app.waitUntil(() => asked.includes("remove"));
    expect(asked).toEqual(["status", "setup", "remove"]);
  } finally {
    app.dispose();
  }
});

test("a partial OMG installation can be removed without completing setup", async () => {
  const { app, asked } = await start({ revision: 9 });
  try {
    await app.waitFor("id:toolbar-palette");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.waitFor("id:agent-integration-toggle");
    expect(app.texts("id:agent-integration").join(" ")).toContain("Partially installed");
    await app.press("id:agent-integration-toggle");
    await app.waitUntil(() => asked.includes("remove"));
    expect(asked).toEqual(["status", "remove"]);
  } finally {
    app.dispose();
  }
});
