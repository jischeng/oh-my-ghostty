import { platform, type KeyEvent } from "nsh";
import { expect, open, test } from "nsh/test";
import { keystrokeOf } from "../src/settings/ShortcutsPage";

// The headless keyboard invokes commands instead of sending physical
// events to the recorder. Check the NSH event mapping separately.
test("shortcut recording preserves platform, control and physical Option digits", () => {
  const stroke = (modifiers: Partial<KeyEvent["modifiers"]>, code: string, key: string) =>
    keystrokeOf({ code, key, modifiers: { alt: false, control: false, shift: false, platform: false, ...modifiers } } as KeyEvent);
  expect(stroke({ alt: true }, "Digit1", "¡")).toBe("alt+1");
  expect(stroke({ control: true, alt: true }, "KeyG", "g")).toBe("ctrl+alt+g");
  expect(stroke({ platform: true, shift: true }, "Digit9", "(")).toBe(
    platform.os === "macos" ? "cmd+shift+9" : "shift+super+9");
  expect(stroke({ alt: true }, "", "2")).toBe("alt+2");
  expect(stroke({ shift: true }, "ShiftLeft", "Shift")).toBe(null);
  expect(stroke({ altGraph: true, alt: true, control: true }, "KeyQ", "@")).toBe(null);
});

