// Exercise the actual application, native session server and PTYs together.
// No extension controller, pane context, command runner or keymap is mocked.
import { expect, open, test } from "nsh/test";

const key = "nex.settings.v1";
const qi = "id:quick-input-editor";
const terminal = "id:pane-terminal";
const preferences = (extra: object = {}) => ({
  [key]: JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 9, keymap: "default",
    closeConfirm: "never", aiRenameEnabled: true, ...extra }),
});

async function workspace(platform: "macos" | "linux" = "macos", extra: object = {}) {
  const app = await open("../App.tsx", {
    width: 1270, height: 780, platform, storage: preferences(extra),
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
  });
  await app.waitFor(terminal, { timeout: 20000 });
  // All tests in this file attach to one isolated nexd. A fresh
  // session gives each case its own PTY and split layout.
  if (app.count(terminal) !== 1) {
    await app.keyboard.press(platform === "macos" ? "cmd+shift+n" : "ctrl+shift+n");
    await app.waitUntil(() => app.count(terminal) === 1);
  }
  return app;
}

type App = Awaited<ReturnType<typeof workspace>>;

async function command(app: App, id: string, query: string) {
  await app.keyboard.press("cmd+shift+p");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", query);
  await app.press("id:palette-row-" + id);
}

async function transcript(app: App, needle: string) {
  await app.wait(250);
  await app.keyboard.press("cmd+a");
  await app.wait(80);
  await app.keyboard.press("cmd+c");
  await app.waitUntil(() => !!app.clipboard()?.includes(needle), { timeout: 4000 });
  return app.clipboard()!;
}

test("Quick Input owns Enter only while focused, sends Chinese multiline text through the PTY and recalls history", async () => {
  const app = await workspace();
  try {
    await app.keyboard.press("cmd+shift+e");
    await app.waitFor(qi);
    const height = app.layout("id:pane-area")!.height;
    await app.type(qi, "x=你好\nprintf 'result=%s\\n' \"$x\"");
    await app.compose(qi, "nihao");
    await app.keyboard.press("cmd+enter");
    expect(app.count(terminal)).toBe(1);
    expect(app.shows(qi)).toBe(true);
    await app.compose(qi, "");
    await app.keyboard.press("cmd+enter");
    await app.waitUntil(() => app.count(qi) === 0);
    expect(app.count(terminal)).toBe(1);
    expect(app.layout("id:pane-area")!.height).toBeGreaterThan(height);
    await transcript(app, "result=你好");
    // Repeatedly select the row as resizing and PTY model updates
    // arrive. One click must apply the whole draft and close the picker.
    for (let turn = 0; turn < 5; turn++) {
      await app.keyboard.press("cmd+shift+h");
      await app.waitFor("id:quick-input-history-row-0");
      await app.press("id:quick-input-history-row-0");
      await app.waitUntil(() => app.count("id:quick-input-history") === 0);
      expect(app.value(qi)).toBe("x=你好\nprintf 'result=%s\\n' \"$x\"");
      await app.clear(qi);
      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count(qi) === 0);
    }
    await app.keyboard.press("cmd+enter");
    await app.waitUntil(() => app.count(terminal) === 2);
  } finally { app.dispose(); }
}, 30000);

test("pinned drafts and queues follow the focused split, mode changes and IME never copy text across panes", async () => {
  const app = await workspace();
  try {
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count(terminal) === 2);
    await app.press("id:quick-input-toggle");
    await app.waitFor(qi);
    await app.press("id:quick-input-pin");
    await app.type(qi, "printf 'queued=%s\\n' right");
    await app.keyboard.press("cmd+alt+enter");
    await app.waitFor("id:quick-input-queue");
    await app.type(qi, "right draft");
    await app.compose(qi, "pinyin");
    await app.keyboard.press("cmd+alt+left");
    await app.waitUntil(() => app.value(qi) === "");
    expect(app.count("id:quick-input-queue")).toBe(0);
    await app.type(qi, "left draft");
    await app.keyboard.press("cmd+alt+right");
    await app.waitUntil(() => app.value(qi) === "right draft");
    await app.press("id:quick-input-queue-toggle");
    await app.press("id:quick-input-queue-send-0");
    await app.waitUntil(() => app.count("id:quick-input-queue") === 0);
    await app.press("id:quick-input-close");
    await transcript(app, "queued=right");
    await app.keyboard.press("cmd+alt+left");
    await app.wait(150);
    await app.keyboard.press("cmd+shift+e");
    await app.waitUntil(() => app.value(qi) === "left draft");
  } finally { app.dispose(); }
}, 30000);

