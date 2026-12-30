// Run in an isolated profile with omg-dev test-gui scripts/cloud/agent-icons.test.tsx.
// Only synthetic OSC titles/statuses are written to these PTYs. No agent is launched.
import { test, open, expect } from "nsh/test";

test("Agent tab icons on real split panes", async () => {
  const app = await open("../../App.tsx", {
    width: 1260, height: 680,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, keymap: "default", toolbarLayout: "left", sidebarWidth: 238, revision: 9,
      colorScheme: "dark", animationStyle: "off", systemNotifications: false, playSounds: false,
    }) },
  });
  const shot = async (name: string) => {
    await app.wait(350);
    const image = await app.screenshot(".nsh/agent-icons-" + name + ".png");
    expect(image.length).toBeGreaterThan(1024);
  };
  const demo = async (index: number, name: string, state: string) => {
    const terminal = "id:pane-terminal >> nth=" + index;
    await app.waitFor(terminal);
    await app.wait(220);
    const title = name.toLowerCase().split(" ")[0];
    const cmd = "printf '\\033[2J\\033[H\\033]2;" + name + "\\007\\033]7501;state=" + state +
      ":app=" + title + ":title=RGVtbw==\\007  " + name + "  /  " + state + "\\n'; exec cat";
    await app.type(terminal, cmd);
    await app.keyboard.press("enter");
    await app.wait(370);
  };
  const split = async (key: "right" | "down", count: number, from = count - 2) => {
    await app.press("id:pane-header >> nth=" + from + " >> id:pane-split-" + key);
    await app.waitUntil(() => app.count("id:pane-header") === count, { timeout: 5000 });
  };
  await app.waitFor("id:pane-terminal", { timeout: 25000 });
  await demo(0, "Codex", "working");
  await split("right", 2);
  await demo(1, "Claude Code", "blocked");
  await split("right", 3);
  await demo(2, "Antigravity", "idle");
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "balance");
  await app.press("id:palette-row-pane.balance");
  await app.hover("id:toolbar-new-tab");
  await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-claude");
  await shot("three");
  await app.hover("id:sidebar-tab-0");
  await app.waitFor("id:tab-icon-details", { timeout: 4000 });
  await shot("hover");
  expect(app.layout("id:tab-icon-title")!.y >= 0).toBe(true);
  const left = app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!;
  const center = app.layout("id:sidebar-tab-0 >> id:pane-mark-claude")!;
  const right = app.layout("id:sidebar-tab-0 >> id:pane-mark-antigravity")!;
  expect(left.x + left.width <= center.x && center.x + center.width <= right.x).toBe(true);
  await app.press("id:pane-header >> nth=0");
  await app.waitUntil(() => app.layout("id:sidebar-tab-0 >> id:tab-icon-focus")!.x <= left.x);
  expect(app.layout("id:sidebar-tab-0 >> id:pane-mark-codex")!.x).toBe(left.x);
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitUntil(() => app.count("id:pane-header") === 1);
  await demo(0, "Claude Code", "idle");
  await split("right", 2);
  await demo(1, "Cursor", "working");
  await split("down", 3);
  await demo(2, "Pi", "done");
  await app.hover("id:toolbar-new-tab");
  await shot("nested");
  await app.press("id:pane-header >> nth=0");
  await split("down", 4, 0);
  await app.hover("id:toolbar-new-tab");
  await shot("grid");
  expect(app.count("id:sidebar-tab-1 >> id:tab-icon-map")).toBe(1);
  expect(app.count("id:sidebar-tab-1 >> id:pane-mark-pi")).toBe(1);
  await app.press("id:hide-sidebar");
  await app.waitFor("id:tab-0");
  await app.hover("id:toolbar-new-tab");
  await shot("bar");
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.press("id:palette-row-app.settings");
  await app.waitFor("id:settings-nav-interface");
  await app.press("id:settings-nav-interface");
  await app.press("text:Customize tabs");
  await app.waitFor("id:page-tabs");
  await app.wait(450);
  const settings = app.window("settings");
  await settings.screenshot(".nsh/agent-icons-settings.png");
  await app.press("label:Stacked");
  await app.waitFor("id:tab-icon-count");
  await app.press("id:agent-icon-theme");
  await app.press("text:Nex");
  await app.wait(280);
  await settings.screenshot(".nsh/agent-icons-nex.png");
  await app.press("label:Pane layout");
  await app.press("id:settings-nav-plugins");
  await app.press("id:classic-agent-icons-settings");
  await app.waitFor("id:page-classic-agent-icons");
  await app.press("id:use-classic-icons");
  await app.wait(280);
  await settings.screenshot(".nsh/agent-icons-gallery.png");
  await app.press("id:settings-nav-interface");
  await app.press("label:Light");
  await app.press("text:Customize tabs");
  await app.wait(300);
  await settings.screenshot(".nsh/agent-icons-light.png");
}, 120000);

