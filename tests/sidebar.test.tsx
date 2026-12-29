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

test("hover reveals Close without shifting or selecting an inactive long title", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false,
      revision: 9, toolbarLayout: "left", closeConfirm: "never" }) },
  });
  try {
    const title = "调研 iOS 终端应用 oh-my-ghostty-nex";
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.press("id:toolbar-palette");
    await app.type("id:palette-input", "rename tab");
    await app.press("id:palette-row-tab.rename");
    await app.type("id:palette-input", title);
    await app.keyboard.press("enter");
    await app.waitFor("role:tab[" + title + "]");
    await app.press("id:toolbar-new-tab");
    await app.waitFor("id:sidebar-tab-1");
    const name = "text:" + title;
    await app.hover("id:toolbar-new-tab");
    const before = app.layout(name)!;
    await app.hover("id:sidebar-tab-0");
    await app.waitFor("id:sidebar-tab-close-0");
    expect(app.layout(name)!.width).toBe(before.width);
    expect(app.layout(name)!.x).toBe(before.x);
    await app.hover("id:sidebar-tab-close-0");
    expect(app.accessibility("id:sidebar-tab-1")?.selected).toBe(true);
    await app.hover("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("id:sidebar-tab-close-0") === 0);
    expect(app.layout(name)!.width).toBe(before.width);
  } finally { app.dispose(); }
}, 30000);
