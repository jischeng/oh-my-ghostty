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
