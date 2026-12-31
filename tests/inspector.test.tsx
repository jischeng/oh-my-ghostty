import { expect, open, test } from "nsh/test";
import { capsuleSlotVisual, computeCapsuleWindow } from "../src/ui/logo-capsule";

test("LogoCapsule sliding window bounds 12-16+ candidates to 3-4 visible slots, centers focus from 0 -> 6 -> 11, and applies progressive edge falloff", () => {
  // 12 candidates in a 108px max width -> exactly 4 visible slots (106px capsule).
  const at0 = computeCapsuleWindow(12, 0, 108);
  expect(at0.visibleSlots).toBe(4);
  expect(at0.capsuleWidth).toBe(106);
  expect(at0.startIndex).toBe(0);
  expect(at0.endIndex).toBe(3);
  expect(at0.translateX).toBe(0);
  expect(at0.hasMoreLeft).toBe(false);
  expect(at0.hasMoreRight).toBe(true);
  // Active index 0 is full opacity; outermost right peeking slot (3) tapers to 0.45 / 0.9.
  expect(capsuleSlotVisual(0, at0)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });
  expect(capsuleSlotVisual(1, at0)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });
  expect(capsuleSlotVisual(3, at0)).toEqual({ opacity: 0.45, scale: 0.9, peeking: true, inWindow: true });
  expect(capsuleSlotVisual(4, at0).inWindow).toBe(false);

  // Move to middle index 6 -> window slides to [5, 6, 7, 8], BOTH edges taper gently.
  const at6 = computeCapsuleWindow(12, 6, 108);
  expect(at6.startIndex).toBe(5);
  expect(at6.endIndex).toBe(8);
  expect(at6.translateX).toBe(-5 * 26);
  expect(at6.hasMoreLeft).toBe(true);
  expect(at6.hasMoreRight).toBe(true);
  expect(capsuleSlotVisual(5, at6)).toEqual({ opacity: 0.45, scale: 0.9, peeking: true, inWindow: true });
  expect(capsuleSlotVisual(6, at6)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });
  expect(capsuleSlotVisual(8, at6)).toEqual({ opacity: 0.45, scale: 0.9, peeking: true, inWindow: true });

  // Move to end index 11 -> window clamps to [8, 9, 10, 11], only left edge tapers.
  const at11 = computeCapsuleWindow(12, 11, 108);
  expect(at11.startIndex).toBe(8);
  expect(at11.endIndex).toBe(11);
  expect(at11.translateX).toBe(-8 * 26);
  expect(at11.hasMoreLeft).toBe(true);
  expect(at11.hasMoreRight).toBe(false);
  expect(capsuleSlotVisual(8, at11)).toEqual({ opacity: 0.45, scale: 0.9, peeking: true, inWindow: true });
  expect(capsuleSlotVisual(11, at11)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });

  // 16 candidates in an 84px budget -> 3 visible slots centered strictly on active index.
  const narrow = computeCapsuleWindow(16, 8, 84);
  expect(narrow.visibleSlots).toBe(3);
  expect(narrow.capsuleWidth).toBe(80);
  expect(narrow.startIndex).toBe(7);
  expect(narrow.endIndex).toBe(9);
  expect(capsuleSlotVisual(7, narrow).peeking).toBe(true);
  expect(capsuleSlotVisual(8, narrow)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });
  expect(capsuleSlotVisual(9, narrow).peeking).toBe(true);

  // Non-overflowing capsule (4 candidates in 140px): zero edge dimming.
  const fits = computeCapsuleWindow(4, 1, 140);
  expect(fits.overflowing).toBe(false);
  expect(fits.visibleSlots).toBe(4);
  for (let i = 0; i < 4; i++) {
    expect(capsuleSlotVisual(i, fits)).toEqual({ opacity: 1, scale: 1, peeking: false, inWindow: true });
  }

  // Optional maxVisibleSlots cap (0/undefined = Auto; positive caps cleanly and clamps to maxWidth).
  expect(computeCapsuleWindow(12, 6, 220, 0).visibleSlots).toBe(8);
  expect(computeCapsuleWindow(12, 6, 220, 3).visibleSlots).toBe(3);
  expect(computeCapsuleWindow(12, 6, 84, 6).visibleSlots).toBe(3);
});