const key = "nex.settings.v1";
async function workspace(prefs: object = {}, platform: "macos" | "linux" = "macos") {
  const app = await open("../App.tsx", {
    platform, width: 1240, height: 760,
    storage: { [key]: JSON.stringify({ revision: 9, onboarded: true, askFullDiskAccess: false,
      keymap: "default", animationStyle: "off", ...prefs }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  return app;
}

test("one right sidebar button stays on the top right across layouts and splits", async () => {
  for (const toolbarLayout of ["left", "right", "above", "below"]) {
    const app = await workspace({ toolbarLayout });
    try {
      await app.waitFor("id:git-toggle");
      expect(app.count("id:git-toggle")).toBe(1);
      const button = app.layout("id:git-toggle")!;
      const area = app.layout("id:pane-area")!;
      expect(button.y).toBeLessThan(46);
      expect(button.x + button.width).toBeGreaterThan(area.x + area.width - 52);
      if (toolbarLayout === "left") {
        await app.keyboard.press("cmd+d");
        await app.waitUntil(() => app.count("id:pane-terminal") === 2);
        expect(app.count("id:git-toggle")).toBe(1);
        expect(app.layout("id:git-toggle")!.x).toBe(button.x);
        await app.keyboard.press("cmd+w");
        await app.waitUntil(() => app.count("id:pane-terminal") === 1);
      }
    } finally { app.dispose(); }
  }
}, 45000);

test("opening a docked panel does not move the sidebar or system buttons", async () => {
  for (const platform of ["macos", "linux"] as const) {
    const app = await workspace({ inspectorWidth: 268 }, platform);
    try {
      await app.waitFor("id:git-toggle");
      const before = app.layout("id:git-toggle")!;
      const controls = app.layout("id:window-controls");
      await app.press("id:git-toggle");
      await app.waitFor("id:git-close");
      const close = app.layout("id:git-close")!;
      expect([close.x, close.y]).toEqual([before.x, before.y]);
      if (controls) {
        expect(app.layout("id:window-controls")!.x).toBe(controls.x);
        const tabs = app.layout("id:inspector-tabs")!;
        expect(tabs.y >= controls.y + controls.height || tabs.x + tabs.width <= close.x).toBe(true);
      }
      await app.press("id:git-close");
      await app.waitFor("id:git-toggle");
      expect(app.layout("id:git-toggle")!.x).toBe(before.x);
    } finally { app.dispose(); }
  }
});

test("Option numbers switch and close panels, reorder live, and preserve Quick Input", async () => {
  const app = await workspace();
  const saved = () => JSON.parse(app.storage()[key] ?? "{}");
  try {
    await app.keyboard.press("cmd+shift+e");
    await app.waitFor("id:quick-input-editor");
    await app.type("id:quick-input-editor", "unsent");
    await app.keyboard.press("alt+1");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("alt+2");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("alt+3");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("alt+3");
    await app.waitUntil(() => !app.count("id:inspector"));
    expect(app.value("id:quick-input-editor")).toBe("unsent");
    await app.keyboard.press("cmd+shift+b");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-interface");
    await app.press("id:settings-nav-interface");
    await app.press("text:Right sidebar");
    await app.waitFor("id:page-inspector");
    expect(app.count("id:chip-view.toggleInspector")).toBe(1);
    await app.press("id:inspector-up-agent-quota");
    await app.waitUntil(() => saved().inspectorOrder?.[1] === "agent-quota");
    await app.press("id:inspector-up-agent-quota");
    await app.waitUntil(() => saved().inspectorOrder?.[0] === "agent-quota");
    const row = (id: string) => app.layout(`id:inspector-row-${id}`)!.y;
    expect(row("agent-quota")).toBeLessThan(row("git"));
    expect(app.texts("id:inspector-tabs").join("")).toContain("QuotaGitFiles");
    await app.keyboard.press("alt+2");
    expect(app.count("id:git-inspector")).toBe(0);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.keyboard.press("alt+2");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("alt+1");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("cmd+shift+b");
    await app.waitUntil(() => !app.count("id:inspector"));
    expect(app.value("id:quick-input-editor")).toBe("unsent");
  } finally { app.dispose(); }
}, 35000);

test("stored order drops stale and duplicate IDs, skips disabled panels and resets", async () => {
  const app = await workspace({ inspectorOrder: ["missing", "agent-quota", "agent-quota"] });
  try {
    await app.keyboard.press("alt+1");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-search");
    await app.type("id:settings-search", "inspector");
    await app.press("id:settings-nav-inspector");
    await app.waitFor("id:page-inspector");
    expect(app.count("id:inspector-row-agent-quota")).toBe(1);
    await app.press("id:inspector-enabled-agent-quota");
    await app.waitUntil(() => !app.count("id:inspector"));
    await app.press("id:inspector-reset");
    await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").inspectorOrder?.length === 0);
    expect(app.layout("id:inspector-row-git")!.y).toBeLessThan(app.layout("id:inspector-row-agent-quota")!.y);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.keyboard.press("alt+1");
    await app.waitFor("id:git-inspector");
  } finally { app.dispose(); }
});

test("disabled panels release keys and a custom shortcut takes precedence", async () => {
  const app = await workspace({ agentQuotaEnabled: false, filesInspectorEnabled: false, shortcuts: { "view.toggleGit": "cmd+shift+9" } });
  try {
    await app.keyboard.press("alt+1");
    await app.keyboard.press("alt+2");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+shift+9");
    await app.waitFor("id:git-inspector");
  } finally { app.dispose(); }
});

test("Omarchy's Option stand-in keeps tab navigation and the inspector retains named shortcuts", async () => {
  const app = await workspace({ keymap: "omarchy", superKey: "alt" });
  try {
    await app.keyboard.press("cmd+t");
    await app.waitFor("id:sidebar-tab-1");
    await app.keyboard.press("alt+1");
    await app.waitUntil(() => app.accessibility("id:sidebar-tab-0")?.selected === true);
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
  } finally { app.dispose(); }
});

test("the minimum window keeps the inspector button clear of system controls", async () => {
  const app = await workspace({ sidebarWidth: 380 }, "linux");
  try {
    await app.setViewport(520, 320);
    await app.waitUntil(() => app.layout("id:workspace")?.width === 520);
    const button = app.layout("id:git-toggle")!;
    const controls = app.layout("id:window-controls")!;
    expect(button.x + button.width).toBeLessThanOrEqual(controls.x);
    expect(controls.x + controls.width).toBeLessThanOrEqual(520);
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    expect(app.layout("id:inspector")!.y).toBeGreaterThanOrEqual(button.y + button.height);
    await app.press("id:git-close");
    await app.waitUntil(() => !app.count("id:inspector"));
    await app.keyboard.press("ctrl+shift+d");
    await app.waitUntil(() => app.count("id:pane-terminal") === 2);
    await app.waitUntil(() => (app.layout("id:pane-terminal >> nth=1")?.width ?? 0) > 0);
    const split = app.layout("id:pane-terminal >> nth=1")!;
    expect(split.width).toBeLessThan(170);
    expect(app.count("id:git-toggle")).toBe(1);
    expect(app.layout("id:git-toggle")!.x).toBe(button.x);
    expect(app.layout("id:window-controls")!.x).toBe(controls.x);
    expect(app.layout("id:window-controls")!.clipped).toBe(false);
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    expect(app.count("id:pane-terminal")).toBe(2);
  } finally { app.dispose(); }
});
