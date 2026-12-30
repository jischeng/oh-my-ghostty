// Exercise the real Settings window, registered extension and split/tab views.
import { expect, open, test } from "nsh/test";

const key = "nex.settings.v1";
const start = (overrides: object = {}) => open("../App.tsx", {
  platform: "macos", width: 1120, height: 650,
  storage: { [key]: JSON.stringify({
    onboarded: true, askFullDiskAccess: false, revision: 9, animationStyle: "off", toolbarLayout: "left", ...overrides,
  }) },
});

test("changing or unloading the selected icon pack refreshes both open panes and tab previews", async () => {
  const app = await start();
  const saved = () => JSON.parse(app.storage()[key] ?? "{}");
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.type("id:pane-terminal", "printf '\\033]2;Codex\\007'; exec cat");
    await app.keyboard.press("enter");
    await app.waitFor("id:sidebar-tab-0 >> id:tab-icon-stack");
    await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-codex");
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count("id:pane-terminal") === 2);
    await app.waitFor("id:pane-header >> id:agent-logo-codex");
    const label = app.accessibility("id:sidebar-tab-0")!.description;
    expect(label).toContain("2 panes");
    expect(label).toContain("Codex");
    // Pure original Rex stacked cards: focusing the new sibling shell pane places
    // shell on the front card with Codex peeking behind it; focusing Codex moves
    // Codex back to the front card with its logo.
    await app.waitFor("id:sidebar-tab-0 >> id:pane-mark-shell");
    const shellFront = app.layout("id:sidebar-tab-0 >> id:pane-mark-shell")!;
    const codexBack = app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!;
    expect(shellFront.width).toBeGreaterThan(codexBack.width);
    expect(codexBack.y).toBeLessThan(shellFront.y);
    await app.keyboard.press("cmd+alt+left");
    await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-codex");
    const codexFront = app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!;
    const shellBack = app.layout("id:sidebar-tab-0 >> id:pane-mark-shell")!;
    expect(codexFront.width).toBeGreaterThan(shellBack.width);
    expect(shellBack.y).toBeLessThan(codexFront.y);

    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-interface");
    await app.press("id:settings-nav-interface");
    await app.press("text:Customize tabs");
    await app.waitFor("id:agent-icon-theme");
    expect(app.texts("id:agent-icon-theme").join("")).toContain("OMG Classic");
    expect(app.count("id:page-tabs >> id:tab-icon-stack")).toBe(2);
    // Core ships only the pure Rex "stacked" renderer: layout picker is hidden until a plugin registers another.
    expect(app.count("id:tab-icon-layout")).toBe(0);
    expect(app.count("id:tab-icon-count")).toBe(1);
    await app.press("id:agent-icon-theme");
    await app.press("text:Nex");
    await app.waitUntil(() => saved().agentIconTheme === "nex");
    expect(app.count("id:agent-logo-codex")).toBe(0);
    expect(app.count("id:page-tabs >> id:program-glyph-codex")).toBe(1);

    await app.press("id:settings-nav-plugins");
    await app.press("id:classic-agent-icons-settings");
    await app.waitFor("id:page-classic-agent-icons");
    await app.press("id:use-classic-icons");
    await app.waitUntil(() => saved().agentIconTheme === "omg-classic");
    await app.press("id:settings-back");
    await app.press("id:classic-agent-icons-enabled");
    await app.waitUntil(() => saved().classicAgentIconsEnabled === false);
    expect(app.count("id:agent-logo-codex")).toBe(0);
    await app.press("id:settings-nav-interface");
    await app.press("text:Customize tabs");
    await app.press("text:Enable an icon pack in Plugins.");
    await app.press("id:classic-agent-icons-enabled");
    await app.waitUntil(() => saved().classicAgentIconsEnabled === true);
    expect(saved().agentIconTheme).toBe("omg-classic");
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:pane-header >> id:agent-logo-codex");
    await app.waitFor("id:sidebar-tab-0 >> id:tab-icon-stack");
    await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-codex");
    expect(app.count("id:pane-terminal")).toBe(2);
    await app.press("id:hide-sidebar");
    await app.waitFor("id:tab-0 >> id:tab-icon-stack");
    await app.waitFor("id:tab-0 >> id:agent-logo-codex");
  } finally {
    app.dispose();
  }
}, 60000);

test("a saved legacy 'panes' layout and stack limit fall back cleanly to pure Rex stacked cards", async () => {
  const app = await start({ tabIconLayout: "panes", tabIconCount: 1, toolbarLayout: "above" });
  try {
    await app.waitFor("id:tab-0 >> id:tab-icon-stack", { timeout: 20000 });
    expect(app.count("id:tab-icon-map")).toBe(0);
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "tab icon settings");
    await app.press("id:palette-row-view.tabIcons");
    await app.waitFor("id:tab-icon-count");
    expect(app.count("id:tab-icon-layout")).toBe(0);
    expect(app.accessibility("id:tab-icon-count >> label:1")?.pressed).toBe("true");
  } finally {
    app.dispose();
  }
}, 40000);
