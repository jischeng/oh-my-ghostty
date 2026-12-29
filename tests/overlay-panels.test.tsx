// The actual PTY, native search inputs and keyed lists share a window.
// Exercise focus with raw key presses so app.type cannot mask a leak.
import { expect, open, test, type App } from "nsh/test";

const term = "id:pane-terminal";
const qi = "id:quick-input-editor";
const prefs = {
  "nex.settings.v1": JSON.stringify({
    revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default",
    sidebarVisible: true, animationStyle: "off",
  }),
};

async function workspace() {
  const app = await open("../App.tsx", { platform: "macos", width: 1024, height: 600, storage: prefs });
  await app.waitFor(term, { timeout: 20000 });
  return app;
}

const mac = (app: App) => !app.count("id:window-controls");

test("cancelling Activity, the switcher, the palette or Find resumes the same draft", async () => {
  const app = await workspace();
  const press = (key: string) => app.keyboard.press(key);
  try {
    await app.press("id:quick-input-toggle");
    await app.waitFor(qi);
    await app.type(qi, "draft");
    await app.press("id:quick-input-pin");
    let draft = "draft";
    for (const [shortcut, field, letter] of [
      [mac(app) ? "cmd+." : "ctrl+shift+.", "activity-filter", "a"],
      [mac(app) ? "cmd+k" : "ctrl+shift+k", "switcher-input", "b"],
      [mac(app) ? "cmd+shift+p" : "ctrl+shift+p", "palette-input", "c"],
      [mac(app) ? "cmd+f" : "ctrl+shift+f", "find-input", "d"],
    ]) {
      const input = "id:" + field;
      await press(shortcut);
      await app.waitFor(input);
      await press("q");
      expect(app.value(input)).toBe("q");
      await app.press(field === "find-input" ? "id:find-clear" : input + "-clear");
      await press("v");
      expect(app.value(input)).toBe("v");
      expect(app.value(qi)).toBe(draft);
      await press("escape");
      await app.waitUntil(() => !app.shows(input));
      await app.wait(100);
      await press(letter);
      draft += letter;
      expect(app.value(qi)).toBe(draft);
    }

    // Executing a command is different from dismissing the popover.
    await press(mac(app) ? "cmd+shift+p" : "ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "new tab");
    await app.press("id:palette-row-tab.new");
    await app.waitFor("id:sidebar-tab-1");
    await app.waitUntil(() => app.value(qi) === "");
    await press("z");
    expect(app.value(qi)).toBe("");
    await app.press("id:sidebar-tab-0");
    await app.waitUntil(() => app.value(qi) === draft);
    await app.press("id:quick-input-close");
  } finally { app.dispose(); }
}, 45000);

test("eleven sessions fit the minimum window and Activity follows the filtered row", async () => {
  const app = await workspace();
  const press = (key: string) => app.keyboard.press(key);
  const sessionName = (i: number) => app.accessibility("id:sidebar-session-" + i)!.name.replace(/^Session /, "");
  const within = (id: string) => {
    const r = app.layout("id:" + id);
    return !!r && !r.clipped && r.y >= 0 && r.y + r.height <= 320;
  };
  try {
    await app.waitFor("id:sidebar-session-0");
    const first = sessionName(0);
    let source = "";
    for (let i = 1; i <= 10; i++) {
      await press(mac(app) ? "cmd+shift+n" : "ctrl+shift+n");
      await app.waitUntil(() => app.accessibility("id:sidebar-session-" + i)?.selected === true);
      // Seven real OSC 7501 reports, one with a unique brief.
      if (i === 1) source = sessionName(i);
      if (i > 7) continue;
      const message = i === 1 ? "UmV2aWV3IGRpZmY=" : "UnVuIHRlc3Rz"; // Review diff / Run tests
      await app.type(term, `printf '\\033]7501;state=working:app=codex:msg=${message}\\007'; sleep 90`);
      await press("enter");
    }
    const last = sessionName(10);
    await press(mac(app) ? "cmd+k" : "ctrl+shift+k");
    await app.waitFor("id:session-switcher");
    await app.setViewport(520, 320);
    await app.waitUntil(() => within("session-switcher") && within("switcher-new"));
    await app.waitUntil(() => app.layout("label:" + last)?.clipped === false);
    await press("down");
    expect(app.accessibility("id:switcher-new")?.selected).toBe(true);
    await press("down");
    await app.waitUntil(() => app.layout("label:" + first)?.clipped === false);
    expect(app.accessibility("label:" + first)?.selected).toBe(true);
    await press("escape");
    await press(mac(app) ? "cmd+." : "ctrl+shift+.");
    await app.waitFor("id:activity-filter");
    await app.waitUntil(() => within("activity-popover") && within("activity-filter"));
    for (let i = 0; i < 7; i++) await press("down");
    for (const ch of "diff") await press(ch);
    await app.waitFor("text:Review diff");
    expect(app.value("id:activity-filter")).toBe("diff");
    expect(app.texts("id:activity-list").join("")).toContain(source);
    expect(app.shows("text:Run tests")).toBe(false);
    await press("enter");
    await app.waitUntil(() => !app.shows("id:activity-popover"));
    await app.waitUntil(() => app.accessibility("id:sidebar-session-1")?.selected === true);
  } finally { app.dispose(); }
}, 90000);
