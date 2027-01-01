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

test("dragging moves only the slot, updates the number keys and leaves the draft alone", async () => {
  const app = await workspace();
  const saved = () => JSON.parse(app.storage()[key] ?? "{}");
  try {
    await app.keyboard.press("cmd+shift+e");
    await app.waitFor("id:quick-input-editor");
    await app.type("id:quick-input-editor", "unsent");
    await app.keyboard.press("alt+1");
    await app.waitFor("id:git-inspector");
    await app.dragAndHold("id:inspector-tabs-agent-quota", "id:inspector-tabs-git", { hold: 100 });
    await app.waitFor("id:inspector-drop-line");
    expect(app.shows("id:git-inspector")).toBe(true);
    expect(app.count("id:agent-quota-inspector")).toBe(0);
    await app.drop();
    await app.waitUntil(() => saved().inspectorOrder?.[0] === "agent-quota");
    // Persist the disabled panel's slot without assigning it a visible number.
    expect(saved().inspectorOrder).toEqual(["agent-quota", "git", "files", "agent-status", "forge"]);
    expect(app.count("id:inspector-tabs-agent-status")).toBe(0);
    expect(app.accessibility("id:inspector-tabs-git")?.selected).toBe(true);
    expect(app.layout("id:inspector-tabs-agent-quota")!.x).toBeLessThan(app.layout("id:inspector-tabs-git")!.x);
    await app.keyboard.press("x");
    expect(app.value("id:quick-input-editor")).toBe("unsentx");
    await app.keyboard.press("alt+3");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("alt+2");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("alt+1");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("alt+1");
    await app.waitUntil(() => !app.count("id:inspector"));
    await app.keyboard.press("cmd+shift+b");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
    expect(app.value("id:quick-input-editor")).toBe("unsentx");
  } finally { app.dispose(); }
}, 35000);

function tabOrder(app: Awaited<ReturnType<typeof workspace>>, ids: readonly string[]) {
  return ids
    .filter((id) => app.count(`id:inspector-tabs-${id}`) > 0)
    .sort((a, b) => app.layout(`id:inspector-tabs-${a}`)!.x - app.layout(`id:inspector-tabs-${b}`)!.x)
    .join(",");
}

test("releasing outside the capsule cancels, and a context menu can move or reset a panel", async () => {
  const app = await workspace({ inspectorVisible: true, inspectorTab: "files" });
  const ids = ["git", "files", "agent-quota"] as const;
  try {
    await app.waitFor("id:files-action-search");
    await app.drag("id:inspector-tabs-files", { x: -70, y: 90 }, { hold: 100 });
    expect(app.shows("id:inspector-drop-line")).toBe(false);
    expect(tabOrder(app, ids)).toBe("git,files,agent-quota");
    await app.rightClick("id:inspector-tabs-files");
    await app.chooseMenuItem("Move Right");
    await app.waitUntil(() => tabOrder(app, ids) === "git,agent-quota,files");
    expect(app.shows("id:files-inspector")).toBe(true);
    await app.rightClick("id:inspector-tabs-git");
    await app.chooseMenuItem("Reset Panel Order");
    await app.waitUntil(() => tabOrder(app, ids) === "git,files,agent-quota");
    expect(app.shows("id:files-inspector")).toBe(true);
  } finally { app.dispose(); }
});

test("reordering skips disabled panels and keeps their saved positions on re-enable", async () => {
  const app = await workspace({ filesInspectorEnabled: false, inspectorOrder: ["missing", "git", "files", "files", "agent-quota"] });
  const ids = ["git", "files", "agent-quota"] as const;
  try {
    await app.keyboard.press("alt+2");
    await app.waitFor("id:agent-quota-inspector");
    await app.drag("id:inspector-tabs-agent-quota", "id:inspector-tabs-git", { hold: 100 });
    await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").inspectorOrder?.[0] === "agent-quota");
    expect(JSON.parse(app.storage()[key]).inspectorOrder).toEqual(["agent-quota", "files", "git", "agent-status", "forge"]);
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:files-enabled");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.waitUntil(() => tabOrder(app, ids) === "agent-quota,files,git");
    await app.keyboard.press("alt+2");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("alt+2");
    await app.waitUntil(() => !app.count("id:inspector"));
  } finally { app.dispose(); }
});

test("an optional agent panel keeps its saved slot without taking a disabled shortcut", async () => {
  const order = ["files", "agent-status", "git", "agent-quota"];
  const app = await workspace({ inspectorOrder: order, agentStatusEnabled: false });
  try {
    await app.keyboard.press("alt+2");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:agent-status-enabled");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.waitUntil(() => tabOrder(app, order) === "files,agent-status,git,agent-quota");
    await app.keyboard.press("alt+2");
    await app.waitFor("id:agent-status-inspector");
    await app.keyboard.press("alt+3");
    await app.waitFor("id:git-inspector");
    expect(app.count("id:agent-status-inspector")).toBe(0);
    await app.keyboard.press("alt+4");
    await app.waitFor("id:agent-quota-inspector");
    expect(JSON.parse(app.storage()[key]).inspectorOrder).toEqual(order);
  } finally { app.dispose(); }
}, 35000);

test("one modifier in Shortcuts controls all panels, including after reopening", async () => {
  const app = await workspace();
  try {
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-interface");
    await app.press("id:settings-nav-interface");
    expect(app.count("id:customize-inspector")).toBe(0);
    await app.type("id:settings-search", "right sidebar");
    await app.waitFor("id:settings-nav-shortcuts");
    await app.press("id:settings-nav-shortcuts");
    await app.waitFor("id:inspector-modifier");
    for (const id of ["toggleGit", "toggleFiles", "toggleQuota", "toggleInspector"]) {
      expect(app.count(`id:chip-view.${id}`)).toBe(0);
    }
    expect(app.texts("id:inspector-number-shortcuts").join("")).toContain("⌥2 Files");
    await app.press("id:inspector-modifier");
    await app.press("text:Control (⌃)");
    await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").inspectorModifier === "ctrl");
    expect(app.texts("id:inspector-number-shortcuts").join("")).toContain("⌃2 Files");
    await app.keyboard.press("ctrl+1");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.keyboard.press("alt+2");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("ctrl+2");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("ctrl+3");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("ctrl+1");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("ctrl+1");
    await app.waitUntil(() => !app.count("id:inspector"));
    const next = await workspace(JSON.parse(app.storage()[key]));
    try {
      await next.keyboard.press("ctrl+2");
      await next.waitFor("id:files-inspector");
    } finally { next.dispose(); }
  } finally { app.dispose(); }
}, 40000);

test("custom aliases keep working, disabled panels give up their slots and a conflicting number is skipped", async () => {
  const app = await workspace({ agentQuotaEnabled: false, forgeEnabled: false, shortcuts: { "view.toggleGit": "cmd+shift+9", "view.toggleSidebar": "alt+1" } });
  try {
    await app.keyboard.press("alt+1");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("alt+3");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+shift+9");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("alt+2");
    await app.waitFor("id:files-inspector");
  } finally { app.dispose(); }
});

test("number shortcuts can be turned off without disabling commands or the sidebar toggle", async () => {
  const app = await workspace({ inspectorModifier: "off", shortcuts: { "view.toggleInspector": "cmd+shift+9" } });
  try {
    await app.keyboard.press("alt+2");
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+alt+f");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("cmd+shift+9");
    await app.waitUntil(() => !app.count("id:inspector"));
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
