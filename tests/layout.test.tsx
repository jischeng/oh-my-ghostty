// Toolbar layout: the tabs above or below the panes, or in the sidebar on
// the left or the right.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/layout.test.tsx

import { expect, open, test } from "nsh/test";

const start = (layout: string, more: object = {}) =>
  open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 6, toolbarLayout: layout, ...more }) },
  });

test("Left and Right put the sidebar on that side, its edge toward the panes", async () => {
  const left = await start("left");
  await left.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  const l = left.layout("id:session-sidebar")!;
  expect(l.x).toBe(0);
  expect(left.layout("id:pane-area")!.x > l.x).toBe(true);

  const right = await start("right");
  await right.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  const r = right.layout("id:session-sidebar")!;
  expect(r.x + r.width).toBe(1200);
  expect(right.layout("id:pane-area")!.x < r.x).toBe(true);
  // Its edge resizes it from the panes' side: dragging left widens it.
  await right.drag("id:sidebar-resize", { x: -40, y: 0 }, { hold: 120 });
  await right.waitUntil(() => right.layout("id:session-sidebar")!.width === 300, { timeout: 5000 });
});

test("Above and Below put the tab bar over or under the panes", async () => {
  const above = await start("above");
  await above.waitFor("id:tab-0", { timeout: 20000 });
  expect(above.count("id:session-sidebar")).toBe(0);
  // Tabs above by choice: there is no hidden sidebar to show.
  expect(above.count("id:show-sidebar")).toBe(0);
  expect(above.layout("id:tab-strip")!.y < above.layout("id:pane-area")!.y).toBe(true);

  const below = await start("below");
  await below.waitFor("id:tab-0", { timeout: 20000 });
  expect(below.layout("id:tab-strip")!.y > below.layout("id:pane-area")!.y).toBe(true);
  // The session button's list opens over the bar, not off the window.
  await below.press("id:session-pill");
  await below.waitFor("id:session-switcher", { timeout: 5000 });
  const list = below.layout("id:session-switcher")!;
  expect(list.y > 0 && list.y + list.height <= below.layout("id:tab-strip")!.y).toBe(true);
  await below.keyboard.press("escape");
  // Toggle Sidebar brings the sidebar in, on the left.
  await below.keyboard.press("ctrl+shift+/");
  await below.waitFor("id:sidebar-tab-0", { timeout: 5000 });
  expect(below.layout("id:session-sidebar")!.x).toBe(0);
});

test("a hidden sidebar (before layouts) opens as Above", async () => {
  const app = await open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 4, sidebarVisible: false, toolbarLayout: "leftSide" }) },
  });
  await app.waitFor("id:tab-0", { timeout: 20000 });
  expect(app.count("id:session-sidebar")).toBe(0);
  // The tabs are in the bar above the panes.
  expect(app.layout("id:tab-strip")!.y < app.layout("id:pane-area")!.y).toBe(true);
});

test("the session list opens under its button", async () => {
  const app = await start("above");
  await app.waitFor("id:tab-0", { timeout: 20000 });
  const pill = app.layout("id:session-pill")!;
  await app.press("id:session-pill");
  await app.waitFor("id:session-switcher", { timeout: 5000 });
  const list = app.layout("id:session-switcher")!;
  expect(list.x).toBe(Math.max(3, pill.x - 7));
  expect(list.y >= pill.y + pill.height).toBe(true);
}, 60000);

test("the sidebar and the tab bar trade places, and back", async () => {
  const app = await start("left");
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  // Its button stays where it is all along, as the bars slide under it.
  const button = () => (app.layout("id:hide-sidebar") ?? app.layout("id:show-sidebar"))!;
  const at = [button().x, button().y];
  // The pane is as wide as its area at every step, never past the window.
  const inside = () => {
    const [pane, area] = [app.layout("id:pane-terminal")!, app.layout("id:pane-area")!];
    expect(Math.abs(pane.x + pane.width - (area.x + area.width)) <= 1).toBe(true);
  };
  await app.press("id:hide-sidebar");
  for (let i = 0; i < 12; i++) {
    expect([button().x, button().y]).toEqual(at);
    inside();
    await app.wait(25);
  }
  await app.waitUntil(() => app.count("id:session-sidebar") === 0, { timeout: 5000 });
  // And on one line with the session button beside it.
  const pill = app.layout("id:session-pill")!;
  expect(pill.y + pill.height / 2).toBe(button().y + button().height / 2);
  const area = () => app.layout("id:pane-area")!;
  expect([area().x, area().y]).toEqual([8, 46]);
  await app.press("id:show-sidebar");
  await app.waitUntil(() => app.count("id:session-sidebar") === 1 && app.count("id:tab-strip") === 0, { timeout: 5000 });
  expect([area().x, area().y]).toEqual([260, 8]);
}, 60000);

test("a slide turned back leaves the sidebar's tabs to drag, by its button or its key", async () => {
  const app = await start("left");
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  const tabs = app.count("role:tab");
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitUntil(() => app.count("role:tab") === tabs + 1, { timeout: 10000 });
  const settled = () => app.count("id:session-sidebar") === 1 && app.count("id:tab-strip") === 0;

  await app.press("id:hide-sidebar");
  await app.waitFor("id:show-sidebar", { timeout: 5000 });
  await app.press("id:show-sidebar");
  await app.waitUntil(settled, { timeout: 5000 });
  await app.dragAndHold("id:sidebar-tab-0", { x: 0, y: 40 }, { hold: 150 });
  await app.waitFor("id:tab-lifted", { timeout: 5000 });
  const [tab, row] = [app.layout("id:tab-lifted")!, app.layout("id:sidebar-tab-0")!];
  expect(Math.abs(tab.width - row.width) <= 1).toBe(true);
  await app.keyboard.press("escape");
  await app.drop();

  await app.keyboard.press("ctrl+shift+/");
  await app.waitFor("id:show-sidebar", { timeout: 5000 });
  await app.keyboard.press("ctrl+shift+/");
  await app.waitFor("id:hide-sidebar", { timeout: 5000 });
  await app.wait(500);
  expect(settled()).toBe(true);
}, 60000);

test("with the toolbar hidden, no sidebar button lies over the panes", async () => {
  const app = await start("left", { toolbarBehavior: "hidden", sidebarVisible: false });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  expect(app.count("id:show-sidebar")).toBe(0);
}, 60000);
