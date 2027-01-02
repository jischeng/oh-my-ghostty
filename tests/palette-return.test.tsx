import { expect, open, test } from "nsh/test";

test("Escape dismisses direct Rename and returns to the chosen result for a nested Rename", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1080, height: 620,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 9, onboarded: true, askFullDiskAccess: false, animationStyle: "off", keymap: "default",
      shortcuts: { "tab.rename": "ctrl+alt+r" },
    }) },
  });
  const input = "id:palette-input";
  const tab = "id:sidebar-tab-0";
  const rename = "id:palette-row-tab.rename";
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.waitUntil(() => {
      const name = app.accessibility(tab)?.name;
      return !!name && !name.startsWith("nsh-");
    }, { timeout: 10000 });
    const initial = app.accessibility(tab)!.name;
    // The shortcut uses the same direct entry as a double click on the tab.
    await app.keyboard.press("ctrl+alt+r");
    await app.waitFor("id:palette-row-restore");
    await app.type(input, "discard");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows(input));
    expect(app.accessibility(tab)!.name).toBe(initial);

    await app.press("id:toolbar-palette");
    await app.waitFor(input);
    await app.type(input, "rename");
    await app.waitFor(rename);
    await app.press(rename);
    await app.waitFor("id:palette-row-restore");
    await app.type(input, "discard");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.value(input) === "rename");
    expect(app.accessibility(rename)?.selected).toBe(true);
    await app.keyboard.press("enter");
    await app.waitFor("id:palette-row-restore");
    expect(app.value(input)).toBe("");
    await app.keyboard.press("escape");
    await app.waitFor(rename);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows(input));
    expect(app.accessibility(tab)!.name).toBe(initial);
  } finally { app.dispose(); }
}, 32000);
