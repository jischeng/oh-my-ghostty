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
    expect(rect("files-search-bar").x).toBe(rect("files-local-host").x);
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
