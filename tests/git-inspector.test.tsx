import { expect, open, test } from "nsh/test";

const key = "nex.settings.v1";
const settings = (extra: object) => ({ [key]: JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 9, ...extra }) });

test("a local diff cannot stay on screen after SSH focus or a disconnect", async () => {
  const app = await open("./GitInspectorHarness.tsx", { width: 350, height: 630, platform: "macos" });
  await app.waitFor("text:Local-main");
  await app.press("id:git-file-0");
  await app.waitFor("text:+Local-line");
  await app.press("id:remote");
  await app.waitFor("text:cloud-main");
  expect(app.count("text:+Local-line")).toBe(0);
  await app.press("History");
  await app.waitFor("text:Fix focus");
  await app.press("id:git-commit-0");
  await app.waitFor("text:+cloud-line");
  await app.press("id:git-back");
  await app.waitFor("id:git-history");
  await app.press("id:lost");
  await app.waitFor("text:No target");
  expect(app.count("id:git-history")).toBe(0);
  app.dispose();
});

test("a narrow remote Git header preserves identity and offers both views in one menu", async () => {
  const app = await open("./GitInspectorHarness.tsx", {width: 270, height: 460, platform: "macos"});
  try {
    await app.waitFor("id:git-file-0");
    await app.press("id:remote");
    await app.waitFor("id:git-tabs-menu");
    await app.waitFor("id:git-file-0");
    expect(app.texts("id:git-host").join("")).toContain("cloud");
    expect(app.texts("id:git-branch")).toEqual(["cloud-main"]);
    expect(app.layout("id:git-branch")!.width).toBeGreaterThan(63);
    expect(app.layout("id:git-host")!.width).toBeGreaterThan(37);
    expect(app.count("id:git-change-count")).toBe(0);
    await app.press("id:git-tabs-menu");
    await app.chooseMenuItem("History");
    await app.waitFor("id:git-history");
    await app.setViewport(348, 460);
    await app.waitFor("id:git-tabs-history");
    expect(app.accessibility("id:git-tabs-history")?.selected).toBe(true);
    await app.setViewport(220, 460);
    await app.waitFor("id:git-tabs-menu");
    expect(app.layout("id:git-refresh-slot")!.clipped).toBe(false);
    await app.press("id:git-tabs-menu");
    await app.chooseMenuItem("Changes");
    await app.waitFor("id:git-file-0");
  } finally { app.dispose(); }
});

test("Git groups adjacent dates and returns to the same row only for the current pane", async () => {
  const app = await open("./GitInspectorHarness.tsx", { width: 306, height: 460, platform: "macos" });
  try {
    await app.waitFor("id:git-file-0");
    await app.press("id:git-tabs-history");
    await app.waitFor("id:git-commit-3");
    expect(app.accessibility("id:git-tabs-history")?.selected).toBe(true);
    expect(app.count("text:2026-12-29")).toBe(1);
    expect(app.count("text:2026-12-28")).toBe(1);
    await app.scroll("id:git-history", 355);
    await app.waitFor("id:git-commit-9");
    const row = () => app.layout("id:git-commit-9");
    const y = row()!.y;
    await app.press("id:git-commit-9");
    await app.waitFor("text:+Local-line");
    await app.press("id:git-back");
    await app.waitUntil(() => Math.abs((row()?.y ?? -1000) - y) <= 2);
    await app.press("id:git-tabs-changes");
    await app.waitFor("id:git-file-0");
    await app.press("id:git-tabs-history");
    await app.waitUntil(() => Math.abs((row()?.y ?? -1000) - y) <= 2);
    await app.press("id:remote");
    await app.waitFor("text:cloud-main");
    await app.waitFor("id:git-commit-0");
    expect(app.layout("id:git-commit-0")!.clipped).toBe(false);
  } finally { app.dispose(); }
});

