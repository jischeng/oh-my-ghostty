// Run with omg-dev isolated-ssh test-forge. No public API or account is used.
import { expect, open, test } from "nsh/test";

test("an SSH inspector runs the remote CLI only and loses its preview on target changes", async () => {
  const app = await open("../../App.tsx", {
    width: 1220, height: 740, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      language: "en", revision: 9, onboarded: true, keymap: "default", toolbarLayout: "above",
      colorScheme: "dark", animationStyle: "off", inspectorWidth: 390, closeConfirm: "never",
    }) },
  });
  const has = (name: string) => app.waitFor("id:" + name, { timeout: 20000 });
  const cd = async (path: string, leaf: string) => {
    await app.type("id:pane-terminal", 'cd "' + path + '" && clear');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes(leaf), { timeout: 15000 });
  };
  try {
    await has("pane-terminal");
    await app.wait(400);
    await cd("$OMG_FORGE_FIXTURE/forge-demo", "forge-demo");
    await app.press("id:git-toggle");
    await app.press("id:inspector-tabs-forge");
    await has("forge-pr-185");
    expect(app.texts("id:forge-pr-185").join(" ")).toContain("Restore keyboard");
    await app.press("id:forge-pr-185");
    await has("forge-body");
    await app.keyboard.press("ctrl+shift+p");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await has("forge-host");
    expect(app.texts("id:forge-host").join(" ")).toContain("omg-ssh-test");
    expect(app.count("id:forge-detail")).toBe(0);
    await has("forge-error");
    expect(app.count("id:forge-pr-185")).toBe(0);
    await cd("$OMG_FORGE_REMOTE/remote-demo", "remote-demo");
    await has("forge-host");
    await has("forge-pr-185");
    await app.press("id:forge-pr-185");
    await has("forge-body");
    expect(app.texts("id:forge-heading").join(" ")).toContain("Remote only");
    await app.screenshot(".nsh/forge/remote.png");
    await app.press("id:forge-sections-changes");
    await has("forge-unavailable");
    expect(app.count("id:forge-detail")).toBe(0);
    expect(app.count("id:forge-pr-185")).toBe(0);
    await app.screenshot(".nsh/forge/remote-offline.png");
    await app.waitFor("id:forge-pr-185", { timeout: 40000 });
    expect(app.texts("id:forge-pr-185").join(" ")).toContain("Remote only");
    expect(app.count("id:forge-detail")).toBe(0);
    expect(app.count("id:forge-diff")).toBe(0);
    await app.press("id:forge-remote");
    await app.chooseMenuItem("upstream · github.com/orbit/terminal");
    await has("forge-error");
    expect(app.texts("id:forge-error").join(" ")).toContain("Install gh");
    expect(app.count("id:forge-pr-185")).toBe(0);
    await app.screenshot(".nsh/forge/remote-missing.png");
  } catch (error) {
    await app.screenshot(".nsh/forge/remote-failure.png");
    throw error;
  } finally { app.dispose(); }
}, 100000);
