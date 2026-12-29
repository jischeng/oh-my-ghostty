// Run only through scripts/test-omg-ssh.py --ui-server <isolated nexd>.
// The script supplies a key-pinned loopback host and a disposable server.
import { expect, open, test } from "nsh/test";

test("connect from the palette, split on the same host and open a local shell beside it", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1440, height: 850,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, sidebarVisible: false, revision: 8 }) },
  });
  const palette = async (query: string, key: string) => {
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.press("id:palette-row-" + key);
  };
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await palette("omg ssh", "tab.omgSSH");
  await app.type("id:palette-input", "nex-test");
  await app.press("id:palette-row-omg-ssh-connect");
  await app.waitFor("id:tab-1", { timeout: 10000 });
  await app.waitUntil(() => app.texts().some((t) => t.includes("/nxt-")), { timeout: 15000 });
  await app.type("id:pane-terminal", "mkdir -p ui-project/remote-child && cd ui-project");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts().some((t) => t.endsWith("/ui-project")), { timeout: 8000 });
  await palette("go to directory", "pane.goToDirectory");
  await app.waitFor("id:palette-row-remote-child", { timeout: 8000 });
  await app.press("id:palette-row-remote-child");
  await app.waitUntil(() => !app.shows("id:palette-input"));
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts().some((t) => t.endsWith("/remote-child")), { timeout: 8000 });

  // The local test host has the exact same absolute directory. A normal
  // new tab must still start at the local home rather than that directory.
  await app.press("id:toolbar-new-tab");
  await app.waitFor("id:tab-2", { timeout: 5000 });
  expect(app.texts("id:tab-2").join("").includes("remote-child")).toBe(false);
  await app.press("id:tab-1");
  await app.waitUntil(() => app.texts("id:pane-header").some((t) => t.includes("remote-child")));
  await app.keyboard.press("cmd+d");
  await app.waitUntil(() => app.texts("id:pane-header").filter((t) =>
    t.includes("nex-test") && t.includes("/remote-child")).length === 2, { timeout: 15000 });
  await palette("split with local", "pane.splitLocal");
  await app.waitUntil(() => app.count("id:pane-header") === 3, { timeout: 8000 });
  const labels = app.texts("id:pane-header");
  expect(labels.filter((t) => t.includes("nex-test")).length).toBe(2);
  expect(labels.filter((t) => t.includes("/remote-child")).length).toBe(2);
  app.dispose();
}, 90000);