test("showing and resizing Git preserves live terminals and restores their full width", async () => {
  const app = await open("../App.tsx", { platform: "macos", width: 1230, height: 680, storage: settings({}) });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  const before = app.layout("id:inspector-content")!.width;
  await app.press("id:git-toggle");
  await app.waitFor("id:git-inspector");
  await app.waitUntil(() => app.layout("id:inspector")?.width === 348);
  expect(app.count("id:pane-terminal")).toBe(1);
  expect(app.layout("id:inspector-content")!.width).toBe(before - 348);
  const grip = app.layout("id:inspector-grip")!;
  const edge = app.layout("id:inspector-resize")!;
  expect(edge.width).toBe(8);
  expect(grip.width).toBe(2);
  expect(grip.height).toBe(32);
  expect(app.layout("id:inspector-surface")!.x).toBe(edge.x + edge.width);
  expect(app.accessibility("id:inspector-tabs-git")?.selected).toBe(true);
  await app.drag("id:inspector-resize", { x: -50, y: 0 }, { hold: 100 });
  await app.waitUntil(() => app.layout("id:inspector")?.width === 398);
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").inspectorWidth === 398);
  await app.press("id:git-close");
  await app.waitUntil(() => app.layout("id:inspector-content")?.width === before);
  await app.keyboard.press("cmd+alt+g");
  await app.waitFor("id:git-inspector");
  await app.waitUntil(() => app.layout("id:inspector")?.width === 398);
  await app.keyboard.press("cmd+alt+g");
  await app.waitUntil(() => app.count("id:inspector") === 0);
  expect(app.count("id:pane-terminal")).toBe(1);
  app.dispose();
}, 35000);

test("narrow windows overlay Git without shrinking the terminal", async () => {
  const app = await open("../App.tsx", { platform: "macos", width: 560, height: 500, storage: settings({ toolbarLayout: "below" }) });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  const before = app.layout("id:inspector-content")!.width;
  await app.press("id:git-toggle");
  await app.waitFor("id:git-inspector");
  expect(app.layout("id:inspector-content")!.width).toBe(before);
  await app.press("id:git-close");
  await app.waitUntil(() => app.count("id:inspector") === 0);
  app.dispose();
});

test("a disabled built-in leaves no inspector even with an old visible preference", async () => {
  const app = await open("../App.tsx", { platform: "macos", width: 1100, height: 700, storage: settings({ gitInspectorEnabled: false, inspectorVisible: true }) });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  expect(app.count("id:git-toggle")).toBe(0);
  await app.keyboard.press("cmd+alt+g");
  expect(app.count("id:inspector")).toBe(0);
  app.dispose();
});

test("two panes keep their widths and the focused terminal receives keys after closing", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1320, height: 710, storage: settings({ toolbarLayout: "above" }),
    modules: { "nex-native": { "Nex.launch": { command: ["/bin/cat"], cwd: null, title: "focus-test" } } },
  });
  await app.waitFor("text:focus-test", { timeout: 15000 });
  await app.keyboard.press("cmd+d");
  await app.waitUntil(() => app.count("id:pane-terminal") === 2);
  const left = "id:pane-terminal >> nth=0";
  const width = app.layout(left)!.width;
  await app.press("id:git-toggle");
  await app.waitUntil(() => app.layout(left)!.width < width);
  expect(app.count("id:pane-terminal")).toBe(2);
  await app.press("id:git-close");
  await app.waitUntil(() => app.layout(left)!.width === width);
  for (const key of "inspectfocus") await app.keyboard.press(key);
  await app.wait(200);
  await app.keyboard.press("cmd+a");
  await app.wait(100);
  await app.keyboard.press("cmd+c");
  await app.waitUntil(() => !!app.clipboard()?.includes("inspectfocus"), { timeout: 3000 });
  app.dispose();
}, 30000);

test("turning off Git in Plugins unmounts the visible provider and persists", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 760, storage: settings({ inspectorVisible: true }),
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
  });
  await app.waitFor("id:git-inspector", { timeout: 20000 });
  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-plugins");
  await app.press("id:settings-nav-plugins");
  await app.press("id:git-enabled");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").gitInspectorEnabled === false);
  expect(app.count("id:git-inspector")).toBe(0);
  expect(app.count("id:git-toggle")).toBe(0);
  app.dispose();
});

test("a non-Git folder renders a calm two-tier empty state instead of raw Git stderr", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 700,
    storage: settings({ inspectorVisible: true }),
    modules: {
      "nex-native": {
        "Nex.launch": { command: ["/bin/cat"], cwd: "/tmp", title: "non-git-folder" },
      },
    },
  });
  try {
    await app.waitFor("id:git-inspector", { timeout: 20000 });
    await app.waitFor("id:git-note", { timeout: 10000 });
    await app.waitUntil(
      () => app.texts("id:git-note").join(" ").includes("Not a Git repository"),
      { timeout: 10000 },
    );
    const noteText = app.texts("id:git-note").join(" ");
    expect(noteText).toContain("Not a Git repository");
    expect(noteText).toContain("Switch to a pane inside a Git project to view changes and history.");
    expect(noteText).not.toContain("致命错误");
    expect(noteText).not.toContain("fatal:");
  } finally {
    app.dispose();
  }
}, 30000);