test("pinning, inspecting and expanding the queue keep keystrokes in Quick Input", async () => {
  const app = await workspace();
  try {
    await app.press("id:quick-input-toggle");
    await app.waitFor(qi);
    await app.type(qi, "a");
    await app.press("id:quick-input-pin");
    await app.keyboard.press("b");
    expect(app.value(qi)).toBe("ab");
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("c");
    expect(app.value(qi)).toBe("abc");
    await app.press("id:git-close");
    await app.waitUntil(() => !app.shows("id:inspector"));
    await app.keyboard.press("d");
    expect(app.value(qi)).toBe("abcd");
    await app.press("id:quick-input-enqueue");
    await app.waitFor("id:quick-input-queue-toggle");
    await app.keyboard.press("x");
    await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-0");
    await app.keyboard.press("y");
    expect(app.value(qi)).toBe("xy");
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-search");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:quick-input-history"));
    await app.keyboard.press("z");
    expect(app.value(qi)).toBe("xyz");
  } finally { app.dispose(); }
}, 30000);

test("Files preserves the draft for toolbar actions and accepts typing only after a deliberate focus change", async () => {
  const app = await workspace();
  try {
    await app.press("id:quick-input-toggle");
    await app.waitFor(qi);
    await app.type(qi, "a");
    await app.press("id:quick-input-pin");
    await app.keyboard.press("cmd+alt+f");
    await app.waitFor("id:files-action-refresh");
    expect(app.accessibility("id:inspector-tabs-files")?.selected).toBe(true);
    await app.press("id:files-action-hidden");
    await app.keyboard.press("b");
    expect(app.value(qi)).toBe("ab");
    await app.press("id:files-action-refresh");
    await app.waitFor("id:files-action-refresh");
    await app.keyboard.press("c");
    expect(app.value(qi)).toBe("abc");
    await app.press("id:files-action-search");
    await app.keyboard.press("s");
    await app.wait(100);
    await app.keyboard.press("x");
    expect(app.value("id:files-search-input")).toBe("sx");
    expect(app.value(qi)).toBe("abc");
    await app.keyboard.press("escape");
    expect(app.shows("id:files-search-input")).toBe(false);
    await app.press("id:files-close");
    await app.waitUntil(() => !app.shows("id:inspector"));
    await command(app, "view.toggleFiles", "files inspector");
    await app.waitFor("id:files-inspector");
    expect(app.count(terminal)).toBe(1);
    expect(app.value(qi)).toBe("abc");
  } finally { app.dispose(); }
}, 30000);