test("Git, Files and Quota share one header, fixed action slots and a keyboard tab list", async () => {
  const app = await open("./inspector.harness.tsx", { platform: "macos", width: 220, height: 540 });
  try {
    const rect = (id: string) => app.layout("id:" + id)!;
    await app.waitFor("id:git-file-0");
    const close = rect("git-close");
    const refresh = rect("git-refresh-slot");
    expect(rect("inspector-tabs").height).toBe(28);
    for (const tab of ["git", "files", "agent-quota"]) {
      const box = rect("inspector-tabs-" + tab);
      expect(box.clipped).toBe(false);
      expect(box.width).toBe(24);
      expect(box.height).toBe(24);
    }
    expect(close.x + close.width / 2).toBe(refresh.x + refresh.width / 2);
    expect(rect("git-target").y - rect("inspector-header").y).toBe(36);
    await app.keyboard.press("tab");
    await app.keyboard.press("right");
    await app.waitFor("label:File 界面测试.tsx");
    expect(app.count("id:files-action-close")).toBe(0);
    expect(app.count("id:git-inspector")).toBe(0);
    expect(rect("files-close").x).toBe(close.x);
    expect(rect("files-refresh-slot").x).toBe(refresh.x);
    expect(rect("files-refresh-slot").y).toBe(refresh.y);
    expect(app.count("id:files-local-host")).toBe(0);
    expect(rect("files-tools").height).toBe(32);
    expect(app.count("id:files-search-input")).toBe(0);
    await app.keyboard.press("right");
    await app.waitFor("id:quota-inspector-view");
    expect(app.accessibility("id:inspector-tabs-agent-quota")?.selected).toBe(true);
    expect(app.count("id:files-inspector")).toBe(0);
    expect(rect("agent-quota-close").x).toBe(close.x);
    expect(rect("quota-inspector-refresh-slot").x).toBe(refresh.x);
    expect(rect("quota-inspector-refresh-slot").y).toBe(refresh.y);
    await app.press("id:agent-quota-close");
    await app.waitUntil(() => !app.shows("id:inspector-header"));
    expect(app.count("id:quota-inspector-view")).toBe(0);
  } finally { app.dispose(); }
}, 25000);

test("the focused panel can move by keyboard without switching, and Escape discards a drag", async () => {
  const app = await open("./inspector.harness.tsx", { platform: "macos", width: 340, height: 510 });
  try {
    await app.waitFor("id:git-file-0");
    const order = () =>
      (["git", "files", "agent-quota"] as const)
        .slice()
        .sort((a, b) => app.layout(`id:inspector-tabs-${a}`)!.x - app.layout(`id:inspector-tabs-${b}`)!.x)
        .join(",");
    await app.keyboard.press("tab");
    await app.keyboard.press("right");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("ctrl+shift+left");
    await app.waitUntil(() => order() === "files,git,agent-quota");
    expect(app.accessibility("id:inspector-tabs-files")?.selected).toBe(true);
    await app.keyboard.press("ctrl+shift+right");
    await app.waitUntil(() => order() === "git,files,agent-quota");
    await app.dragAndHold("id:inspector-tabs-files", "id:inspector-tabs-agent-quota", { hold: 100 });
    await app.waitFor("id:inspector-drop-line");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:inspector-drop-line"));
    await app.drop();
    expect(order()).toBe("git,files,agent-quota");
    expect(app.shows("id:files-inspector")).toBe(true);
  } finally { app.dispose(); }
});

test("a newly registered Inspector inherits the same toolbar, action centers and content origin", async () => {
  const app = await open("./inspector-runtime.harness.tsx", {
    platform: "macos", width: 960, height: 500,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 10, onboarded: true, animationStyle: "off", paneStyle: "comfortable",
      inspectorVisible: true, inspectorWidth: 278, inspectorTab: "agent-status", agentStatusEnabled: true,
    }) },
  });
  try {
    const rect = (id: string) => app.layout("id:" + id)!;
    await app.waitFor("id:agent-status-header");
    const origin = rect("inspector-header");
    const initial = rect("agent-status-header");
    const capsule = rect("inspector-tabs");
    expect(app.count("id:inspector-tabs-sample")).toBe(0);
    await app.press("id:install-sample");
    await app.waitFor("id:inspector-tabs-sample");
    await app.press("id:inspector-tabs-sample");
    await app.waitFor("id:sample-body");
    const close = rect("sample-close");
    const action = rect("sample-action");
    expect(rect("inspector-tabs").x).toBe(capsule.x);
    expect(rect("sample-title").x - origin.x).toBe(12);
    expect(rect("sample-header").y).toBe(initial.y);
    expect(rect("sample-header").height).toBe(32);
    expect(rect("sample-body").y - origin.y).toBe(74);
    // The plugin knows neither the width nor the remote breakpoint.
    expect(rect("sample-host").clipped).toBe(false);
    await app.waitFor("id:sample-mode-menu");
    await app.press("id:sample-mode-menu");
    await app.chooseMenuItem("All");
    // On AppKit the menu dismisses before its callback updates the label.
    await app.waitUntil(() => app.texts("id:sample-mode-menu").join("") === "All");
    expect(action.x + action.width / 2).toBe(close.x + close.width / 2);
    expect(action.width).toBe(24);
    expect(close.width).toBe(28);
    await app.press("id:inspector-tabs-agent-status");
    await app.press("id:uninstall-sample");
    await app.waitUntil(() => app.count("id:inspector-tabs-sample") === 0);
    expect(rect("agent-status-header").y).toBe(initial.y);
  } finally { app.dispose(); }
});

