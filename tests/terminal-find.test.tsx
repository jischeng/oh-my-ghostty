// Keep the real terminal, its search index and native focus in the loop.
import { expect, open, test } from "nsh/test";

test("Find fits a narrow split, preserves the active match and releases the keyboard on a tab switch", async () => {
  const app = await open("../App.tsx", {
    width: 520, height: 320, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default",
      sidebarVisible: true, animationStyle: "off",
    }) },
  });
  const term = "id:pane-terminal";
  const input = "id:find-input";
  const count = () => app.texts("id:find-count").join("");
  try {
    await app.waitFor(term, { timeout: 20000 });
    // The test runner's platform can differ from the actual app's.
    const prefix = app.count("id:window-controls") ? "ctrl+shift+" : "cmd+";
    const key = (letter: string) => prefix + letter;
    await app.keyboard.press(key("d"));
    await app.waitUntil(() => app.count(term) === 2);
    const right = term + " >> nth=1";
    // The typed command contains no literal match.
    await app.type(right, "printf 'v%s\\nv%s\\n' ine ine");
    await app.keyboard.press("enter");
    const pane = app.layout(right)!;
    await app.keyboard.press(key("f"));
    await app.waitFor(input);
    const width = app.layout(input)!.width;
    await app.type(input, "vine");
    await app.waitUntil(() => count() === "2/2");
    expect(app.layout(input)!.width).toBe(width);
    expect(width).toBeGreaterThan(64);
    expect(app.layout(right)!.width).toBe(pane.width);
    expect(app.layout(right)!.height).toBe(pane.height);
    for (const name of ["find-bar", "find-input", "find-next", "find-previous", "find-close", "find-count"]) {
      const r = app.layout("id:" + name)!;
      expect(r.clipped).toBe(false);
      expect(r.x).toBeGreaterThanOrEqual(pane.x - 1);
      expect(r.x + r.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
    }
    await app.press("id:find-previous");
    await app.waitUntil(() => count() === "1/2");
    await app.keyboard.press(key("f"));
    expect(count()).toBe("1/2");
    for (const ch of "zxqv") await app.keyboard.press(ch);
    expect(app.value(input)).toBe("zxqv");
    await app.waitUntil(() => count() === "No results");
    expect(app.enabled("id:find-next")).toBe(false);
    await app.press("id:find-clear");
    await app.keyboard.press("v");
    expect(app.value(input)).toBe("v");
    await app.setViewport(1200, 720);
    await app.waitUntil(() => app.layout(input)!.width > width);
    expect(app.value(input)).toBe("v");
    await app.keyboard.press(key("t"));
    await app.waitUntil(() => app.count(term) === 1);
    expect(app.count("id:find-bar")).toBe(0);
    await app.wait(200);
    for (const ch of "termfocus") await app.keyboard.press(ch);
    await app.wait(200);
    await app.keyboard.press(key("a"));
    await app.wait(100);
    await app.keyboard.press(key("c"));
    await app.waitUntil(() => !!app.clipboard()?.includes("termfocus"));
    await app.keyboard.press("ctrl+shift+tab");
    await app.waitUntil(() => app.count(term) === 2);
    expect(app.count("id:find-bar")).toBe(0);
  } finally { app.dispose(); }
}, 40000);
