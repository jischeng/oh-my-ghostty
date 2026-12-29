import { expect, open, test } from "nsh/test";

function harness(width: number, colorScheme: "dark" | "light") {
  return open("./markdown-preview.harness.tsx", {
    width, height: 740, platform: "linux", colorScheme,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, colorScheme, interfaceStyle: "classic", animationStyle: "off", revision: 9,
    }) },
    network: {
      "GET https://images.invalid/test.png": { error: "blocked" },
      "GET https://images.invalid/hidden.png": { error: "blocked" },
    },
  });
}

test("renders an already loaded remote Markdown document offline, then returns to the source line", async () => {
  const app = await harness(880, "dark");
  try {
    await app.waitFor("id:doc-editor");
    await app.waitFor("id:doc-markdown-toggle");
    expect(app.texts("id:doc-status-cursor").join("")).toContain("Ln 4");
    await app.press("id:doc-markdown-toggle");
    await app.waitFor("id:doc-markdown");
    const content = app.texts("id:doc-markdown").join(" ");
    expect(content).toContain("Release notes");
    expect(content).toContain("git diff --cached");
    expect(content).not.toContain("# Release notes");
    expect(content).not.toContain("file:///missing.png");
    expect(app.requests()).toHaveLength(0);
    expect(app.texts("id:reads").join("")).toBe("1");
    await app.keyboard.press("ctrl+shift+m");
    await app.waitFor("id:doc-editor");
    expect(app.texts("id:doc-status-cursor").join("")).toContain("Ln 4");
    await app.keyboard.press("ctrl+shift+m");
    await app.waitFor("id:doc-markdown");
    await app.keyboard.press("ctrl+f");
    await app.waitFor("id:viewer-find-input");
    expect(app.shows("id:doc-editor")).toBe(true);
    await app.type("id:viewer-find-input", "Verification");
    await app.waitUntil(() => /^(?:1 match|(?:\d+|–)\/1)$/.test(app.texts("id:viewer-find-count").join("")));
    expect(app.texts("id:reads").join("")).toBe("1");
  } finally { app.dispose(); }
}, 30000);

test("narrow window keeps the source switch available, and replacing the target never keeps a stale preview", async () => {
  const app = await harness(360, "light");
  try {
    await app.waitFor("id:doc-markdown-toggle");
    await app.press("id:doc-markdown-toggle");
    await app.waitFor("id:doc-markdown");
    expect(app.texts("id:doc-markdown-toggle").join("")).toContain("Source");
    expect(app.layout("id:doc-markdown-toggle")!.width).toBeGreaterThan(28);
    await app.press("id:open-3");
    await app.waitFor("id:doc-stale");
    expect(app.count("id:doc-markdown")).toBe(0);
    for (const index of [1, 2, 4]) {
      await app.press("id:open-" + index);
      await app.waitFor("id:doc-editor");
      expect(app.count("id:doc-markdown-toggle")).toBe(0);
    }
    expect(app.requests()).toHaveLength(0);
  } finally { app.dispose(); }
}, 30000);
