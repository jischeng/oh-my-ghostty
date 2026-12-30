// The sidebar's edge drags it wider or narrower, and the width is kept.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/sidebar.test.tsx

import { expect, open, test } from "nsh/test";

test("dragging the sidebar's edge resizes it, within its bounds", async () => {
  const app = await open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 4 }) },
  });
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  expect(app.layout("id:session-sidebar")!.width).toBe(260);
  await app.drag("id:sidebar-resize", { x: 60, y: 0 }, { hold: 120 });
  await app.waitUntil(() => app.layout("id:session-sidebar")!.width === 320, { timeout: 5000 });
  // The width follows the pointer while dragging; it is kept once the button is let go.
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"]).sidebarWidth === 320, { timeout: 5000 });
  // Never narrower than its minimum.
  await app.drag("id:sidebar-resize", { x: -400, y: 0 }, { hold: 120 });
  await app.waitUntil(() => app.layout("id:session-sidebar")!.width === 180, { timeout: 5000 });
});

test("narrowing the macOS sidebar hides secondary titlebar buttons instead of clipping +", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, sidebarWidth: 180, revision: 7 }) },
  });
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  expect(app.shows("id:hide-sidebar")).toBe(true);
  expect(app.shows("id:toolbar-new-tab")).toBe(true);
  expect(app.shows("id:toolbar-activity")).toBe(false);
  expect(app.shows("id:toolbar-palette")).toBe(false);
});

test("numbered tabs follow selection in a scrolling sidebar and a crowded tab bar", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 520, height: 340,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, revision: 9, animationStyle: "off", showTabNumbers: true,
    }) },
  });
  try {
    await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
    for (let i = 1; i < 12; i++) {
      await app.keyboard.press("cmd+t");
      await app.waitUntil(() => app.accessibility(`id:sidebar-tab-${i}`)?.selected === true);
    }
    const visible = (id: string) => app.layout("id:" + id)?.clipped === false;
    expect(visible("sidebar-tab-11")).toBe(true);
    expect(visible("sidebar-tab-0")).toBe(false);
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => visible("sidebar-tab-0"));
    expect(app.texts("id:sidebar-session-count-0")).toEqual(["12"]);
    await app.keyboard.press("cmd+9");
    await app.waitUntil(() => visible("sidebar-tab-11"));
    await app.press("id:hide-sidebar");
    await app.waitUntil(() => visible("tab-number-11"));
    expect(app.texts("id:tab-number-11")).toEqual(["12"]);
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => visible("tab-0"));
    expect(visible("tab-11")).toBe(false);
    await app.keyboard.press("cmd+9");
    await app.waitUntil(() => visible("tab-11"));
    expect(app.count("id:pane-terminal")).toBe(1);
  } finally { app.dispose(); }
}, 45000);

test("shared drawer motion slides the right inspector cleanly and unmounts on close", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 9,
        animationStyle: "snappy",
        inspectorVisible: false,
      }),
    },
  });
  try {
    await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
    expect(app.count("id:inspector")).toBe(0);
    // Open right sidebar via shortcut and confirm it reaches full width.
    await app.keyboard.press("cmd+shift+b");
    await app.waitFor("id:inspector-header", { timeout: 5000 });
    await app.waitUntil(() => (app.layout("id:inspector")?.width ?? 0) === 348, { timeout: 5000 });
    // Close right sidebar and confirm it unmounts cleanly after its exit slide.
    await app.keyboard.press("cmd+shift+b");
    await app.waitUntil(() => app.count("id:inspector") === 0, { timeout: 5000 });
    expect(app.count("id:git-inspector")).toBe(0);
  } finally {
    app.dispose();
  }
}, 45000);
