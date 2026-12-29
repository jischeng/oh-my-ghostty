// Settings window focus on repeated Cmd+, / button presses, packaged version
// display, and the Terminal font picker's Monospaced / All Fonts filter.
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/settings-window.test.tsx

import { expect, open, test } from "nsh/test";

test("re-opening Settings while already open brings it to the front and keeps its page", async () => {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7 }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  const main = app.window("main");
  const settings = app.window("settings");

  // Open Settings with Cmd+, and switch to Developer.
  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-developer", { timeout: 10000 });
  expect(settings.state()?.focused).toBe(true);
  await app.press("id:settings-nav-developer");
  await app.waitFor("id:page-developer");

  // Bring main window to the front, putting Settings in the background.
  await app.reopen();
  expect(main.state()?.focused).toBe(true);
  expect(settings.state()?.focused).toBe(false);

  // Pressing Cmd+, again focuses Settings and keeps the current page.
  await app.keyboard.press("cmd+,");
  await app.waitUntil(() => settings.state()?.focused === true, { timeout: 5000 });
  expect(main.state()?.focused).toBe(false);
  expect(app.shows("id:page-developer")).toBe(true);

  // Bringing Settings forward from the sidebar button works the same way.
  await app.reopen();
  expect(main.state()?.focused).toBe(true);
  expect(settings.state()?.focused).toBe(false);
  await app.press("id:sidebar-settings");
  await app.waitUntil(() => settings.state()?.focused === true, { timeout: 5000 });
  expect(main.state()?.focused).toBe(false);

  settings.dispose();
  main.dispose();
}, 40000);

test("Cmd+W with Settings in front closes Settings, not the pane behind it", async () => {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7 }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  const main = app.window("main");
  const settings = app.window("settings");

  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-developer", { timeout: 10000 });
  expect(settings.state()?.focused).toBe(true);

  await app.keyboard.press("cmd+w");
  await app.waitUntil(() => settings.state() === null, { timeout: 5000 });
  // The pane behind it is still there.
  expect(app.shows("id:pane-terminal")).toBe(true);

  main.dispose();
}, 40000);

test("Developer page shows and copies the installed app version from shellInfo", async () => {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, shareUsage: false, revision: 7 }) },
    modules: {
      "nsh/updater": {
        shellInfo: { version: "0.2.0", build: 200 },
        checkForUpdate: () => null,
      },
    },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.keyboard.press("cmd+,");
  const settings = app.window("settings");
  await app.waitFor("id:settings-nav-developer", { timeout: 10000 });
  await app.press("id:settings-nav-developer");
  await app.waitFor("id:page-developer");

  expect(app.shows("text:0.2.0")).toBe(true);
  await app.press("Copy");
  await app.waitUntil(() => (app.clipboard() ?? "").startsWith("OMG 0.2.0\n"), { timeout: 5000 });

  await app.press("id:show-fps");
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").showFps === true, { timeout: 5000 });

  settings.dispose();
}, 40000);

test("Terminal font picker lists system monospaced fonts and toggles to All Fonts", async () => {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, shareUsage: false, revision: 7 }) },
    // The installed families are the host's (a Linux runner has no Menlo): fix them.
    modules: {
      "nex-native": {
        "Nex.monospacedFontFamilies": ["Menlo", "Monaco", "SF Mono"],
        "Nex.fontFamilies": ["Helvetica", "Menlo", "Monaco", "SF Mono", "Times New Roman"],
      },
    },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.keyboard.press("cmd+,");
  const settings = app.window("settings");
  await app.waitFor("id:settings-nav-terminal", { timeout: 10000 });
  await app.press("id:settings-nav-terminal");
  await app.waitFor("id:page-terminal");

  await app.press("id:terminal-font-choose");
  await app.waitFor("id:font-picker-filter");
  // Monospaced is active by default: Menlo is present, Helvetica is not.
  expect(app.shows("text:Menlo")).toBe(true);
  expect(app.shows("text:Helvetica")).toBe(false);

  // Switching to All Fonts shows proportional system fonts too.
  await app.press("All Fonts");
  await app.waitFor("text:Helvetica");

  // Back to Monospaced and pick Menlo.
  await app.press("Monospaced");
  await app.waitUntil(() => !app.shows("text:Helvetica"));
  await app.press("text:Menlo");
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").fontFamily === "Menlo", { timeout: 5000 });

  settings.dispose();
}, 40000);

test("Terminal Colors, Cursor, Keyboard and Scrolling settings persist", async () => {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, shareUsage: false, revision: 7 }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.keyboard.press("cmd+,");
  const settings = app.window("settings");
  await app.waitFor("id:settings-nav-terminal", { timeout: 10000 });
  await app.press("id:settings-nav-terminal");
  await app.waitFor("id:page-terminal");

  const stored = () => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}");

  // Colors: Force theme palette + Bold text uses bright colors.
  await app.press("id:force-theme-palette");
  await app.press("id:bold-bright-colors");
  await app.press("Standard ANSI");

  // Cursor: style segmented, blink speed, rounded corners, smooth movement, force style.
  await app.press("Bar");
  await app.press("id:cursor-blink");
  await app.press("Fast");
  await app.press("id:cursor-rounded");
  await app.press("id:cursor-smooth-movement");
  await app.press("id:cursor-force-style");

  // Keyboard (macOS): Option key.
  await app.press("id:option-as-alt");
  await app.press("Alt (Meta)");

  // Scrolling: Smooth scrolling.
  await app.press("id:smooth-scrolling");

  await app.waitUntil(
    () => {
      const s = stored();
      return (
        s.forceThemePalette === true &&
        s.boldBrightColors === "ansi" &&
        s.cursorStyle === "bar" &&
        s.cursorBlink === "fast" &&
        s.cursorRounded === true &&
        s.cursorSmoothMovement === false &&
        s.forceCursorStyle === true &&
        s.optionAsAlt === "alt" &&
        s.smoothScrolling === false
      );
    },
    { timeout: 5000 },
  );

  settings.dispose();
}, 40000);
