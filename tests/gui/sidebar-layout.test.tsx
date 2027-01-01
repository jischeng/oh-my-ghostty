// AppKit / GTK acceptance with local fixtures and an isolated terminal.
import { expect, open, test } from "nsh/test";

test("Inbox menu keeps navigation keys out of the terminal for pointer and keyboard users", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos", width: 520, height: 320,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 10, onboarded: true, askFullDiskAccess: false,
      toolbarLayout: "left", sidebarWidth: 180, sidebarVisible: true,
    }) },
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.waitFor("id:sidebar-list");
    await app.keyboard.press(app.count("id:window-controls") ? "ctrl+shift+." : "cmd+.");
    await app.waitFor("id:inbox-sort-toggle");
    await app.press("id:inbox-group-host");
    await app.waitFor("id:inbox-section-host-local");
    await app.press("id:inbox-group-host");
    await app.waitUntil(() => app.accessibility("id:inbox-group-host")?.pressed === "false");
    await app.press("id:inbox-sort-toggle");
    await app.waitFor("id:inbox-sort-group");
    await app.keyboard.press("home");
    await app.keyboard.press("down");
    await app.keyboard.press("down");
    await app.keyboard.press("space");
    await app.waitUntil(() => app.accessibility("id:inbox-sort-group")?.checked === "true");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.accessibility("id:inbox-sort-host")?.checked === "true");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:inbox-sort-group"));
    await app.keyboard.press("/");
    await app.waitFor("id:inbox-filter");
    await app.keyboard.press("escape");
    await app.waitFor("id:inbox-sort-toggle");
    // Escape from a keyboard-opened menu returns to the trigger, even with
    // a live terminal waiting for focus behind the sidebar.
    await app.keyboard.press("tab");
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitFor("id:inbox-sort-updated");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:inbox-sort-updated"));
    await app.keyboard.press("enter");
    // Choosing Filter replaces the menu trigger while a menu item has focus.
    await app.waitFor("id:inbox-sort-filter");
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitFor("id:inbox-filter");
    await app.keyboard.press("escape");
    await app.waitFor("id:inbox-sort-toggle");
    await app.drag("id:pane-terminal", { x: 0, y: 0 });
    await app.keyboard.press("/");
    expect(app.count("id:inbox-filter")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

for (const mode of ["dark", "light"] as const) {
  const options = {
    colorScheme: mode,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 10, onboarded: true, animationStyle: "off", interfaceStyle: "classic", colorScheme: mode,
    }) },
  };
  test("Inbox header fits the drag range and filtering stays in place in " + mode, async () => {
    const app = await open("../inbox.harness.tsx", { ...options, width: 680, height: 520 });
    try {
      await app.waitFor("id:inbox-row-11");
      const rect = (id: string) => app.layout("id:inbox-" + id)!;
      const top = rect("section-attention").y;
      await app.hover("id:btn-empty");
      await app.screenshot(`.nsh/sidebar-${mode}-inbox.png`);
      await app.keyboard.press("down");
      expect(app.accessibility("id:inbox-row-11")?.selected).toBe(true);
      expect(app.accessibility("id:inbox-row-12")?.selected).toBe(false);
      await app.screenshot(`.nsh/sidebar-${mode}-cursor.png`);
      await app.keyboard.press("/");
      await app.waitFor("id:inbox-filter");
      expect(rect("section-attention").y).toBe(top);
      await app.screenshot(`.nsh/sidebar-${mode}-filter.png`);
      await app.keyboard.press("escape");
      await app.waitFor("id:inbox-sort-toggle");
      for (const width of [180, 209, 210, 220, 230, 240, 241, 260, 348]) {
        await app.press("id:width-" + width);
        await app.waitUntil(() => rect("header").width === width);
        let right = 0;
        for (const name of ["group-group", "group-host", "sort-toggle"]) {
          const button = rect(name);
          expect(button.clipped).toBe(false);
          expect(button.x).toBeGreaterThanOrEqual(right);
          right = button.x + button.width;
        }
        expect(right).toBeLessThanOrEqual(width - 7);
        expect(rect("group").height).toBe(24);
        expect(app.count("id:inbox-group-status")).toBe(0);
        expect(rect("group-group").height).toBe(20);
        expect(rect("group-host").height).toBe(20);
        expect(rect("sort-toggle").width).toBe(24);
        expect(app.texts("id:inbox-sort-toggle")).toEqual([""]);
        expect(rect("section-attention").y).toBe(top);
        if (width === 210 || width === 241) await app.screenshot(`.nsh/sidebar-${mode}-${width}.png`);
      }
    } finally { app.dispose(); }
  }, 60000);

  test("Inbox combines groups and keeps the sort menu anchored in " + mode, async () => {
    const app = await open("../inbox.harness.tsx", { ...options, width: 680, height: 520 });
    try {
      const rect = (id: string) => app.layout("id:inbox-" + id)!;
      await app.waitFor("id:inbox-row-11");
      await app.press("id:inbox-group-group");
      await app.waitFor("id:inbox-section-group-0");
      await app.press("id:inbox-group-host");
      await app.waitFor("id:inbox-section-host-local");
      expect(app.accessibility("id:inbox-group-group")?.pressed).toBe("false");
      await app.press("id:inbox-group-host");
      await app.waitFor("id:inbox-section-done");
      await app.press("id:inbox-sort-toggle");
      await app.waitFor("id:inbox-sort-group");
      await app.press("id:inbox-sort-group");
      await app.press("id:inbox-sort-host");
      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count("id:inbox-sort-group") === 0);
      expect(app.texts("id:harness-state")[0]).toContain("groupBy=status,group,host");
      await app.hover("id:btn-empty");
      expect(app.count("id:inbox-row-11")).toBe(1);
      expect(app.count("id:inbox-section-done")).toBe(1);
      await app.screenshot(`.nsh/sidebar-${mode}-combined.png`);
      for (const width of [260, 180]) {
        await app.press("id:width-" + width);
        await app.waitUntil(() => rect("header").width === width);
        await app.press("id:inbox-sort-toggle");
        await app.waitFor("id:inbox-sort-created");
        const row = rect("sort-created");
        const trigger = rect("sort-toggle");
        expect(row.clipped).toBe(false);
        expect(row.x).toBeGreaterThanOrEqual(8);
        expect(row.x + row.width).toBeLessThanOrEqual(width);
        expect(rect("sort-updated").y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
        await app.screenshot(`.nsh/sidebar-${mode}-sort-${width}.png`);
        await app.keyboard.press("escape");
        await app.waitUntil(() => app.count("id:inbox-sort-created") === 0);
        expect(app.shows("id:inbox-sidebar")).toBe(true);
      }
      await app.press("id:inbox-sort-toggle");
      await app.waitFor("id:inbox-sort-created");
      await app.keyboard.press("home");
      await app.keyboard.press("down");
      await app.keyboard.press("enter");
      await app.waitUntil(() => app.texts("id:harness-state")[0]?.includes("sortBy=created"));
      expect(app.texts("id:harness-state")[0]).toContain("focused=2 jumped= ");
      await app.press("id:inbox-sort-toggle");
      await app.waitFor("id:inbox-sort-filter");
      await app.press("id:inbox-sort-filter");
      await app.waitFor("id:inbox-filter");
      await app.keyboard.press("escape");
      await app.waitFor("id:inbox-sort-toggle");
      expect(app.texts("id:harness-state")[0]).toContain("sortBy=created");
    } finally { app.dispose(); }
  }, 60000);

  test("Git keeps the remote host readable beside the view picker in " + mode, async () => {
    const app = await open("../GitInspectorHarness.tsx", { ...options, width: 270, height: 350 });
    try {
      await app.waitFor("id:git-file-0");
      await app.press("id:remote");
      await app.waitFor("text:cloud-main");
      await app.waitFor("id:git-tabs-menu");
      for (const width of [270, 260, 220, 289, 290, 348]) {
        await app.setViewport(width, 350);
        await app.waitUntil(() => app.layout("id:git-target")?.width === width);
        await app.waitFor(width < 320 ? "id:git-tabs-menu" : "id:git-tabs");
        const host = app.layout("id:git-host")!;
        const branch = app.layout("id:git-branch")!;
        expect(host.clipped || branch.clipped).toBe(false);
        expect(host.width).toBeGreaterThan(37);
        if (width >= 260) expect(branch.width).toBeGreaterThan(63);
        expect(host.x).toBeGreaterThanOrEqual(branch.x + branch.width);
        if ([270, 220, 348].includes(width)) await app.screenshot(`.nsh/sidebar-${mode}-git-${width}.png`);
      }
    } finally { app.dispose(); }
  }, 60000);

  test("Files preserves selection when the terminal regains focus in " + mode, async () => {
    const app = await open("../files-inspector.harness.tsx", { ...options, width: 822, height: 662 });
    try {
      await app.waitFor("label:Folder src");
      await app.press("id:btn-width-310");
      await app.press("label:Folder src");
      await app.waitFor("label:Folder nested");
      await app.type("id:external-terminal-input", "x");
      await app.hover("label:Folder docs");
      await app.wait(600);
      expect(app.accessibility("label:Folder src")?.selected).toBe(true);
      expect(app.accessibility("label:Folder docs")?.selected).toBe(false);
      expect(app.viewStyle("label:Folder src")!.backgroundColor)
        .not.toBe(app.viewStyle("label:Folder docs")!.backgroundColor);
      await app.screenshot(`.nsh/sidebar-${mode}-files.png`);
    } finally { app.dispose(); }
  }, 40000);
}
