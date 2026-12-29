// Disposable loopback only. The host fixture sets NEX_TEST_SIDE in its own temporary home.
import { expect, open, test } from "nsh/test";
test("Git Inspector reads from omgd through the session server, and follows a local split", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1440, height: 850,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, sidebarVisible: false, revision: 9, toolbarLayout: "above" }) },
  });
  const palette = async (query: string, key: string) => {
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.press("id:palette-row-" + key);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await palette("omg ssh", "tab.omgSSH");
    await app.type("id:palette-input", "nex-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitFor("id:tab-1", { timeout: 10000 });
    await app.waitUntil(() => app.texts().some((t) => t.includes("/nxt-")), { timeout: 15000 });
    await app.type("id:pane-terminal", "test \"$NEX_TEST_SIDE\" = remote && mkdir gitproj && git init -qb remote-check gitproj && echo remote-data > gitproj/readme.md && cd gitproj");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().some((t) => t.endsWith("/gitproj")), { timeout: 8000 });
    await app.press("id:git-toggle");
    await app.waitFor("text:remote-check", { timeout: 9000 });
    await app.waitFor("text:nex-test");
    await app.waitFor("text:readme.md");
    await app.press("id:git-file-0");
    await app.waitFor("text:+remote-data", {timeout: 5000});
    await palette("split with local", "pane.splitLocal");
    await app.waitFor("text:Local", {timeout: 5000});
    expect(app.count("text:+remote-data")).toBe(0);
    expect(app.count("text:remote-check")).toBe(0);
    expect(app.count("id:pane-terminal")).toBe(2);
  } catch(e) {
    throw new Error(String(e) + " " + JSON.stringify(app.texts()).slice(-800));
  } finally { app.dispose(); }
}, 75000);
