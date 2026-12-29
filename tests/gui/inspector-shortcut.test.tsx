// The headless keymap fires commands. Exercise the actual key recorder
// and its propagation to the main window in a real GTK process instead.
//   omg-dev test-gui tests/gui/inspector-shortcut.test.tsx
import { expect, open, test } from "nsh/test";

test("recording Control and Shift in Right Sidebar rebinds the window toggle", async () => {
  const app = await open("../../App.tsx", {
    width: 1200, height: 760,
    storage: { "nex.settings.v1": JSON.stringify({
      revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default",
    }) },
  });
  try {
    await app.waitFor("id:pane-terminal");
    await app.press("id:sidebar-settings");
    await app.waitFor("id:settings-nav-interface");
    await app.press("id:settings-nav-interface");
    await app.press("text:Right sidebar");
    const chip = "id:chip-view.toggleInspector";
    await app.waitFor(chip);
    await app.press(chip);
    await app.waitFor("text:Type Shortcut…");
    await app.wait(300); // Let the desktop move focus to the recording field.
    await app.keyboard.press("ctrl+shift+9");
    await app.waitFor(chip);
    expect(app.texts(chip).join("")).toContain("Ctrl+Shift+9");
    await app.keyboard.press("ctrl+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await app.keyboard.press("ctrl+shift+9");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("ctrl+shift+9");
    await app.waitUntil(() => !app.count("id:inspector"));
  } finally { app.dispose(); }
}, 45000);
