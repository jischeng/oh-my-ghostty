import { expect, open, test } from "nsh/test";

for (const [width, colorScheme] of [[880, "dark"], [360, "light"]] as const) {
  test("native Markdown, " + colorScheme + " at " + width, async () => {
    const app = await open("../../tests/markdown-preview.harness.tsx", {
      width, height: 740, platform: "linux", colorScheme,
      storage: { "nex.settings.v1": JSON.stringify({
        onboarded: true, colorScheme, interfaceStyle: "classic", animationStyle: "off", revision: 9,
      }) },
      network: {
        "GET https://images.invalid/test.png": { error: "blocked" },
        "GET https://images.invalid/hidden.png": { error: "blocked" },
      },
    });
    try {
      await app.waitFor("id:doc-markdown-toggle");
      await app.screenshot(".nsh/source-" + colorScheme + ".png");
      await app.press("id:doc-markdown-toggle");
      await app.waitFor("id:doc-markdown");
      await app.wait(250);
      const bytes = await app.screenshot(".nsh/preview-" + colorScheme + ".png");
      expect(bytes.length).toBeGreaterThan(4000);
      expect(app.requests()).toHaveLength(0);
      await app.press("id:doc-markdown-toggle");
      await app.waitFor("id:doc-editor");
    } finally { app.dispose(); }
  }, 30000);
}
