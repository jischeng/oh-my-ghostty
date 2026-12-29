// Run with omg-dev exec bash scripts/cloud/test-extensions.sh --local
import { expect, open, test } from "nsh/test";

const editor = "id:quick-input-editor";
const terminal = "id:pane-terminal";
const storage = {
  "nex.settings.v1": JSON.stringify({
    onboarded: true, revision: 9, keymap: "default", colorScheme: "light", toolbarLayout: "above",
    aiRenameEnabled: true, quickInputEnabled: true, quickInputAutoSend: true,
  }),
};
const network = {
  "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
  "GET https://rexplugins.dev/index.json": { error: "offline" },
};
test("a verified foreground agent finishes once, receives one queued message, and returns control to the shell", async () => {
  const app = await open("../../App.tsx", { width: 1050, height: 650, storage, network });
  const shot = async (name: string) => {
    await app.wait(350);
    expect((await app.screenshot(`.nsh/extensions/${name}.png`)).length).toBeGreaterThan(1024);
  };
  try {
    await app.waitFor(terminal, { timeout: 20000 });
    await app.wait(500);
    await app.type(terminal, '"$OMG_E2E_ROOT/bin/codex"');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("Review cache"));
    await app.press("id:quick-input-toggle");
    await app.waitUntil(() => app.texts("id:quick-input-target").join("").includes("codex"));
    await app.press("id:quick-input-pin");
    for (const message of ["Check the tests", "Review the changes"]) {
      await app.type(editor, message);
      await app.keyboard.press("ctrl+alt+enter");
      await app.waitUntil(() => app.value(editor) === "");
    }
    await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-1");
    await shot("07-queue");
    await app.press("id:quick-input-close");
    await app.keyboard.press("x");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("zsh"), { timeout: 6000 });
    await app.keyboard.press("ctrl+shift+a");
    await app.wait(100);
    await app.keyboard.press("ctrl+shift+c");
    await app.waitUntil(() => !!app.clipboard()?.includes("FIFO_OK"));
    expect(app.clipboard()).not.toContain("Review the changes");
    await app.press("id:quick-input-toggle");
    await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-0");
    expect(app.count("id:quick-input-queue-item-1")).toBe(0);
    expect(app.texts("id:quick-input-queue-item-0").join(" ")).toContain("Review the changes");
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-row-0");
    await shot("08-history");
    await app.press("id:quick-input-history-row-0");
    await app.waitUntil(() => app.count("id:quick-input-history") === 0);
    expect(app.value(editor)).toBe("Check the tests");
    await app.keyboard.press("ctrl+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    const win = app.window("settings");
    await app.waitFor("id:ai-rename-settings");
    await app.wait(400);
    await win.screenshot(".nsh/extensions/09-builtins.png");
    await app.press("id:ai-rename-settings");
    await app.waitFor("id:page-ai-rename");
    await app.wait(400);
    await win.screenshot(".nsh/extensions/10-ai.png");
  } catch (error) {
    await shot("local-failure");
    throw error;
  } finally { app.dispose(); }
}, 80000);

test("a small window keeps the terminal visible, the queue usable and quota in overlay mode", async () => {
  const app = await open("../../App.tsx", { width: 560, height: 380, storage, network });
  try {
    await app.waitFor(terminal, { timeout: 20000 });
    const width = app.layout(terminal)!.width;
    await app.press("id:quick-input-toggle");
    await app.press("id:quick-input-pin");
    for (const message of ["first", "second", "third"]) {
      await app.type(editor, message);
      await app.press("id:quick-input-enqueue");
    }
    await app.press("id:quick-input-queue-toggle");
    await app.type(editor, "First line\nSecond line\nThird line\nFourth line");
    await app.wait(300);
    await app.screenshot(".nsh/extensions/11-small.png");
    expect(app.layout(terminal)!.height).toBeGreaterThan(60);
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history");
    await app.wait(250);
    const history = app.layout("id:quick-input-history-search")!;
    expect(history.y).toBeGreaterThanOrEqual(app.layout("id:inspector-host")!.y);
    await app.screenshot(".nsh/extensions/12-small-history.png");
    await app.keyboard.press("escape");
    await app.keyboard.press("ctrl+alt+u");
    await app.waitFor("text:83% left");
    expect(app.layout(terminal)!.width).toBe(width);
    const panel = app.layout("id:inspector")!;
    expect(panel.y + panel.height).toBeLessThanOrEqual(app.layout("id:quick-input-panel")!.y + 1);
    await app.screenshot(".nsh/extensions/13-overlay.png");
    await app.press("id:agent-quota-close");
    expect(app.value(editor)).toContain("Fourth line");
  } finally { app.dispose(); }
}, 60000);

test("the minimum window fits history actions and keeps native window controls above the Inspector", async () => {
  const app = await open("../../App.tsx", {
    width: 520, height: 320, network, storage: {
      "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 9, keymap: "default",
        toolbarLayout: "left", sidebarVisible: true, sidebarWidth: 260 }),
    },
  });
  try {
    await app.waitFor(terminal, { timeout: 15000 });
    await app.press("id:quick-input-toggle");
    await app.press("id:quick-input-pin");
    for (const text of ["Check the current config", "Verify changes", "Start tests"]) {
      await app.type(editor, text);
      await app.press("id:quick-input-enqueue");
    }
    await app.press("id:quick-input-queue-toggle");
    await app.type(editor, "one\ntwo\nthree\nfour\nfive\nsix");
    await app.wait(250);
    expect(app.texts("id:quick-input-target").join("")).toContain("zsh");
    await app.screenshot(".nsh/extensions/14-minimum.png");
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-clear");
    const clear = app.layout("id:quick-input-history-clear")!;
    expect(clear.x + clear.width).toBeLessThanOrEqual(520);
    await app.screenshot(".nsh/extensions/15-minimum-history.png");
    await app.keyboard.press("escape");
    await app.press("id:git-toggle");
    await app.waitFor("id:git-note");
    const header = app.layout("id:pane-header")!;
    const inspector = app.layout("id:inspector")!;
    expect(inspector.y).toBeGreaterThanOrEqual(header.y + header.height);
    await app.screenshot(".nsh/extensions/16-minimum-inspector.png");
  } finally { app.dispose(); }
}, 30000);
