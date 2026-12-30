// Moving tabs by the right-click menu and the palette, and a drag that ends
// without a drop.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/tab-move.test.tsx

import { expect, open, test } from "nsh/test";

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

async function command(app: App, id: string, query: string) {
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", query);
  await app.press(`id:palette-row-${id}`);
}

async function nameTab(app: App, name: string) {
  await command(app, "tab.rename", "rename tab");
  await app.type("id:palette-input", name);
  await app.keyboard.press("enter");
  await app.waitFor(`role:tab[${name}]`, { timeout: 5000 });
}

const y = (app: App, name: string) => app.layout(`role:tab[${name}]`)!.y;
const x = (app: App, name: string) => app.layout(`role:tab[${name}]`)!.x;
const item = (app: App, label: string) => app.menu()!.find((m) => m.label === label);

// The file's tests share a server: this one leaves two sessions, "a" and "b"
// in the first and "c" in the second.
test("the sidebar's tab menu moves a tab up, down and to another session", async () => {
  const app = await start("left");
  await nameTab(app, "a");
  await app.rightClick("role:tab[a]");
  expect(item(app, "Move Tab Up")!.disabled).toBe(true);
  expect(item(app, "Move Tab Down")!.disabled).toBe(true);
  await app.closeMenu();
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Tab");
  await app.waitUntil(() => app.count("role:tab") === 2, { timeout: 10000 });
  await nameTab(app, "b");
  await app.press("id:toolbar-new-tab");
  await app.chooseMenuItem("New Session");
  await app.waitUntil(() => app.count("role:tab") === 3, { timeout: 10000 });
  await nameTab(app, "c");

  await app.rightClick("role:tab[b]");
  await app.chooseMenuItem("Move Tab Up");
  await app.waitUntil(() => y(app, "b") < y(app, "a"), { timeout: 5000 });
  await app.rightClick("role:tab[b]");
  await app.chooseMenuItem("Move Tab Down");
  await app.waitUntil(() => y(app, "a") < y(app, "b"), { timeout: 5000 });

  // Only the other session is offered.
  await app.rightClick("role:tab[b]");
  const to = app.menu()!.map((m) => m.label).filter((l) => l.startsWith("Move to Session > "));
  expect(to.length).toBe(1);
  await app.chooseMenuItem(to[0]);
  await app.waitUntil(() => y(app, "b") > y(app, "c"), { timeout: 5000 });
  // A tab that was not shown moves alone: the window stays where it was.
  expect(app.accessibility("role:tab[c]")!.selected).toBe(true);

  // Next and Previous Session take the current tab, and follow it.
  await app.press("role:tab[b]");
  await command(app, "tab.toPreviousSession", "move tab to previous session");
  await app.waitUntil(() => y(app, "b") < y(app, "c"), { timeout: 5000 });
  expect(app.accessibility("role:tab[b]")!.selected).toBe(true);
  await command(app, "tab.toNextSession", "move tab to next session");
  await app.waitUntil(() => y(app, "b") > y(app, "c"), { timeout: 5000 });
  await command(app, "tab.toPreviousSession", "move tab to previous session");
  await app.waitUntil(() => y(app, "b") < y(app, "c"), { timeout: 5000 });
}, 90000);

test("Escape cancels a tab's drag", async () => {
  const app = await start("left");
  await app.dragAndHold("role:tab[a]", { x: 0, y: 40 }, { hold: 150 });
  await app.waitFor("id:tab-gap", { timeout: 5000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:tab-gap") === 0, { timeout: 5000 });
  await app.drop();
  await app.wait(400);
  expect(y(app, "a") < y(app, "b")).toBe(true);
}, 60000);

test("the tab bar leaves no gap when the sidebar replaces it under a drag", async () => {
  const app = await start("above");
  await command(app, "session.next", "next session");
  if (app.count("role:tab") === 1) await command(app, "session.next", "next session");
  await app.waitFor("role:tab[a]", { timeout: 5000 });
  const [a, b] = [x(app, "a"), x(app, "b")];
  await app.dragAndHold("role:tab[a]", { x: b - a + 20, y: 0 }, { hold: 150 });
  await app.waitFor("id:tab-gap", { timeout: 5000 });
  await app.keyboard.press("cmd+/");
  await app.waitFor("id:session-sidebar", { timeout: 5000 });
  await app.wait(300);
  expect(app.count("id:tab-gap")).toBe(0);
  await app.drop();
  await app.wait(300);
  expect(app.count("id:tab-gap")).toBe(0);
  expect(y(app, "a") < y(app, "b")).toBe(true);
}, 60000);

test("a tab held while the session changes goes to the one shown", async () => {
  const app = await start("above");
  await command(app, "session.next", "next session");
  if (app.count("role:tab") === 1) await command(app, "session.next", "next session");
  await app.waitFor("role:tab[a]", { timeout: 5000 });
  // To the end of the bar: past the last tab.
  const [a, b] = [x(app, "a"), x(app, "b")];
  await app.dragAndHold("role:tab[a]", { x: b - a + 20, y: 0 }, { hold: 150 });
  await app.waitFor("id:tab-gap", { timeout: 5000 });
  await app.keyboard.press("cmd+k");
  await app.waitFor("id:session-switcher", { timeout: 5000 });
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("role:tab[c]", { timeout: 5000 });
  await app.drop();
  await app.waitFor("role:tab[a]", { timeout: 5000 });
  expect(app.shows("role:tab[c]")).toBe(true);
  expect(app.count("role:tab[b]")).toBe(0);
  expect(x(app, "c") < x(app, "a")).toBe(true);
  await app.waitUntil(() => app.count("id:tab-gap") === 0, { timeout: 5000 });
}, 60000);
