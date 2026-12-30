// Tabs dragged to another place in the tab bar.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/tab-drag-bar.test.tsx

import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

async function start(layout: "left" | "above", width = 1302): Promise<App> {
  const app = await open("../App.tsx", {
    platform: "macos",
    width,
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

const at = (app: App, name: string) => app.layout(`role:tab[${name}]`)!;


test("a tab dragged along the tab bar goes to the gap the others leave it", async () => {
  const app = await start("above");
  await nameTab(app, "one");
  for (const name of ["two", "three"]) {
    const n = app.count("role:tab");
    await app.press("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("role:tab") === n + 1, { timeout: 10000 });
    await nameTab(app, name);
  }
  const order = () => ["one", "two", "three"].sort((a, b) => at(app, a).x - at(app, b).x).join();
  expect(order()).toBe("one,two,three");
  const step = at(app, "two").x - at(app, "one").x;

  // Past the middle of the second, which makes room.
  await app.dragAndHold('role:tab[one]', { x: step * 1.1, y: 0 }, { hold: 150 });
  await app.waitFor("id:tab-gap", { timeout: 5000 });
  await app.drop();
  await app.waitUntil(() => order() === "two,one,three", { timeout: 5000 });
  expect(app.count("id:tab-gap")).toBe(0);

  // Back to the front, then past the last one.
  await app.drag('role:tab[three]', { x: -step * 2.3, y: 0 }, { hold: 150 });
  await app.waitUntil(() => order() === "three,two,one", { timeout: 5000 });
  await app.drag('role:tab[three]', { x: step * 2.4, y: 0 }, { hold: 150 });
  await app.waitUntil(() => order() === "two,one,three", { timeout: 5000 });

  // A short drag leaves it where it is, and moves no other.
  await app.dragAndHold('role:tab[one]', { x: 30, y: 0 }, { hold: 150 });
  await app.wait(400);
  expect(app.count("id:tab-gap")).toBe(0);
  await app.drop();
  await app.wait(300);
  expect(order()).toBe("two,one,three");

  // Held by its Close button, far from where the last tab was pressed: a
  // short drag still leaves it where it is.
  await app.press("role:tab[two]");
  await app.hover("role:tab[two]");
  await app.waitFor("id:tab-close-0", { timeout: 5000 });
  await app.drag("id:tab-close-0", { x: step * 0.3, y: 0 }, { hold: 150 });
  await app.wait(400);
  expect(app.count("role:tab")).toBe(3);
  expect(order()).toBe("two,one,three");
}, 90000);

test("in a bar too narrow for its tabs, a tab still goes where the pointer is", async () => {
  const app = await start("above", 520);
  // Offscreen tabs remain accessible inside the native scroller. Check
  // actual geometry, including the active tab after the user scrolls back.
  for (let n = 0; n < 12; n++) {
    await app.press("id:toolbar-new-tab");
    await app.wait(300);
  }
  expect(app.layout("id:tab-strip")!.width).toBeGreaterThan(app.layout("id:tab-scroll")!.width);
  expect(app.layout("id:tab-0")?.clipped).toBe(true);
  await app.keyboard.press("cmd+1");
  await app.waitUntil(() => app.layout("id:tab-0")?.clipped === false);
  await nameTab(app, "first");
  const from = at(app, "first").x;
  const step = app.layout("id:tab-1")!.x - from;
  await app.drag('role:tab[first]', { x: step * 3.1, y: 0 });
  await app.waitUntil(() => Math.abs(at(app, "first").x - (from + 3 * step)) < 2, { timeout: 5000 });
}, 90000);

test("a hairline parts two tabs neither of which is selected or hovered", async () => {
  const app = await start("above");
  while (app.count("role:tab") < 3) {
    const n = app.count("role:tab");
    await app.press("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("role:tab") === n + 1, { timeout: 10000 });
  }
  await app.press("id:tab-0");
  await app.hover("id:pane-terminal");
  await app.waitUntil(() => app.count("id:tab-divider-1") === 1, { timeout: 5000 });
  expect(app.count("id:tab-divider-0")).toBe(0);
  // Hovering the tab on either side of it hides it.
  for (const tab of ["id:tab-1", "id:tab-2"]) {
    await app.hover(tab);
    await app.waitUntil(() => app.count("id:tab-divider-1") === 0, { timeout: 5000 });
    await app.hover("id:pane-terminal");
    await app.waitUntil(() => app.count("id:tab-divider-1") === 1, { timeout: 5000 });
  }
}, 60000);