test("A narrow tab keeps the focused mark and counts the panes that cannot fit", async () => {
  const app = await open("../../App.tsx", {
    width: 650, height: 420,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, keymap: "default", toolbarLayout: "left", sidebarWidth: 180, revision: 9,
      colorScheme: "dark", animationStyle: "off", systemNotifications: false, playSounds: false,
    }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 25000 });
  await app.type("id:pane-terminal", "printf '\\033]2;Claude Code\\007'; exec cat");
  await app.keyboard.press("enter");
  await app.waitFor("id:sidebar-tab-0 >> id:agent-logo-claude");
  for (let i = 1; i <= 3; i++) {
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitFor("id:sidebar-tab-" + i);
  }
  const split = async (count: number) => {
    // The title bar reserves space for window controls on the rightmost
    // split. Use its real Split Right shortcut when the actions collapse.
    if (count === 2) await app.press("id:pane-header >> nth=0 >> id:pane-split-right");
    else await app.keyboard.press("ctrl+shift+d");
    // A window control can occupy the entire header. Count actual PTYs.
    await app.waitUntil(() => app.count("id:pane-terminal") === count);
  };
  await split(2);
  await split(3);
  await app.type("id:pane-terminal >> nth=2", "printf '\\033]2;Codex\\007'; exec cat");
  await app.keyboard.press("enter");
  await app.waitFor("id:sidebar-tab-3 >> id:agent-logo-codex");
  const x = (index: number) => app.layout("id:sidebar-tab-" + index + " >> id:tab-icon-map")!;
  expect(x(0).x + x(0).width).toBe(x(3).x + x(3).width);
  await app.hover("id:sidebar-tab-3");
  await app.waitFor("id:sidebar-tab-close-3");
  await app.screenshot(".nsh/agent-icons-sidebar-narrow.png");
  await app.press("id:hide-sidebar");
  await app.waitFor("id:tab-3 >> id:tab-icon-summary");
  await app.waitFor("id:tab-3 >> id:agent-logo-codex");
  expect(app.texts("id:tab-3 >> id:tab-icon-summary").join("")).toContain("+2");
  expect(app.layout("id:tab-3 >> id:tab-icon-summary")!.clipped).toBe(false);
  await app.hover("id:tab-3");
  await app.waitFor("id:tab-icon-details");
  const close = app.layout("id:tab-close-3")!;
  const tab = app.layout("id:tab-3")!;
  const icons = app.layout("id:tab-3 >> id:tab-icon-summary")!;
  expect(close.clipped || close.x < icons.x + icons.width || close.x + close.width > tab.x + tab.width).toBe(false);
  expect(app.layout("id:tab-icon-title")!.y >= 0).toBe(true);
  expect(app.texts("id:tab-3").join("")).toBe("+2");
  await app.screenshot(".nsh/agent-icons-bar-narrow.png");
}, 60000);

test("tab hover stays open while titles are changing", async () => {
  const app = await open("../../App.tsx", {
    width: 1050, height: 600,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, keymap: "default",
      toolbarLayout: "left", sidebarWidth: 238, askFullDiskAccess: false, revision: 9, animationStyle: "off",
      systemNotifications: false, playSounds: false }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 25000 });
  await app.press("id:pane-split-right");
  await app.waitUntil(() => app.count("id:pane-header") === 2);
  const cmd = "for n in {1..240}; do printf '\\033]2;Codex job %s\\007%s\\r' $n $n; sleep .10; done";
  await app.type("id:pane-terminal >> nth=1", cmd);
  await app.keyboard.press("enter");
  await app.waitFor("id:sidebar-tab-0 >> id:pane-mark-codex");
  await app.hover("id:sidebar-tab-0");
  await app.waitFor("id:sidebar-tab-close-0");
  await app.waitFor("id:tab-icon-details", {timeout: 3000});
  const first = app.texts("id:tab-icon-title").join("");
  expect(first).toContain("Codex job");
  expect(app.texts("id:tab-icon-details").join("")).toContain("Codex");
  await app.wait(1200);
  const last = app.texts("id:tab-icon-title").join("");
  expect(last !== first).toBe(true);
  expect(app.shows("id:tab-icon-details")).toBe(true);
  await app.screenshot(".nsh/agent-icons-stream.png");
}, 60000);
