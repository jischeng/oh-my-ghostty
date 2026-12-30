// AppKit / GTK acceptance. All data comes from the local fixtures.
import { expect, open, test } from "nsh/test";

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
        const small = app.count("id:inbox-group-menu") > 0;
        const group = rect(small ? "group-menu" : "group-switch");
        const button = rect("sort-toggle");
        expect(group.x + group.width).toBeLessThanOrEqual(button.x);
        expect(button.x + button.width).toBeLessThanOrEqual(width - 9);
        expect(rect("sort-label").clipped).toBe(false);
        expect(rect("section-attention").y).toBe(top);
        if (width === 210 || width === 241) await app.screenshot(`.nsh/sidebar-${mode}-${width}.png`);
      }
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