test("all built-ins coexist, release their resources independently and re-enable through Settings", async () => {
  const app = await workspace();
  try {
    await command(app, "quickInput.toggle", "quick input");
    await app.waitFor(qi);
    await app.type(qi, "unsent draft");
    const before = app.layout("id:inspector-content")!.width;
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.drag("id:inspector-resize", { x: -54, y: 0 }, { hold: 100 });
    await app.waitUntil(() => app.layout("id:inspector")?.width === 402);
    await app.press("Quota");
    await app.waitFor("id:agent-quota-inspector");
    expect(app.count("id:git-inspector")).toBe(0);
    expect(app.layout("id:inspector")!.width).toBe(402);
    expect(app.value(qi)).toBe("unsent draft");
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
    expect(app.count("id:agent-quota-inspector")).toBe(0);
    await app.keyboard.press("cmd+alt+u");
    await app.waitFor("id:agent-quota-inspector");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:files-enabled");
    await app.press("id:git-enabled");
    expect(app.count("id:agent-quota-inspector")).toBe(1);
    expect(app.count("id:git-toggle")).toBe(0);
    await app.press("id:agent-quota-enabled");
    await app.waitUntil(() => app.count("id:inspector") === 0);
    expect(app.layout("id:inspector-content")!.width).toBe(before);
    expect(app.value(qi)).toBe("unsent draft");
    await app.press("id:quick-input-enabled");
    await app.waitUntil(() => app.count(qi) === 0);
    await app.press("id:ai-rename-enabled");
    await app.waitUntil(() => !JSON.parse(app.storage()[key]).aiRenameEnabled);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.keyboard.press("cmd+shift+e");
    await app.keyboard.press("cmd+alt+u");
    await app.keyboard.press("cmd+alt+f");
    expect(app.count(qi)).toBe(0);
    expect(app.count("id:inspector")).toBe(0);
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    for (const id of ["quick-input", "agent-quota", "git", "files", "ai-rename"]) await app.press(`id:${id}-enabled`);
    await app.press("id:ai-rename-settings");
    await app.waitFor("id:page-ai-rename");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.keyboard.press("cmd+shift+e");
    await app.waitUntil(() => app.value(qi) === "unsent draft");
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
    await app.press("Quota");
    await app.waitFor("id:quota-inspector-refresh-btn");
    expect(app.count(terminal)).toBe(1);
  } finally { app.dispose(); }
}, 40000);

test("Linux keeps the split key, and Quick Input respects the configured shortcut and submit mode", async () => {
  const app = await workspace("linux", { toolbarLayout: "below", paneStyle: "compact", quickInputEnterSends: true,
    shortcuts: { "quickInput.toggle": "ctrl+alt+j" } });
  try {
    await app.keyboard.press("ctrl+shift+e");
    await app.waitUntil(() => app.count(terminal) === 2);
    await app.keyboard.press("ctrl+alt+e");
    expect(app.shows(qi)).toBe(false);
    await app.keyboard.press("ctrl+alt+j");
    await app.waitFor(qi);
    await app.type(qi, "printf linux");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count(qi) === 0);
    expect(app.count(terminal)).toBe(2);
  } finally { app.dispose(); }
}, 30000);

test("the real app resolves agent metadata in all title surfaces and honors manual names and restore", async () => {
  const app = await workspace("macos", { toolbarLayout: "above" });
  const rename = async (kind: string, name: string) => {
    await command(app, kind + ".rename", "rename " + kind);
    await app.type("id:palette-input", name);
    await app.press("id:palette-row-rename");
    await app.waitUntil(() => app.count("id:palette-input") === 0);
  };
  try {
    // Start a fresh session with its own automatic name.
    const previous = app.texts("id:session-pill").join("");
    await app.keyboard.press("cmd+shift+n");
    await app.waitUntil(() => app.texts("id:session-pill").join("") !== previous);
    await app.waitFor(terminal);
    await app.type(terminal, "printf '\\033]7501;state=working:app=codex:title=UmV2aWV3IGNhY2hl:msg=UHJpdmF0ZSBicmllZg==\\007'; cat");
    await app.keyboard.press("enter");
    for (const selector of ["session-pill", "tab-0", "pane-title"]) {
      await app.waitUntil(() => app.texts("id:" + selector).join(" ").includes("Review cache"));
    }
    await rename("session", "Manual workspace");
    await rename("pane", "Manual pane");
    await rename("tab", "Manual tab");
    expect(app.texts("id:session-pill").join(" ")).toContain("Manual workspace");
    expect(app.texts("id:tab-0").join(" ")).toContain("Manual tab");
    expect(app.texts("id:pane-title").join(" ")).toContain("Manual pane");
    await command(app, "aiRename.restore", "restore auto");
    await app.waitUntil(() => app.texts("id:tab-0").join(" ").includes("Manual pane"));
    await command(app, "aiRename.restore", "restore auto");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("Review cache"));
    expect(app.texts("id:session-pill").join(" ")).toContain("Manual workspace");
    await command(app, "aiRename.settings", "ai rename");
    await app.waitFor("id:page-ai-rename");
    expect(app.requests().some(r => r.method === "POST")).toBe(false);
    expect(JSON.stringify(app.storage())).not.toContain("Private brief");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.keyboard.press("ctrl+c");
  } finally { app.dispose(); }
}, 35000);

