// Tabs dragged in the sidebar: to another place in their session, and into
// another session.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/tab-drag-sidebar.test.tsx

import { expect, open, test } from "nsh/test";
import { measureTabTargets, registerTabTarget, tabTargetAt } from "../src/state/paneDrag";

type App = Awaited<ReturnType<typeof open>>;

async function start(layout: "left" | "above"): Promise<App> {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1302,
    height: 760,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7, toolbarLayout: layout, sidebarVisible: layout === "left" }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  return app;
}

async function nameTab(app: App, name: string) {
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "rename tab");
  await app.press("id:palette-row-tab.rename");
  await app.type("id:palette-input", name);
  await app.keyboard.press("enter");
  await app.waitFor(`role:tab[${name}]`, { timeout: 5000 });
}

async function newSession(app: App) {
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Session");
}

const at = (app: App, name: string) => app.layout(`role:tab[${name}]`)!;


test("a tab dragged in the sidebar moves in its session and into another", async () => {
  const app = await start("left");
  await nameTab(app, "one");
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitUntil(() => app.count("role:tab") === 2, { timeout: 10000 });
  await nameTab(app, "two");
  await newSession(app);
  await app.waitUntil(() => app.count("role:tab") === 3, { timeout: 10000 });
  await nameTab(app, "other");
  const order = () => ["one", "two", "other"].sort((a, b) => at(app, a).y - at(app, b).y).join();
  const second = () => app.layout("id:sidebar-session-1")!;
  expect(order()).toBe("one,two,other");

  // Within its session.
  await app.drag('role:tab[one]', { x: 0, y: 40 }, { hold: 150 });
  await app.waitUntil(() => order() === "two,one,other", { timeout: 5000 });
  expect(at(app, "one").y < second().y).toBe(true);

  // Under the other session's tab.
  const to = at(app, "other").y + 24 - (at(app, "two").y + 15);
  await app.dragAndHold('role:tab[two]', { x: 0, y: to }, { hold: 150 });
  await app.waitFor("id:tab-gap", { timeout: 5000 });
  await app.drop();
  await app.waitUntil(() => order() === "one,other,two", { timeout: 5000 });
  expect(at(app, "two").y > second().y).toBe(true);

  // Its last tab, onto the other session's name: first there. The session it
  // leaves stays, without tabs, and takes it back.
  await app.drag('role:tab[one]', "id:sidebar-session-1", { hold: 150 });
  await app.waitUntil(() => at(app, "one").y > second().y, { timeout: 5000 });
  expect(order()).toBe("one,other,two");
  expect(app.count("role:tab")).toBe(3);
  const first = app.layout("id:sidebar-session-0")!;
  expect(second().y - first.y < 50).toBe(true);
  await app.drag('role:tab[one]', { x: 0, y: first.y + first.height - at(app, "one").y }, { hold: 150 });
  await app.waitUntil(() => at(app, "one").y < second().y, { timeout: 5000 });

  // Shown empty, it offers a tab.
  await app.drag('role:tab[one]', "id:sidebar-session-1", { hold: 150 });
  await app.waitUntil(() => at(app, "one").y > second().y, { timeout: 5000 });
  expect(app.count("id:empty-session")).toBe(0);
  await app.press("id:sidebar-session-0");
  await app.waitFor("id:empty-session", { timeout: 5000 });
  await app.press("id:empty-session-new-tab");
  await app.waitUntil(() => app.count("role:tab") === 4, { timeout: 10000 });
  await app.waitUntil(() => app.count("id:empty-session") === 0 && app.shows("id:pane-terminal"), { timeout: 5000 });
}, 90000);

test("the palette moves the current tab to another session and follows it", async () => {
  const app = await start("left");
  await newSession(app);
  await app.waitFor("id:sidebar-session-1", { timeout: 10000 });
  await nameTab(app, "moved");
  const tabs = app.count("role:tab");
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "move tab to session");
  await app.press("id:palette-row-tab.toSession");
  await app.keyboard.press("enter");
  await app.waitUntil(() => at(app, "moved").y < app.layout("id:sidebar-session-1")!.y, { timeout: 5000 });
  expect(app.count("role:tab")).toBe(tabs);
  await app.waitUntil(() => app.accessibility("role:tab[moved]")!.selected, { timeout: 5000 });
}, 60000);

test("the tab left behind keeps its Done mark when the shown one moves away", async () => {
  const app = await start("left");
  const tabs = app.count("role:tab");
  await newSession(app);
  await app.waitUntil(() => app.count("role:tab") === tabs + 1, { timeout: 10000 });
  await nameTab(app, "stays");
  await app.wait(1500);
  await app.type("id:pane-terminal", "sleep 4; printf '\\033]7501;state=done:app=x\\007'; sleep 60");
  await app.keyboard.press("enter");
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitUntil(() => app.count("role:tab") === tabs + 2, { timeout: 10000 });
  await nameTab(app, "leaves");
  await app.waitFor("id:sidebar-tab-activity-0", { timeout: 15000 });
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "move tab to previous session");
  await app.press("id:palette-row-tab.toPreviousSession");
  await app.waitUntil(() => at(app, "leaves").y < at(app, "stays").y, { timeout: 5000 });
  await app.wait(500);
  expect(app.count("id:sidebar-tab-activity-0")).toBe(1);
}, 90000);

test("a tab's new row stays a pane's drop target when its old row goes", async () => {
  const ref = () => ({ measure: async () => ({ pagePosition: { x: 0, y: 0 }, bounds: { size: { width: 10, height: 10 } } }) });
  const old = registerTabTarget("sidebar-tab-1", 1, ref);
  const current = registerTabTarget("sidebar-tab-1", 1, ref);
  old();
  await measureTabTargets();
  expect(tabTargetAt({ x: 5, y: 5 })?.tab).toBe(1);
  current();
  await measureTabTargets();
  expect(tabTargetAt({ x: 5, y: 5 })).toBe(null);
});

test("a clipped tab cannot take a pane dropped outside its scroll view", async () => {
  const rect = (x: number, width: number) => () => ({
    measure: async () => ({ pagePosition: { x, y: 8 }, bounds: { size: { width, height: 30 } } }),
  });
  const bar = registerTabTarget("strip", null, rect(80, 120));
  const tab = registerTabTarget("partly-clipped", 7, rect(50, 44), "strip");
  try {
    await measureTabTargets();
    expect(tabTargetAt({ x: 60, y: 12 })).toBe(null);
    expect(tabTargetAt({ x: 85, y: 12 })?.tab).toBe(7);
    expect(tabTargetAt({ x: 110, y: 12 })?.key).toBe("strip");
  } finally {
    bar();
    tab();
    await measureTabTargets();
  }
});
