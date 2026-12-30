import { expect, open, test } from "nsh/test";

test("Git, Files and Quota share one header, fixed action slots and a keyboard tab list", async () => {
  const app = await open("./inspector.harness.tsx", { platform: "macos", width: 220, height: 540 });
  try {
    const rect = (id: string) => app.layout("id:" + id)!;
    const visible = (id: string) => app.layout("id:" + id)?.clipped === false;
    await app.waitFor("id:git-file-0");
    const x = rect("git-close").x;
    const refresh = rect("git-refresh-slot");
    for (const tab of ["git", "files", "agent-quota"]) expect(visible("inspector-tabs-" + tab)).toBe(true);
    expect(x).toBe(refresh.x);
    await app.keyboard.press("tab");
    await app.keyboard.press("right");
    await app.waitFor("label:File 界面测试.tsx");
    expect(app.count("id:files-action-close")).toBe(0);
    expect(app.count("id:git-inspector")).toBe(0);
    expect(rect("files-close").x).toBe(x);
    expect(rect("files-refresh-slot").x).toBe(refresh.x);
    expect(rect("files-refresh-slot").y).toBe(refresh.y);
    expect(app.count("id:files-local-host")).toBe(0);
    expect(rect("files-tools").height).toBe(32);
    expect(app.count("id:files-search-input")).toBe(0);
    await app.keyboard.press("right");
    await app.waitFor("id:quota-inspector-view");
    expect(app.accessibility("id:inspector-tabs-agent-quota")?.selected).toBe(true);
    expect(app.count("id:files-inspector")).toBe(0);
    expect(rect("agent-quota-close").x).toBe(x);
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
    const order = () => app.texts("id:inspector-tabs").join("");
    await app.keyboard.press("tab");
    await app.keyboard.press("right");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("ctrl+shift+left");
    await app.waitUntil(() => order() === "FilesGitQuota");
    expect(app.accessibility("id:inspector-tabs-files")?.selected).toBe(true);
    await app.keyboard.press("ctrl+shift+right");
    await app.waitUntil(() => order() === "GitFilesQuota");
    await app.dragAndHold("id:inspector-tabs-files", "id:inspector-tabs-agent-quota", { hold: 100 });
    await app.waitFor("id:inspector-drop-line");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:inspector-drop-line"));
    await app.drop();
    expect(order()).toBe("GitFilesQuota");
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
    for (const id of ["git", "files", "agent-quota", "agent-status"]) {
      expect(app.layout(`id:inspector-tabs-${id}`)?.clipped).toBe(false);
    }
    // Active tab keeps its label while inactive tabs collapse to compact icons.
    expect(app.texts("id:inspector-tabs")).toEqual(["Agents"]);
    // Switching tabs expands the newly active tab cleanly without changing header height.
    await app.press("id:inspector-tabs-files");
    await app.waitFor("id:files-inspector");
    expect(app.texts("id:inspector-tabs")).toEqual(["Files"]);
    expect(app.layout("id:inspector-header")!.height).toBe(32);
    expect(app.layout("id:inspector-header")!.y).toBe(headerNarrow.y);
  } finally { app.dispose(); }
}, 30000);