test("a real no-echo password prompt blocks manual input, enqueue and draft persistence", async () => {
  const app = await workspace();
  try {
    await app.type(terminal, "sh -c 'stty -echo; read -r value; stty echo; echo DONE'");
    await app.keyboard.press("enter");
    await app.keyboard.press("cmd+shift+e");
    await app.waitUntil(() => app.texts("id:quick-input-guard-banner").join("").includes("Password"));
    await app.type(qi, "do-not-store-this");
    await app.keyboard.press("cmd+enter");
    expect(app.enabled("id:quick-input-send")).toBe(false);
    expect(app.enabled("id:quick-input-enqueue")).toBe(false);
    await app.wait(650);
    expect(JSON.stringify(app.storage())).not.toContain("do-not-store-this");
    await app.clear(qi);
    await app.press("id:quick-input-close");
    await app.keyboard.press("enter");
    await app.keyboard.press("cmd+shift+e");
    await app.waitUntil(() => app.count("id:quick-input-guard-banner") === 0);
    await app.type(qi, "echo ok");
    await app.waitUntil(() => app.enabled("id:quick-input-send"));
  } finally { app.dispose(); }
}, 25000);

test("Inspector selection and resize preserve composer focus, and closing a pane never adopts its input", async () => {
  const app = await workspace();
  try {
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count(terminal) === 2);
    await app.keyboard.press("cmd+shift+e");
    await app.waitFor(qi);
    await app.press("id:quick-input-pin");
    await app.type(qi, "draft");
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("a");
    expect(app.value(qi)).toBe("drafta");
    await app.press("Quota");
    await app.waitFor("id:agent-quota-inspector");
    await app.wait(100);
    await app.keyboard.press("x");
    expect(app.value(qi)).toBe("draftax");
    await app.drag("id:inspector-resize", { x: -30, y: 0 });
    await app.wait(100);
    await app.keyboard.press("y");
    expect(app.value(qi)).toBe("draftaxy");
    await app.press("id:agent-quota-close");
    await app.waitUntil(() => app.count("id:inspector") === 0);
    await app.wait(100);
    await app.keyboard.press("b");
    expect(app.value(qi)).toBe("draftaxyb");
    await app.keyboard.press("cmd+alt+enter");
    await app.waitFor("id:quick-input-queue");
    await app.type(qi, "pending input");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count(terminal) === 1);
    expect(app.count("id:quick-input-queue")).toBe(0);
    expect(app.value(qi)).toBe("");
    await app.keyboard.press("cmd+shift+h");
    expect(app.count("id:quick-input-history-row-0")).toBe(0);
  } finally { app.dispose(); }
}, 25000);

test("a wide saved sidebar yields space in the minimum window and recovers its preferred width", async () => {
  const app = await workspace("linux", { toolbarLayout: "left", sidebarWidth: 380 });
  try {
    await app.waitUntil(() => app.layout("id:session-sidebar")?.width === 380);
    await app.setViewport(520, 320);
    await app.waitUntil(() => (app.layout("id:inspector-content")?.width ?? 0) >= 320);
    await app.press("id:quick-input-toggle");
    await app.waitFor(qi);
    await app.type(qi, "preserve my draft");
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.setViewport(1250, 760);
    await app.waitUntil(() => app.layout("id:session-sidebar")?.width === 380);
    expect(app.value(qi)).toBe("preserve my draft");
    expect(app.count(terminal)).toBe(1);
  } finally { app.dispose(); }
}, 25000);
