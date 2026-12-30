// Native GTK and AppKit acceptance without touching a real file or login.
import { expect, open, test, type App } from "nsh/test";

function tabOrder(app: App) {
  return (["git", "files", "agent-quota"] as const)
    .slice()
    .sort((a, b) => app.layout(`id:inspector-tabs-${a}`)!.x - app.layout(`id:inspector-tabs-${b}`)!.x)
    .join(",");
}

for (const mode of ["light", "dark"] as const) {
  test(`Files shares the Inspector header and a stable filter field in ${mode} appearance`, async () => {
    const app = await open("../inspector.harness.tsx", {
      width: 348, height: 510, colorScheme: mode,
      storage: { "nex.settings.v1": JSON.stringify({
        revision: 9, onboarded: true, colorScheme: mode, interfaceStyle: "classic", animationStyle: "off",
      }) },
    });
    try {
      await app.waitFor("id:git-file-0");
      const refresh = app.layout("id:git-refresh-slot")!;
      await app.press("id:inspector-tabs-files");
      await app.waitFor("label:File 界面测试.tsx");
      expect(app.layout("id:files-refresh-slot")!.x).toBe(refresh.x);
      expect(app.layout("id:files-refresh-slot")!.y).toBe(refresh.y);
      await app.setViewport(220, 510);
      await app.wait(200);
      const input = "id:files-search-input";
      const before = app.layout("id:files-tree-container")!;
      const header = app.layout("id:inspector-header")!;
      const first = app.layout("id:files-row-0")!;
      const capsule = app.layout("id:inspector-tabs")!;
      const toggle = app.layout("id:files-close")!;
      const action = app.layout("id:files-refresh-slot")!;
      expect(first.y - header.y).toBe(74);
      expect(capsule.x + 14).toBe(first.x + 8 + 8);
      expect(toggle.x + toggle.width / 2).toBe(action.x + action.width / 2);
      expect(app.count(input)).toBe(0);
      const tools = app.layout("id:files-tools")!;
      expect(app.layout("id:files-refresh-slot")?.clipped).toBe(false);
      await app.hover("id:files-tree-container");
      await app.screenshot(`.nsh/inspector-rest-${mode}.png`);
      await app.press("id:files-action-search");
      await app.waitFor(input);
      expect(app.layout("id:files-search-bar")!.width).toBe(tools.width);
      expect(app.layout("id:files-search-bar")!.y).toBe(tools.y);
      expect(tools.y - header.y).toBe(36);
      expect(app.layout("id:files-row-0")!.y).toBe(first.y);
      expect(app.layout("id:files-tree-container")!.y).toBe(before.y);
      const width = app.layout(input)!.width;
      await app.keyboard.press("t");
      expect(app.value(input)).toBe("t");
      expect(app.layout("id:files-tree-container")!.y).toBe(before.y);
      await app.waitFor("id:files-search-count");
      expect(app.layout(input)!.width).toBe(width);
      for (const id of ["inspector-tabs-git", "inspector-tabs-files", "inspector-tabs-agent-quota",
        "files-close", "files-search-input", "files-search-next", "files-search-clear", "files-search-locate"]) {
        expect(app.layout("id:" + id)?.clipped).toBe(false);
      }
      await app.hover("id:files-tree-container");
      await app.wait(180);
      const png = await app.screenshot(`.nsh/inspector-files-${mode}.png`);
      expect(png.length).toBeGreaterThan(1024);
      await app.press("id:files-search-clear");
      await app.waitFor("label:File README.md");
      await app.press("id:files-search-close");
      await app.waitFor("id:files-action-search");
      expect(app.layout("id:files-tree-container")!.y).toBe(before.y);
      await app.press("id:files-close");
      await app.waitUntil(() => !app.shows("id:files-inspector"));
    } finally { app.dispose(); }
  });
}

test("the panel capsule previews reordering without selecting the dragged tab", async () => {
  const app = await open("../inspector.harness.tsx", {
    width: 348, height: 520, colorScheme: "dark",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, colorScheme: "dark", interfaceStyle: "classic", animationStyle: "snappy",
    }) },
  });
  try {
    await app.waitFor("id:git-file-0");
    await app.press("id:inspector-tabs-files");
    await app.waitFor("id:files-action-search");
    await app.wait(360);
    await app.screenshot(".nsh/inspector-wide.png");
    // The runner can report a different OS from the native app. GTK can
    // pause a drag for inspection, while AppKit only supports a full drag.
    if (app.shows("id:inspector-stage-linux")) {
      await app.dragAndHold("id:inspector-tabs-git", "id:inspector-tabs-agent-quota");
      await app.waitFor("id:inspector-drop-line");
      await app.wait(280);
      const preview = await app.screenshot(".nsh/inspector-drag.png");
      expect(preview.length).toBeGreaterThan(1024);
      await app.drop();
    } else {
      await app.drag("id:inspector-tabs-git", "id:inspector-tabs-agent-quota");
    }
    await app.waitUntil(() => tabOrder(app) === "files,agent-quota,git");
    expect(app.accessibility("id:inspector-tabs-files")?.selected).toBe(true);
    await app.wait(340);
    await app.hover("id:files-tree-container");
    const selected = app.viewStyle("id:inspector-tabs-files")!;
    expect(selected.effectiveOpacity).toBe(1);
    expect(selected.backgroundColor).toBeDefined();
    expect(selected.backgroundColor).not.toBe(app.viewStyle("id:inspector-tabs-git")!.backgroundColor);
    await app.screenshot(".nsh/inspector-dropped.png");
    await app.press("id:files-action-search");
    await app.keyboard.press("r");
    await app.waitFor("id:files-search-count");
    await app.drag("id:inspector-tabs-files", "id:inspector-tabs-agent-quota");
    await app.waitUntil(() => tabOrder(app) === "agent-quota,files,git");
    expect(app.value("id:files-search-input")).toBe("r");
    await app.wait(340);
    expect(app.viewStyle("id:inspector-tabs-files")!.backgroundColor).toBe(selected.backgroundColor);
    await app.screenshot(".nsh/inspector-search.png");
  } finally { app.dispose(); }
});

test("glass retains uniform icon tabs and the tree position in the compact toolbar", async () => {
  const app = await open("../inspector.harness.tsx", {
    width: 300, height: 460, colorScheme: "dark",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, colorScheme: "dark", interfaceStyle: "glass", animationStyle: "natural",
    }) },
  });
  try {
    await app.waitFor("id:git-file-0");
    await app.press("id:inspector-tabs-files");
    await app.waitFor("id:files-action-search");
    await app.wait(420);
    expect(app.viewStyle("id:inspector-tabs-files")?.backgroundColor).toBeDefined();
    await app.screenshot(".nsh/inspector-glass.png");
    const y = app.layout("id:files-tree-container")!.y;
    await app.press("id:files-action-search");
    await app.keyboard.press("r");
    await app.waitFor("id:files-search-count");
    await app.keyboard.press("escape");
    await app.waitFor("id:files-action-search");
    expect(app.layout("id:files-tree-container")!.y).toBe(y);
    expect(tabOrder(app)).toBe("git,files,agent-quota");
    expect(app.layout("id:inspector-tabs-agent-quota")!.clipped).toBe(false);
  } finally { app.dispose(); }
});
