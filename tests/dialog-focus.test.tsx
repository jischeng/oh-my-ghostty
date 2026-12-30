// Don't use app.type after dismissing the alert. It explicitly focuses
// the target and would mask a keyboard handoff to the wrong pane.
import { expect, open, test } from "nsh/test";

for (const interfaceStyle of ["glass", "classic"]) {
  test(`close confirmation isolates typing and restores the draft or terminal (${interfaceStyle})`, async () => {
    const app = await open("../App.tsx", {
      platform: "macos", width: 1000, height: 600,
      storage: { "nex.settings.v1": JSON.stringify({
        revision: 9, onboarded: true, askFullDiskAccess: false, closeConfirm: "always", interfaceStyle,
      }) },
    });
    const editor = "id:quick-input-editor";
    const ask = async () => {
      await app.keyboard.press("cmd+w");
      await app.waitFor("id:confirm-close");
      await app.keyboard.press("x");
    };
    try {
      await app.waitFor("id:pane-terminal", { timeout: 20000 });
      await app.press("id:quick-input-toggle");
      await app.waitFor(editor);
      await app.type(editor, "draft");
      let draft = "draft";
      for (const key of ["escape", "enter", "cancel"]) {
        await ask();
        expect(app.value(editor)).toBe(draft);
        if (key === "cancel") await app.press("id:confirm-keep");
        else {
          // Return still cancels with the destructive button focused.
          if (key === "enter") await app.keyboard.press("tab");
          await app.keyboard.press(key);
        }
        await app.waitUntil(() => !app.shows("id:confirm-close"));
        await app.wait(100);
        await app.keyboard.press("y");
        draft += "y";
        expect(app.value(editor)).toBe(draft);
      }
      await app.press("id:quick-input-close");
      await app.waitUntil(() => !app.shows(editor));
      await app.wait(150);
      await ask();
      await app.press("id:confirm-keep");
      await app.waitUntil(() => !app.shows("id:confirm-close"));
      await app.wait(100);
      for (const ch of "returnfocus") await app.keyboard.press(ch);
      await app.wait(250);
      await app.keyboard.press("cmd+a");
      await app.wait(100);
      await app.keyboard.press("cmd+c");
      await app.waitUntil(() => !!app.clipboard()?.includes("returnfocus"));
      expect(app.clipboard()).not.toContain("xreturnfocus");
    } finally { app.dispose(); }
  }, 35000);
}
