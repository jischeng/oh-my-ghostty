// Exercise the mounted file tree and the preview together. A viewer-only
// harness cannot catch shortcuts still owned by the filter behind it.
import { expect, open, test } from "nsh/test";

test("a filtered file hands Find and Escape to the preview without losing its filter", async () => {
  const app = await open("../App.tsx", {
    width: 1160, height: 760,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default", inspectorVisible: false,
    }) },
  });
  const filter = "id:files-search-input";
  const search = "id:viewer-find-input";
  const file = "label:File preview.md";
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    // NEX_HOME is the test runner's temporary directory.
    await app.type("id:pane-terminal",
      'folder=$(mktemp -d "${NEX_HOME:?}/viewer.XXXXXX") && cd "$folder" && printf "Alpha\\nBeta\\nAlpha\\n" >preview.md');
    await app.keyboard.press("enter");
    await app.press("id:git-toggle");
    await app.press("id:inspector-tabs-files");
    await app.waitFor(file, { timeout: 10000 });
    await app.type(filter, "preview");
    await app.waitFor("id:files-search-count");

    for (let i = 0; i < 2; i++) {
      await app.press(file);
      await app.waitFor("id:code-viewer-editor");
      await app.keyboard.press("mod+f");
      await app.waitFor(search);
      // With hardware keys, the test cannot force focus into the right input.
      for (const key of "alpha") await app.keyboard.press(key);
      await app.waitUntil(() => /^(2 matches|[12]\/2)$/.test(app.texts("id:viewer-find-count").join("")));
      expect(app.value(search)).toBe("alpha");
      await app.keyboard.press("mod+f");
      for (const key of "beta") await app.keyboard.press(key);
      expect(app.value(search)).toBe("beta");
      await app.waitUntil(() => /^(1 match|1\/1)$/.test(app.texts("id:viewer-find-count").join("")));
      expect(app.count("id:find-input")).toBe(0);
      expect(app.value(filter)).toBe("preview");
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows(search));
      expect(app.count("id:extension-editor")).toBe(1);
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:extension-editor"));
      expect(app.value(filter)).toBe("preview");
      expect(app.count("id:pane-terminal")).toBe(1);
    }

    await app.type(filter, ".");
    expect(app.value(filter)).toBe("preview.");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.value(filter) === "");
  } finally { app.dispose(); }
}, 40000);