test("narrow 4-tab macOS right sidebar stays on one 32pt row beside the toggle without wrapping or jumping", async () => {
  const key = "nex.settings.v1";
  const app = await open("../App.tsx", {
    platform: "macos", width: 1120, height: 700,
    storage: {
      [key]: JSON.stringify({
        revision: 9, onboarded: true, askFullDiskAccess: false,
        keymap: "default", animationStyle: "off",
        agentStatusEnabled: true, inspectorVisible: true,
        inspectorTab: "agent-status", inspectorWidth: 268,
      }),
    },
  });
  try {
    await app.waitFor("id:inspector-header", { timeout: 20000 });
    await app.waitFor("id:agent-status-inspector");
    const headerNarrow = app.layout("id:inspector-header")!;
    const tabsNarrow = app.layout("id:inspector-tabs")!;
    const closeNarrow = app.layout("id:agent-status-close")!;
    const paneHeader = app.layout("id:pane-header")!;
    // Single 32pt row aligned with pane header and right toggle — never wrapped to row 2.
    expect(headerNarrow.height).toBe(32);
    expect(headerNarrow.y).toBe(paneHeader.y);
    expect(tabsNarrow.y).toBeLessThan(closeNarrow.y + closeNarrow.height);
    expect(tabsNarrow.x + tabsNarrow.width).toBeLessThanOrEqual(closeNarrow.x);
    const ids = ["git", "files", "agent-quota", "agent-status"] as const;
    expect(tabsNarrow.height).toBe(28);
    const beforeBoxes = ids.map((id) => app.layout(`id:inspector-tabs-${id}`)!);
    for (const box of beforeBoxes) {
      expect(box.clipped).toBe(false);
      expect(box.width).toBe(24);
      expect(box.height).toBe(24);
    }
    // The 28pt hit area extends 2pt beyond the 24pt action rail.
    const groupPill = app.layout("id:agent-status-group")!;
    expect(closeNarrow.width).toBe(28);
    expect(closeNarrow.height).toBe(28);
    expect(closeNarrow.x + closeNarrow.width / 2).toBe(groupPill.x + groupPill.width - 12);
    expect(tabsNarrow.x - headerNarrow.x).toBe(6);
    expect(app.layout("id:agent-status-header")!.y - headerNarrow.y).toBe(36);
    // Uniform icon tabs render zero text labels and never shift when switching tabs.
    expect(app.texts("id:inspector-tabs").join("")).toBe("");
    await app.press("id:inspector-tabs-files");
    await app.waitFor("id:files-inspector");
    expect(app.texts("id:inspector-tabs").join("")).toBe("");
    ids.forEach((id, i) => {
      const after = app.layout(`id:inspector-tabs-${id}`)!;
      expect(after.x).toBe(beforeBoxes[i]!.x);
      expect(after.width).toBe(beforeBoxes[i]!.width);
    });
    expect(app.layout("id:inspector-header")!.height).toBe(32);
    expect(app.layout("id:inspector-header")!.y).toBe(headerNarrow.y);
    const tools = app.layout("id:files-tools")!;
    const refresh = app.layout("id:files-refresh-slot")!;
    expect(tools.y - headerNarrow.y).toBe(36);
    expect(refresh.x + refresh.width / 2).toBe(closeNarrow.x + closeNarrow.width / 2);
  } finally { app.dispose(); }
}, 30000);
