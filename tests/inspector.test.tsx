import { expect, open, test } from "nsh/test";

test("Git, Files and Quota share one header, fixed action slots and a keyboard tab list", async () => {
  const app = await open("./inspector.harness.tsx", { platform: "macos", width: 220, height: 540 });
  try {
    const rect = (id: string) => app.layout("id:" + id)!;
    await app.waitFor("id:git-file-0");
    const close = rect("git-close");
    const refresh = rect("git-refresh-slot");
    for (const tab of ["git", "files", "agent-quota"]) {
      const box = rect("inspector-tabs-" + tab);
      expect(box.clipped).toBe(false);
      expect(box.width).toBe(28);
      expect(box.height).toBe(28);
    }
    expect(close.x + close.width).toBe(refresh.x + refresh.width);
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
    const beforeBoxes = ids.map((id) => app.layout(`id:inspector-tabs-${id}`)!);
    for (const box of beforeBoxes) {
      expect(box.clipped).toBe(false);
      expect(box.width).toBe(28);
      expect(box.height).toBe(28);
    }
    // Right toggle shares the exact 28×28 geometry and 12px right rail with Row 2.
    const groupPill = app.layout("id:agent-status-group")!;
    expect(closeNarrow.width).toBe(28);
    expect(closeNarrow.height).toBe(28);
    expect(closeNarrow.x + closeNarrow.width).toBe(groupPill.x + groupPill.width);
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
  } finally { app.dispose(); }
}, 30000);
