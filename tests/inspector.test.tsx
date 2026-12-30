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
    expect(rect("files-tools").x).toBe(rect("files-local-host").x);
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
