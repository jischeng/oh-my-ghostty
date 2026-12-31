// Exercise the mounted file tree and the preview together. A viewer-only
// harness cannot catch shortcuts still owned by the filter behind it.
import { expect, open, test } from "nsh/test";

for (const language of ["en", "zh-CN"]) test("a filtered file hands Find and Escape to the preview without losing its filter in " + language, async () => {
  const app = await open("../App.tsx", {
    width: 1160, height: 760,
    storage: { "nex.settings.v1": JSON.stringify({
      language, revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default", inspectorVisible: false,
    }) },
  });
  const filter = "id:files-search-input";
  const search = "id:viewer-find-input";
  const file = "label:File preview.md";
  const matches = (total: number) => {
    const label = app.texts("id:viewer-find-count").join("");
    const unit = language === "zh-CN" ? "个匹配" : total === 1 ? "match" : "matches";
    if (label === total + " " + unit) return true;
    const index = Number(label.split("/")[0]);
    return Number.isInteger(index) && index >= 1 && index <= total && label === index + "/" + total;
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    // NEX_HOME is the test runner's temporary directory.
    await app.type("id:pane-terminal",
      'folder=$(mktemp -d "${NEX_HOME:?}/viewer.XXXXXX") && cd "$folder" && printf "Alpha\\nBeta\\nAlpha\\n" >preview.md');
    await app.keyboard.press("enter");
    const mac = !app.count("id:window-controls");
    const cancelPalette = async () => {
      await app.keyboard.press(mac ? "cmd+shift+p" : "ctrl+shift+p");
      await app.waitFor("id:palette-input");
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:palette-input"));
    };
    // The floating Inspector should not cover the terminal query or its hits.
    await app.setViewport(520, 320);
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press(mac ? "cmd+f" : "ctrl+shift+f");
    await app.waitFor("id:find-input");
    expect(app.shows("id:inspector")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:git-inspector");
    await app.press("id:inspector-tabs-files");
    await app.waitFor(file, { timeout: 10000 });
    await app.press("id:files-action-search");
    await app.type(filter, "previ");
    await app.waitFor("id:files-search-count");
    await cancelPalette();
    for (const key of "ew") await app.keyboard.press(key);
    expect(app.value(filter)).toBe("preview");

    for (let i = 0; i < 2; i++) {
      if (i === 1) await app.setViewport(1160, 760);
      await app.press(file);
      await app.waitFor("id:code-viewer-editor");
      await app.keyboard.press("mod+f");
      await app.waitFor(search);
      // With hardware keys, the test cannot force focus into the right input.
      await app.keyboard.press("a");
      await cancelPalette();
      for (const key of "lpha") await app.keyboard.press(key);
      await app.waitUntil(() => matches(2));
      expect(app.value(search)).toBe("alpha");
      await app.keyboard.press("mod+f");
      for (const key of "beta") await app.keyboard.press(key);
      expect(app.value(search)).toBe("beta");
      await app.waitUntil(() => matches(1));
      expect(app.count("id:find-input")).toBe(0);
      const frame = app.layout("id:extension-editor")!;
      const content = app.layout("id:inspector-content")!;
      expect(frame.y).toBe(content.y);
      expect(frame.width).toBe(content.width);
      expect(app.shows("id:inspector")).toBe(i === 1);
      if (i === 0) {
        // Resizing the same preview must not replace the viewer or its find state.
        await app.setViewport(1160, 760);
        await app.waitFor("id:inspector");
        expect(app.value(search)).toBe("beta");
        expect(app.value(filter)).toBe("preview");
        await app.setViewport(520, 320);
        await app.waitUntil(() => !app.shows("id:inspector"));
        expect(app.value(search)).toBe("beta");
      } else {
        expect(app.value(filter)).toBe("preview");
        expect(frame.x + frame.width).toBeLessThanOrEqual(app.layout("id:inspector")!.x + 1);
      }
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows(search));
      expect(app.count("id:extension-editor")).toBe(1);
      await app.keyboard.press(i === 0 ? "escape" : mac ? "cmd+w" : "ctrl+shift+w");
      await app.waitUntil(() => !app.shows("id:extension-editor"));
      await app.waitFor(filter);
      expect(app.value(filter)).toBe("preview");
      expect(app.count("id:pane-terminal")).toBe(1);
    }

    await app.type(filter, ".");
    expect(app.value(filter)).toBe("preview.");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows(filter));
    expect(app.shows("id:files-action-search")).toBe(true);
  } finally { app.dispose(); }
}, 40000);
