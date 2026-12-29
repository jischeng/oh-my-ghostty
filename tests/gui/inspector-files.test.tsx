// Native GTK and AppKit acceptance without touching a real file or login.
import { expect, open, test } from "nsh/test";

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
      const width = app.layout(input)!.width;
      await app.type(input, "t");
      await app.waitFor("id:files-search-count");
      expect(app.layout(input)!.width).toBe(width);
      for (const id of ["inspector-tabs-git", "inspector-tabs-files", "inspector-tabs-agent-quota",
        "files-close", "files-refresh-slot", "files-search-next", "files-search-clear", "files-search-locate"]) {
        expect(app.layout("id:" + id)?.clipped).toBe(false);
      }
      await app.wait(180);
      const png = await app.screenshot(`.nsh/inspector-files-${mode}.png`);
      expect(png.length).toBeGreaterThan(1024);
      await app.press("id:files-search-clear");
      await app.waitFor("label:File README.md");
      await app.press("id:files-close");
      await app.waitUntil(() => !app.shows("id:files-inspector"));
    } finally { app.dispose(); }
  });
}
