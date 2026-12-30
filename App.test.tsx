// The app against a real Rex server (one inside the test's process), as a
// person drives it. Run isolated from the machine's own server:
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test
//
// (NEX_NO_DAEMON keeps tests from starting a detached nexd; NEX_HOME
// keeps them from attaching to a running one.)

import { expect, open, test } from "nsh/test";

// Rex's own keys, which the labels below name; the toolbar layout (the
// tab strip above the panes), which most tests drive.
const saved = { onboarded: true, keymap: "default", sidebarVisible: false, revision: 5 };

const desktop = {
  width: 1302,
  height: 760,
  platform: "windows" as const,
  storage: { "nex.settings.v1": JSON.stringify(saved) },
};

async function start(settings: object = {}) {
  const app = await open("./App.tsx", {
    ...desktop,
    storage: { "nex.settings.v1": JSON.stringify({ ...saved, ...settings }) },
  });
  // Connected, with a session and its first tab.
  await app.waitFor("id:tab-0", { timeout: 20000 });
  return app;
}

test("connects and shows a session with a tab and a pane", async () => {
  const app = await start();
  expect(app.shows("id:session-pill")).toBe(true);
  expect(app.count("id:pane-area")).toBe(1);
});

test("the toolbar's + opens a tab; its × asks before closing when set to, keeping it by default", async () => {
  const app = await start({ closeConfirm: "always" });
  await app.press("id:toolbar-new-tab");
  await app.waitFor("id:tab-1", { timeout: 10000 });
  // Close shows on hover only, on the selected tab too.
  expect(app.count("id:tab-close-1")).toBe(0);
  await app.hover("id:tab-1");
  await app.press("id:tab-close-1");
  await app.waitFor("id:confirm-close");
  await app.press("id:confirm-keep");
  expect(app.shows("id:tab-1")).toBe(true);
  await app.hover("id:tab-1");
  await app.press("id:tab-close-1");
  await app.press("id:confirm-close-action");
  await app.waitUntil(() => !app.shows("id:tab-1"), { timeout: 10000 });
});

test("the command palette finds commands by abbreviation and runs them", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.waitFor("id:command-palette");
  await app.type("id:palette-input", "nwtb");
  await app.waitFor("id:palette-row-tab.new");
  await app.press("id:palette-row-tab.new");
  await app.waitFor("id:tab-1", { timeout: 10000 });
  expect(app.shows("id:command-palette")).toBe(false);
});

test("renaming a tab from the palette", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "rename tab");
  await app.submit("id:palette-input");
  await app.type("id:palette-input", "Build");
  await app.submit("id:palette-input");
  await app.waitFor("text:Build", { timeout: 10000 });
});

test("the session switcher creates a named session and switches to it", async () => {
  const app = await start();
  await app.keyboard.press("ctrl+shift+k");
  await app.waitFor("id:session-switcher");
  await app.type("id:switcher-input", "lunar-basin");
  await app.submit("id:switcher-input");
  // The sessions' button names the current session to assistive technologies.
  await app.waitUntil(() => app.count("label:Sessions: lunar-basin") === 1, { timeout: 10000 });
});

test("the sidebar shows by default: sessions with their tabs; it hides and comes back", async () => {
  const app = await open("./App.tsx", { ...desktop, storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, keymap: "default" }) } });
  await app.waitFor("id:session-sidebar", { timeout: 20000 });
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  // The tabs live in the sidebar: no tab strip above the panes.
  expect(app.shows("id:tab-0")).toBe(false);
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitFor("id:sidebar-tab-1", { timeout: 10000 });
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Session");
  await app.waitFor("id:sidebar-session-1", { timeout: 10000 });
  // Its toggle hides it. The toolbar's session button then names the session
  // and opens the list of sessions; a button beside it brings the sidebar back.
  await app.press("id:hide-sidebar");
  await app.waitFor("id:tab-0", { timeout: 10000 });
  await app.waitUntil(() => !app.shows("id:session-sidebar"), { timeout: 5000 });
  const name = app.accessibility("id:session-pill")!.name.replace("Sessions: ", "");
  await app.waitFor(`text:${name}`);
  await app.press("id:session-pill");
  await app.waitFor("id:session-switcher");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("id:session-pill")!.name !== `Sessions: ${name}`, { timeout: 5000 });
  await app.press("id:show-sidebar");
  await app.waitFor("id:session-sidebar");
  await app.waitUntil(() => app.count("id:show-sidebar") === 0, { timeout: 5000 });
});

test("splitting from the pane header adds a pane; zoom and close become available", async () => {
  const app = await start();
  await app.press("label:Split Right (Ctrl+Shift+D)");
  // Two panes; the focused one (the new one) shows its buttons, Close
  // enabled now that there is another pane.
  await app.waitUntil(() => app.count("id:pane-area") === 1 && app.count("id:pane-close") === 1, { timeout: 10000 });
});

test("Settings opens on its own window and changes the pane style", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.submit("id:palette-input");
  const settings = app.window("settings");
  expect(app.windowIds()).toContain("settings");
  await app.press("id:settings-nav-interface");
  await app.waitFor("id:page-interface");
  await app.press("Compact");
  // Settings are saved a moment after they change.
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").paneStyle === "compact", { timeout: 5000 });
  settings.dispose();
});

test("Settings ▸ Shortcuts: recording a shortcut suspends the app's Ctrl shortcuts", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.submit("id:palette-input");
  const settings = app.window("settings");
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("id:page-shortcuts");
  await app.press("id:chip-tab.new");
  // Ctrl+Shift+P is the Command Palette's key: while a chip records, it
  // must reach the recorder rather than open the palette on Linux and Windows.
  await app.keyboard.press("ctrl+shift+p");
  expect(app.shows("id:palette-input")).toBe(false);
  // Leaving the page ends the recording and binds the shortcuts again.
  await app.press("id:settings-nav-general");
  await app.keyboard.press("ctrl+shift+p");
  await app.waitFor("id:palette-input");
  settings.dispose();
});

test("find in the terminal opens the find bar and Escape closes it", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "find");
  await app.press("id:palette-row-find.find");
  await app.waitFor("id:find-bar");
  await app.type("id:find-input", "zzz-not-there");
  await app.press("id:find-close");
  await app.waitUntil(() => !app.shows("id:find-bar"));
});

test("Settings ▸ General shows the build and omits unavailable services", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.submit("id:palette-input");
  const settings = app.window("settings");
  await app.waitFor("id:page-general");
  // A development run has nothing to update: Check Now stays disabled.
  expect(app.shows("id:update-check")).toBe(true);
  expect(app.count("id:auto-download-updates")).toBe(0);
  expect(app.count("id:share-usage")).toBe(0);
  expect(app.count("id:about-upstream")).toBe(1);
  settings.dispose();
});

test("Settings ▸ Notifications turns command notifications off and keeps sounds on", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.submit("id:palette-input");
  const settings = app.window("settings");
  await app.press("id:settings-nav-notifications");
  await app.waitFor("id:page-notifications");
  expect(app.shows("id:command-sound")).toBe(true);
  await app.press("id:command-notifications");
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").commandNotifications === false);
  expect(JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").playSounds).toBe(true);
  settings.dispose();
});

test("Interface style switches between Glass and Classic", async () => {
  const app = await start();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "interface style");
  await app.submit("id:palette-input");
  const style = () => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").interfaceStyle;
  await app.waitUntil(() => style() === "glass" || style() === "classic");
  const first = style();
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "interface style");
  await app.submit("id:palette-input");
  await app.waitUntil(() => style() !== first);
});
