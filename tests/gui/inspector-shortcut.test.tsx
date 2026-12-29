// Verify the choice in the actual Settings window and then use it in
// the main window. No keyboard recorder or per-panel binding is needed.
import { expect, open, test } from "nsh/test";

test("one modifier switches the visible panels by number in the main window", async () => {
  const app = await open("../../App.tsx", {
    width: 1200, height: 760,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default",
    }) },
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    const mac = !app.count("id:window-controls");
    await app.press("id:sidebar-settings");
    await app.waitFor("id:settings-nav-shortcuts");
    await app.press("id:settings-nav-shortcuts");
    await app.waitFor("id:inspector-modifier");
    const win = app.window("settings");
    await app.wait(300);
    await win.screenshot(".nsh/inspector-settings.png");
    await app.press("id:inspector-modifier");
    await app.wait(220);
    await win.screenshot(".nsh/inspector-choices.png");
    await app.press(mac ? "text:Control (⌃)" : "text:Ctrl");
    await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").inspectorModifier === "ctrl");
    await app.type("id:shortcuts-filter", "right sidebar");
    expect(app.count("id:inspector-modifier")).toBe(1);
    expect(app.count("id:chip-view.toggleInspector")).toBe(0);
    expect(app.count("id:chip-view.toggleFiles")).toBe(0);
    await app.wait(180);
    await win.screenshot(".nsh/inspector-filter.png");
    await app.keyboard.press("mod+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.keyboard.press("ctrl+2");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("ctrl+2");
    await app.waitUntil(() => !app.count("id:inspector"));
    await app.keyboard.press("mod+shift+b");
    await app.waitFor("id:files-inspector");
    await app.keyboard.press("mod+shift+b");
    await app.waitUntil(() => !app.count("id:inspector"));
  } finally { app.dispose(); }
}, 45000);
