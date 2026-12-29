// Built-in theme rows follow a vertical mouse wheel sideways on Windows,
// where the wheel over a horizontal row would otherwise scroll the page
// around it. Run isolated from the machine's own server:
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/theme-scroll.test.tsx

import { expect, open, test } from "nsh/test";

const KEY = "nex.settings.v1";
const saved = { onboarded: true, sidebarVisible: false, revision: 7 };

async function openThemes() {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "windows",
    storage: { [KEY]: JSON.stringify(saved) },
  });
  await app.waitFor("id:tab-0", { timeout: 20000 });
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.press("id:palette-row-app.settings");
  await app.waitFor("id:settings-nav-themes");
  await app.press("id:settings-nav-themes");
  await app.waitFor("id:page-themes");
  await app.waitFor("id:theme-row-light");
  return app;
}

function settings(app: Awaited<ReturnType<typeof openThemes>>): Record<string, any> {
  return JSON.parse(app.storage()[KEY] ?? "{}");
}

test("a vertical wheel scrolls the light Built-in row and reaches its last theme", async () => {
  const app = await openThemes();
  const row = app.layout("id:theme-row-light")!;
  const first = app.layout("id:theme-tile-merino-light")!;
  const last = app.layout("id:theme-tile-terracotta-noon");
  expect(last).not.toBe(null);
  expect(last!.x).toBeGreaterThan(row.x + row.width);

  await app.wheel("id:theme-row-light", { y: 240 });
  const moved = app.layout("id:theme-tile-merino-light")!;
  expect(Math.abs(first.x - moved.x - 240)).toBeLessThanOrEqual(1);

  await app.wheel("id:theme-row-light", { y: 4000 });
  const end = app.layout("id:theme-tile-terracotta-noon")!;
  expect(end.x).toBeGreaterThanOrEqual(row.x);
  expect(end.x + end.width).toBeLessThanOrEqual(row.x + row.width + 1);
  await app.press("role:radio[Terracotta Noon]");
  await app.waitUntil(() => settings(app).lightTheme === "terracotta-noon");

  // More wheel past the end neither moves the row nor shows blank space.
  const atEnd = app.layout("id:theme-tile-terracotta-noon")!;
  await app.wheel("id:theme-row-light", { y: 240 });
  expect(Math.abs(app.layout("id:theme-tile-terracotta-noon")!.x - atEnd.x)).toBeLessThanOrEqual(1);

  // Back to the start, and past it without moving further.
  await app.wheel("id:theme-row-light", { y: -4000 });
  const start = app.layout("id:theme-tile-merino-light")!;
  expect(Math.abs(start.x - first.x)).toBeLessThanOrEqual(1);
  await app.wheel("id:theme-row-light", { y: -240 });
  expect(Math.abs(app.layout("id:theme-tile-merino-light")!.x - first.x)).toBeLessThanOrEqual(1);
});

test("the dark Built-in row scrolls with the vertical wheel and persists its last theme", async () => {
  const app = await openThemes();
  await app.scroll("id:settings-scroll", 180);
  await app.waitFor("id:theme-tile-whitby-bay", { timeout: 10000 });
  const row = app.layout("id:theme-row-dark")!;
  const first = app.layout("id:theme-tile-merino-dark")!;
  const last = app.layout("id:theme-tile-whitby-bay")!;
  expect(last.x).toBeGreaterThan(row.x + row.width);

  await app.wheel("id:theme-row-dark", { y: 4000 });
  const end = app.layout("id:theme-tile-whitby-bay")!;
  expect(end.x).toBeGreaterThanOrEqual(row.x);
  expect(end.x + end.width).toBeLessThanOrEqual(row.x + row.width + 1);
  await app.press("role:radio[Whitby Bay]");
  await app.waitUntil(() => settings(app).darkTheme === "whitby-bay");

  await app.wheel("id:theme-row-dark", { y: -4000 });
  expect(Math.abs(app.layout("id:theme-tile-merino-dark")!.x - first.x)).toBeLessThanOrEqual(1);
});

test("horizontal wheel deltas also scroll the row", async () => {
  const app = await openThemes();
  const first = app.layout("id:theme-tile-merino-light")!;
  await app.wheel("id:theme-row-light", { x: 160 });
  const moved = app.layout("id:theme-tile-merino-light")!;
  expect(Math.abs(first.x - moved.x - 160)).toBeLessThanOrEqual(1);

  await app.keyboard.down("shift");
  await app.wheel("id:theme-row-light", { y: 160 });
  await app.keyboard.up("shift");
  const shifted = app.layout("id:theme-tile-merino-light")!;
  expect(Math.abs(moved.x - shifted.x - 160)).toBeLessThanOrEqual(1);
});

test("a wheel off the theme rows still scrolls the settings page", async () => {
  const app = await openThemes();
  const before = app.layout("id:theme-row-light")!.y;
  await app.wheel("text:Dark Mode", { y: 120 });
  expect(app.layout("id:theme-row-light")!.y).toBeLessThan(before);
});

test("a theme row that fits its viewport does not take the wheel", async () => {
  const app = await open("./ThemesHarness.tsx", {
    width: 2200,
    height: 300,
    platform: "windows",
    storage: { [KEY]: JSON.stringify(saved) },
  });
  await app.waitFor("id:theme-row-light");
  const row = app.layout("id:theme-row-light")!;
  const last = app.layout("id:theme-tile-terracotta-noon")!;
  expect(last.x + last.width).toBeLessThanOrEqual(row.x + row.width + 1);
  const before = app.layout("id:theme-row-light")!.y;
  await app.wheel("id:theme-row-light", { y: 120 });
  expect(app.layout("id:theme-row-light")!.y).toBeLessThan(before);
});

test("the onboarding Built-in themes row scrolls with the vertical wheel", async () => {
  const app = await open("./onboarding.harness.tsx", {
    width: 1200,
    height: 800,
    platform: "windows",
    storage: { [KEY]: JSON.stringify({ colorScheme: "light", revision: 7 }) },
  });
  await app.waitFor("text:Get Started with OMG >> nth=1");
  await app.press("role:button[Continue]");
  await app.waitFor("text:Customize the look and feel of OMG");
  const row = app.layout("id:onboarding-themes")!;
  const last = app.layout("role:radio[Terracotta Noon]") ?? app.layout("text:Terracotta Noon");
  expect(last).not.toBe(null);
  expect(last!.x).toBeGreaterThan(row.x + row.width);

  await app.wheel("id:onboarding-themes", { y: 4000 });
  await app.press("role:radio[Terracotta Noon]");
  await app.waitUntil(() => JSON.parse(app.storage()[KEY] ?? "{}").lightTheme === "terracotta-noon");
});
