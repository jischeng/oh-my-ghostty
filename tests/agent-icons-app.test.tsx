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
    // Restored "stacked" default: focusing the sibling shell pane keeps the AI
    // agent (Codex) promoted on the front card with the shell peeking behind it,
    // so the agent logo never disappears behind a generic terminal tile.
    await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-codex");
    const codexFront = app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!;
    const shellBack = app.layout("id:sidebar-tab-0 >> id:pane-mark-shell")!;
    expect(codexFront.width).toBeGreaterThan(shellBack.width);
    expect(shellBack.y).toBeLessThan(codexFront.y);
    await app.keyboard.press("cmd+alt+left");
    await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-codex");
    expect(app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!.width).toBe(codexFront.width);

    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-interface");
    await app.press("id:settings-nav-interface");
    await app.press("text:Customize tabs");
    await app.waitFor("id:agent-icon-theme");
    expect(app.texts("id:agent-icon-theme").join("")).toContain("OMG Classic");
    expect(app.count("id:page-tabs >> id:tab-icon-stack")).toBe(2);
    expect(app.count("id:tab-icon-count")).toBe(1);
    await app.press("id:agent-icon-theme");
    await app.press("text:Nex");
    await app.waitUntil(() => saved().agentIconTheme === "nex");
    expect(app.count("id:agent-logo-codex")).toBe(0);
    expect(app.count("id:page-tabs >> id:program-glyph-codex")).toBe(1);
    await app.press("label:Pane layout");
    await app.waitUntil(() => saved().tabIconLayout === "panes");
    expect(app.count("id:tab-icon-count")).toBe(0);
    expect(app.count("id:page-tabs >> id:tab-icon-map")).toBe(2);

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
    await app.waitFor("id:sidebar-tab-0 >> id:tab-icon-map");
    expect(app.count("id:pane-terminal")).toBe(2);
    // Redesigned "panes" wireframe moves the focused cell highlight across splits
    // while keeping the Codex logo clearly visible on top of the split frame.
    await app.waitFor("id:sidebar-tab-0 >> id:tab-icon-map >> id:agent-logo-codex");
    const leftFocus = app.layout("id:sidebar-tab-0 >> id:tab-icon-focus")!;
    await app.keyboard.press("cmd+alt+right");
    await app.waitUntil(() => app.layout("id:sidebar-tab-0 >> id:tab-icon-focus")!.x > leftFocus.x);
    expect(app.count("id:sidebar-tab-0 >> id:tab-icon-map >> id:agent-logo-codex")).toBe(1);
    await app.keyboard.press("cmd+alt+left");
    await app.waitUntil(() => app.layout("id:sidebar-tab-0 >> id:tab-icon-focus")!.x === leftFocus.x);
    expect(app.count("id:sidebar-tab-0 >> id:tab-icon-map >> id:agent-logo-codex")).toBe(1);
    await app.press("id:hide-sidebar");
    await app.waitFor("id:tab-0 >> id:tab-icon-map");
    await app.waitFor("id:tab-0 >> id:tab-icon-focus");
    expect(app.count("id:tab-0 >> id:tab-icon-map >> id:agent-logo-codex")).toBe(1);
  } finally {
    app.dispose();
  }
}, 60000);

test("a saved stack limit survives upgrade and the command palette opens tab settings", async () => {
  const app = await start({ tabIconCount: 1, toolbarLayout: "above" });
  try {
    await app.waitFor("id:tab-0 >> id:tab-icon-stack", { timeout: 20000 });
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "tab icon settings");
    await app.press("id:palette-row-view.tabIcons");
    await app.waitFor("id:tab-icon-count");
    expect(app.accessibility("id:tab-icon-count >> label:1")?.pressed).toBe("true");
    await app.press("label:Pane layout");
    await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").tabIconLayout === "panes");
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:tab-0 >> id:tab-icon-map");
  } finally {
    app.dispose();
  }
}, 40000);
