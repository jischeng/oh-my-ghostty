import { expect, open, test } from "nsh/test";
import { agentSettings, fixtureCommand } from "./agent-sessions.fixture";

const toggle = "id:agent-sessions-toggle";
const input = "id:agent-input";
const send = "id:agent-send";
const terminal = "id:pane-terminal";
async function workspace(extra: object = {}) {
  const app = await open("../App.tsx", {
    width: 1120,
    height: 760,
    platform: "macos",
    storage: agentSettings(extra),
  });
  await app.waitFor(terminal, { timeout: 20000 });
  if (app.count(terminal) > 1) {
    await app.keyboard.press("cmd+shift+n");
    await app.waitUntil(() => app.count(terminal) === 1);
  }
  await app.keyboard.press(app.count("id:window-controls") ? "ctrl+alt+a" : "cmd+shift+a");
  await app.waitFor(input);
  await app.waitUntil(() => app.count("id:agent-model-chip") > 0 || app.count("id:agent-error") > 0);
  return app;
}

test("ACP in an actual local pane streams tool updates, waits for a decision and restores the same PTY", async () => {
  const app = await workspace();
  try {
    expect(app.count(terminal)).toBe(0);
    expect(app.shows("id:agent-welcome")).toBe(true);
    await app.type(input, "approve");
    await app.press(send);
    await app.waitFor("id:agent-approval", { timeout: 6000 });
    expect(app.count("id:tab-0 >> id:pane-mark-agent")).toBe(1);
    expect(app.count("id:agent-tool")).toBe(2);
    expect(app.texts("id:agent-work-fold").join(" ")).toContain("Waiting for approval");
    expect(app.count("id:agent-plan")).toBe(1);
    expect(app.texts().join(" ")).toContain("src/retry.ts");
    await app.press("id:agent-permission-allow_always");
    await app.waitFor("id:confirm-close");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:confirm-close") === 0);
    expect(app.count("id:agent-approval")).toBe(1);
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-markdown");
    await app.waitUntil(() => app.count("id:agent-stop") === 0);
    await app.press("id:agent-copy");
    expect(app.clipboard()).toContain("**three attempts**");
    expect(app.clipboard()).toContain("timeout stays unchanged");
    expect(app.texts("id:agent-work-fold").join(" ")).toContain("+1");
    expect(app.texts("id:agent-work-fold").join(" ")).toContain("-1");
    expect(app.layout("id:agent-composer")?.x).toBe(app.layout("id:agent-transcript")?.x);
    // Finished work is folded by default; expanding reveals the edit tool and diff.
    await app.waitFor("id:agent-work-fold");
    await app.press("id:agent-work-fold");
    await app.waitFor("role:button[Update retry limit]");
    await app.press("role:button[Update retry limit]");
    await app.waitFor("id:agent-diff");
    await app.type(input, "你好");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 2"));
    expect(app.texts().join(" ")).not.toContain("CROSS_SESSION_ERROR");
    await app.type(input, "private note");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.press(toggle);
    await app.waitFor(input);
    expect(app.value(input)).toBe("private note");
    expect(JSON.stringify(app.storage())).not.toContain("private note");
    await app.press("id:agent-end");
    await app.press("id:confirm-keep");
    expect(app.value(input)).toBe("private note");
    await app.press("id:agent-end");
    await app.press("id:confirm-close-action");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+shift+a");
    await app.waitFor(input);
    expect(app.value(input)).toBe("");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("ACP history is scoped by cwd, replays messages and cancels a pending permission", async () => {
  const app = await workspace();
  try {
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "agent session history");
    await app.press("id:palette-row-agent.history");
    await app.waitFor("id:agent-resume-0");
    expect(app.count("id:agent-resume-1")).toBe(0);
    await app.press("id:agent-resume-0");
    await app.waitFor("id:agent-user");
    expect(app.texts().join(" ")).toContain("What should we test?");
    await app.type(input, "approve");
    await app.press(send);
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-stop");
    await app.waitFor("Stopped");
    expect(app.count("id:agent-approval")).toBe(0);
    await app.type(input, "follow-up");
    await app.press(send);
    await app.waitUntil(() => app.texts().join(" ").includes("Round 2"));
    expect(app.count("id:agent-error")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("the model picker keeps the transcript still, follows the highlighted model and releases split keys", async () => {
  const app = await workspace();
  try {
    await app.type(input, "first message");
    await app.press(send);
    await app.waitFor("id:agent-markdown");
    const before = app.layout("id:agent-transcript")!;
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-search");
    expect(app.layout("id:agent-transcript")!.height).toBe(before.height);
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:agent-model-chip").join("").includes("Claude Opus 4"));
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-search");
    await app.keyboard.press("cmd+d");
    await app.waitFor(terminal);
    await app.waitUntil(() => !app.count("id:agent-model-picker"));
    await app.keyboard.press("cmd+alt+left");
    await app.waitFor(input);
    await app.type(input, "second message");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 2"));
  } finally { app.dispose(); }
}, 30000);

test("a hidden permission reached from Inbox opens the existing Agent instead of its shell", async () => {
  const app = await workspace({toolbarLayout: "left", sidebarVisible: true, playSounds: false, systemNotifications: false});
  try {
    await app.type(input, "approve");
    await app.press(send);
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-section-attention");
    await app.press("id:inbox-section-attention >> role:button >> nth=0");
    await app.waitFor("id:agent-approval", {timeout: 2000});
    expect(app.texts("id:agent-approval").join(" ")).toContain("Update retry limit");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    expect(app.texts().join(" ")).toContain("No changes made.");
  } finally { app.dispose(); }
}, 25000);

test("A missing agent preserves a draft and never falls through to the shell", async () => {
  const app = await workspace({ agentCustomCommand: "omg-missing-acp-adapter-29c2" });
  try {
    await app.type(input, "keep this draft");
    await app.press(send);
    await app.waitFor("id:agent-error");
    expect(app.value(input)).toBe("keep this draft");
    expect(app.count("id:agent-user")).toBe(0);
    expect(app.count(terminal)).toBe(0);
    await app.keyboard.press("escape");
    await app.wait(150);
    expect(app.shows(input)).toBe(true);
    expect(app.value(input)).toBe("keep this draft");
    expect(app.count(terminal)).toBe(0);
  } finally { app.dispose(); }
}, 30000);

// The native drivers do not all support pausing a drag (AppKit) or
// composing marked text (GTK). NSH 0.11 reports these with no error code.
async function driverStep(name: "dragAndHold" | "compose", run: () => Promise<void>) {
  try {
    await run();
    return true;
  } catch (error) {
    if (!String(error).includes("`" + name + "` runs headless")) throw error;
    return false;
  }
}

test("Effort previews during a drag and only sends the released step to the adapter", async () => {
  const command = fixtureCommand
    .replace("waiting=set()", "waiting=set(); changes=[]")
    .replace("name='High')", "name='High'),dict(value='xhigh',name='XHigh')")
    .replace("elif cid=='thought_level': ev=val", "elif cid=='thought_level': changes.append(val); ev=val")
    .replace("if q=='exit'", "if q=='config-log': txt('Effort log: '+','.join(changes)); done(); continue\\n  if q=='exit'");
  const app = await workspace({ agentCustomCommand: command });
  const slider = "id:agent-effort-slider";
  const model = "id:agent-model-chip";
  try {
    await app.press(model);
    await app.waitFor(slider);
    const { width, height } = app.layout(slider)!;
    expect(height).toBe(26);
    expect(app.texts(slider + "-label")).toEqual(["medium"]);
    expect(Math.abs(app.layout(slider + "-fill")!.width - width / 3)).toBeLessThan(1);
    const thumb = slider + " >> role:adjustable";
    expect(app.accessibility(thumb)?.label).toContain("Thinking");
    const by = { x: width * .65 };
    if (await driverStep("dragAndHold", () => app.dragAndHold(thumb, by))) {
      expect(app.texts(slider + "-label")).toEqual(["xhigh"]);
      expect(app.accessibility(model)?.label).toContain("Medium");
      await app.drop();
    } else {
      await app.drag(thumb, by);
    }
    await app.waitUntil(() => !!app.accessibility(model)?.label?.includes("XHigh"));
    expect(app.texts(slider + "-label")).toEqual(["xhigh"]);
    await app.press(thumb);
    await app.drag(thumb, { x: 5 - width });
    await app.waitUntil(() => !!app.accessibility(model)?.label?.includes("Low"));
    expect(app.layout(slider + "-fill")!.width).toBe(26);
    await app.keyboard.press("right");
    await app.waitUntil(() => !!app.accessibility(model)?.label?.includes("Medium"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count(slider));
    await app.type(input, "config-log");
    await app.press(send);
    await app.waitFor("id:agent-markdown");
    expect(app.texts("id:agent-markdown").join("").trim()).toBe("Effort log: xhigh,low,medium");
  } finally { app.dispose(); }
}, 30000);

test("Effort rolls back after a failed change and search input owns its arrow keys", async () => {
  const command = fixtureCommand.replace("elif cid=='thought_level': ev=val",
    "elif cid=='thought_level': time.sleep(.45); emit(id=i,error=dict(code=-32001,message='Effort unavailable')); continue");
  const app = await workspace({ agentCustomCommand: command });
  const search = "id:agent-model-search";
  try {
    await app.press("id:agent-model-chip");
    await app.waitFor(search);
    await app.type(search, "op");
    await app.keyboard.press("left");
    expect(app.value(search)).toBe("op");
    expect(app.count("id:agent-error")).toBe(0);
    await app.clear(search);
    if (await driverStep("compose", () => app.compose(search, "zhong"))) {
      expect(app.enabled("id:agent-model-option-0")).toBe(false);
      expect(app.accessibility("id:agent-effort-slider >> role:adjustable")?.disabled).toBe(true);
      await app.keyboard.press("right");
      expect(app.count("id:agent-error")).toBe(0);
      await app.compose(search, "");
    }
    const slider = "id:agent-effort-slider";
    const thumb = slider + " >> role:adjustable";
    expect(app.accessibility(thumb)?.disabled).toBe(false);
    await app.drag(thumb, { x: app.layout(slider)!.width / 2 - 4 });
    expect(app.accessibility(thumb)?.disabled).toBe(true);
    expect(app.texts(slider + "-label")).toEqual(["high"]);
    await app.waitFor("id:agent-error");
    expect(app.texts("id:agent-effort-slider-label")).toEqual(["medium"]);
    expect(app.accessibility("id:agent-model-chip")?.label).toContain("Medium");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count(search));
    await app.keyboard.press("x");
    expect(app.value(input)).toBe("x");
  } finally { app.dispose(); }
}, 30000);

test("The composer respects marked text, routes shortcuts and accepts adapter mode/model/effort changes", async () => {
  const app = await workspace();
  try {
    expect(app.count("id:agent-connect")).toBe(0);
    expect(app.count("id:agent-provider")).toBe(0);
    expect(app.count("id:agent-toolbar")).toBe(0);
    await app.waitFor("id:agent-mode-chip");
    await app.waitFor("id:agent-model-chip");
    expect(app.texts("id:agent-welcome-name").join(" ")).toBe("Custom");
    expect(app.count("id:agent-welcome-version")).toBe(0);
    expect(app.count("id:agent-mode-hint")).toBe(0);
    const welcomeText = app.texts().join(" ");
    expect(welcomeText).not.toContain("What's New");
    expect(welcomeText.toLowerCase()).not.toContain("quota");

    // Independent Mode chip changes permission/work mode.
    await app.press("id:agent-mode-chip");
    await app.chooseMenuItem("Review");
    await app.waitUntil(() => app.texts("id:agent-mode-chip").join(" ").includes("Review"));

    // Model + Effort picker filters models and switches effort level.
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-picker");
    await app.waitFor("id:agent-effort-bar");
    await app.waitFor("id:agent-effort-slider");
    expect(app.texts("id:agent-effort-slider-label")).toEqual(["medium"]);
    await app.keyboard.press("right");
    await app.waitUntil(() => app.texts("id:agent-effort-slider-label").includes("high"));
    await app.waitUntil(() => app.enabled("id:agent-model-option-0"));
    expect(app.accessibility("id:agent-model-chip")?.label).toContain("High");
    await app.waitUntil(() => app.enabled("id:agent-model-option-0"));
    await app.type("id:agent-model-search", "opus");
    await app.waitUntil(() => app.count("id:agent-model-option-1") === 0 && app.count("id:agent-model-option-0") === 1);
    await app.press("id:agent-model-option-0");
    await app.waitUntil(() => app.count("id:agent-model-picker") === 0);
    await app.waitUntil(() => app.texts("id:agent-model-chip").join(" ").includes("Claude Opus 4"));

    // Slash command completion + IME composition guard.
    await app.type(input, "/re");
    expect(app.texts("id:agent-slash-menu").join(" ")).toContain("Review the current changes");
    expect(app.texts("id:agent-slash-menu").join(" ")).toContain("[path]");
    await app.press("id:agent-command-review");
    expect(app.value(input)).toBe("/review ");
    await app.clear(input);
    await app.type(input, "中文测试");
    await app.compose(input, "zhongwen");
    expect(app.enabled(send)).toBe(false);
    await app.keyboard.press("cmd+enter");
    await app.wait(120);
    expect(app.count(terminal)).toBe(0);
    await app.keyboard.press("enter");
    expect(app.count("id:agent-user")).toBe(0);
    await app.compose(input, "");
    await app.keyboard.press("shift+enter");
    expect(app.value(input)).toContain("\n");
    await app.type(input, "second line");
    await app.keyboard.press("cmd+enter");
    await app.waitFor("id:agent-markdown");
    await app.press("id:agent-copy");
    expect(app.clipboard()).toContain("second line");
    await app.keyboard.press("cmd+shift+e");
    expect(app.count("id:quick-input-editor")).toBe(0);
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.keyboard.press("escape");
    await app.waitFor(input);
    expect(app.count("id:agent-markdown")).toBe(1);
  } finally { app.dispose(); }
}, 30000);

test("Auto-connect leaves the first draft local and exposes the mode without a second header", async () => {
  const app = await workspace();
  try {
    await app.type(input, "only after review");
    expect(app.enabled(send)).toBe(true);
    await app.waitFor("id:agent-mode-chip");
    expect(app.texts("id:agent-mode-chip").join(" ")).toContain("Ask");
    expect(app.value(input)).toBe("only after review");
    expect(app.count("id:agent-user")).toBe(0);
    await app.press("id:agent-mode-chip");
    await app.chooseMenuItem("Review");
    await app.waitUntil(() => app.texts("id:agent-mode-chip").join(" ").includes("Review"));
    await app.press(send);
    await app.waitFor("id:agent-markdown");
    expect(app.texts().join(" ")).toContain("Round 1");
  } finally { app.dispose(); }
}, 30000);

test("A background Settings window does not block a prompt in the main window", async () => {
  const app = await workspace();
  try {
    await app.press("id:agent-settings");
    await app.waitFor("id:page-agent-sessions");
    await app.reopen();
    await app.waitUntil(() => !!app.window("main").state()?.focused);
    await app.type(input, "After preferences");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-markdown");
    expect(app.texts().join(" ")).toContain("Round 1");
  } finally { app.dispose(); }
}, 30000);

test("Quoting a selection is explicit, does not prompt the agent and survives a round trip to the terminal", async () => {
  const app = await workspace();
  try {
    await app.type(input, "What caused this?");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.type(terminal, "echo SOURCE_SELECTED_29");
    await app.keyboard.press("enter");
    await app.wait(350);
    await app.keyboard.press("cmd+a");
    await app.wait(140);
    await app.keyboard.press("cmd+alt+l");
    await app.waitFor(input);
    expect(app.value(input)).toContain("What caused this?");
    expect(app.value(input)).toContain("> ");
    expect(app.value(input)).toContain("SOURCE_SELECTED_29");
    expect(app.count("id:agent-user")).toBe(0);
    expect(app.count("id:agent-mode-chip")).toBe(1);
    await app.type(input, "unsubmitted");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+a");
    await app.wait(100);
    await app.keyboard.press("cmd+c");
    await app.waitUntil(() => !!app.clipboard()?.includes("SOURCE_SELECTED_29"));
    expect(app.clipboard()).not.toContain("unsubmitted");
  } finally { app.dispose(); }
}, 30000);

test("A working adapter can be hidden, cancelled with Escape, disabled and re-enabled", async () => {
  const app = await workspace();
  try {
    await app.type(input, "hold");
    await app.press(send);
    await app.waitFor("id:agent-markdown");
    await app.waitFor("id:agent-working");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+shift+a");
    await app.waitFor("id:agent-stop");
    await app.keyboard.press("escape");
    await app.waitFor("Stopped");
    expect(app.shows(input)).toBe(true);
    await app.type(input, "do not persist this");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:agent-sessions-enabled");
    await app.waitFor(terminal);
    expect(app.count(input)).toBe(0);
    expect(app.count(toggle)).toBe(0);
    await app.press("id:agent-sessions-enabled");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.press(toggle);
    await app.waitFor(input);
    expect(app.value(input)).toBe("");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("A malformed frame ends the pipe without rerunning the turn or losing its text", async () => {
  const app = await workspace();
  try {
    await app.type(input, "malformed");
    await app.press(send);
    await app.waitFor("id:agent-error");
    expect(app.texts().join(" ")).toContain("Unexpected ACP response");
    expect(app.count("id:agent-user")).toBe(1);
    expect(app.count(send)).toBe(0);
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "new agent session");
    await app.press("id:palette-row-agent.new");
    await app.press("id:confirm-close-action");
    await app.waitFor(input);
    expect(app.count("id:agent-user")).toBe(0);
    expect(app.value(input)).toBe("");
  } finally { app.dispose(); }
}, 30000);

test("A new split gets its own agent and switching focus does not copy drafts or target terminal input", async () => {
  const app = await workspace();
  try {
    await app.type(input, "left draft");
    await app.keyboard.press("cmd+d");
    await app.waitFor(terminal);
    await app.waitFor("id:tab-0 >> id:pane-mark-agent");
    const summary = app.accessibility("id:tab-0")?.description;
    expect(summary).toContain("Agent");
    expect(summary).not.toContain("left draft");
    await app.keyboard.press("cmd+shift+a");
    await app.waitUntil(() => app.count(input) === 2 && app.count("id:agent-model-chip") === 2);
    for (const key of "right draft") await app.keyboard.press(key === " " ? "space" : key);
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-markdown");
    expect(app.texts("id:agent-user").join(" ")).toContain("right draft");
    expect(app.texts("id:agent-user").join(" ")).not.toContain("left draft");
    await app.keyboard.press("cmd+alt+left");
    await app.wait(200);
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:agent-markdown") === 2);
    const all = app.texts().join(" ");
    expect(all).toContain("Round 1 · left draft");
    expect(all).toContain("Round 1 · right draft");
    await app.keyboard.press("escape");
    await app.wait(120);
    expect(app.count(input)).toBe(2);
    expect(app.count(terminal)).toBe(0);
    await app.keyboard.press("cmd+w");
    await app.waitFor(terminal);
    expect(app.count(input)).toBe(1);
    // The original shell survives. Closing that shell must protect its hidden work.
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:confirm-close");
    await app.keyboard.press("escape");
    await app.keyboard.press("cmd+shift+a");
    await app.waitUntil(() => app.count(input) === 2);
  } finally { app.dispose(); }
}, 30000);

test("Stop resolves every outstanding permission and an unsolicited file RPC gets no access", async () => {
  const app = await workspace();
  try {
    await app.type(input, "multiple");
    await app.press(send);
    await app.waitFor("id:agent-approval");
    expect(app.texts().join(" ")).toContain("Task 100");
    await app.press("id:agent-stop");
    await app.waitFor("Stopped");
    expect(app.count("id:agent-approval")).toBe(0);
    await app.type(input, "check host");
    await app.press(send);
    await app.waitUntil(() => app.texts().join(" ").includes("Host access refused."));
    expect(app.count("id:agent-error")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("A large burst keeps row rendering bounded and preserves the complete reply", async () => {
  const app = await workspace();
  try {
    await app.type(input, "burst");
    await app.press(send);
    await app.waitFor("id:agent-copy", { timeout: 12000 });
    await app.waitUntil(() => app.count("id:agent-stop") === 0);
    await app.press("id:agent-copy");
    expect(app.clipboard()).toContain("word0 word1 ");
    expect(app.clipboard()).toContain("word898 word899 ");
    await app.wait(130);
    await app.scroll("id:agent-transcript", -20000);
    await app.waitFor("id:agent-work-fold");
    expect(app.texts("id:agent-work-fold").join(" ")).toContain("100 tools");
    expect(app.count("id:agent-tool-status")).toBe(0);
    await app.press("id:agent-work-fold");
    await app.waitUntil(() => app.count("id:agent-tool-status") > 0);
    expect(app.count("id:agent-tool-status")).toBeLessThan(100);
  } finally { app.dispose(); }
}, 30000);

test("The adapter is dropped on a directory change while hidden", async () => {
  const app = await workspace();
  try {
    await app.type(input, "hold");
    await app.press(send);
    await app.waitFor("id:agent-markdown");
    await app.type(input, "private follow-up");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.type(terminal, "cd /");
    await app.keyboard.press("enter");
    await app.waitFor("Agent session ended", { timeout: 8000 });
    await app.press(toggle);
    await app.waitFor(input);
    expect(app.value(input)).toBe("");
    expect(app.count("id:agent-user")).toBe(0);
    expect(app.count("id:agent-stop")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("All 3 chat styles, fold options, context bar and Agents settings (custom agents + MCP + New Agent menu) work end-to-end", async () => {
  const app = await open("../App.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    storage: agentSettings({
      toolbarLayout: "left",
      sidebarVisible: true,
      playSounds: false,
      systemNotifications: false,
    }),
  });
  try {
    await app.waitFor("id:session-sidebar", { timeout: 20000 });
    await app.waitFor("id:toolbar-new-tab");

    // 1. Open Agents Settings via command palette and verify renamed "Agents" page,
    // legacy migration of agentCustomCommand -> agentCustomAgents, built-in catalog,
    // custom agents, MCP servers, and chat style/fold controls.
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "agents settings");
    await app.press("id:palette-row-agent.settings");
    await app.waitFor("id:page-agent-sessions");

    for (const id of ["claude", "codex", "antigravity", "opencode", "copilot", "vibe"]) {
      expect(app.count(`id:agent-builtin-${id}`)).toBe(1);
    }
    // Legacy agentCustomCommand migrated to custom agent row 0.
    await app.waitFor("id:agent-custom-0");
    expect(app.value("id:agent-custom-id-0")).toBe("custom");

    // Add a second custom agent, verify reserved ID error, then remove it.
    await app.press("id:agent-custom-add");
    await app.waitFor("id:agent-custom-1");
    await app.clear("id:agent-custom-id-1");
    await app.type("id:agent-custom-id-1", "claude");
    await app.waitFor("id:agent-custom-error-1");
    await app.press("id:agent-custom-remove-1");
    await app.waitUntil(() => app.count("id:agent-custom-1") === 0);

    // Add an enabled stdio MCP server so the next New Agent session receives it in session/new.
    await app.press("id:agent-mcp-add");
    await app.waitFor("id:agent-mcp-0");
    await app.clear("id:agent-mcp-name-0");
    await app.type("id:agent-mcp-name-0", "local-mcp");
    await app.type("id:agent-mcp-command-0", "npx");
    await app.type("id:agent-mcp-args-0", "-y demo-mcp");

    // Switch chat style to Spine and back to Reader via Settings, toggle context bar & fold options.
    await app.press("id:agent-chat-style >> text:Spine");
    const saved = () => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}");
    await app.waitUntil(() => saved().agentChatStyle === "spine");
    await app.press("id:agent-diff-layout >> text:Split");
    await app.waitUntil(() => saved().agentDiffLayout === "split");
    await app.press("id:agent-fold-thinking");
    await app.waitUntil(() => saved().agentFoldThinking === false);

    // Close settings window.
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);

    // 2. Use the Sidebar `+` creation menu "New Agent (Custom)" to open a new Agent tab!
    const initialTabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Agent (Custom)");
    await app.waitUntil(() => app.count("role:tab") === initialTabs + 1, { timeout: 10000 });
    await app.waitFor(input, { timeout: 10000 });
    await app.waitFor("id:agent-model-chip");

    // Verify MCP server was passed to session/new!
    await app.type(input, "mcp");
    await app.press(send);
    await app.waitUntil(() => app.texts().join(" ").includes('MCP:["local-mcp"]'), { timeout: 8000 });

    // Verify Spine style container and vertical timeline gutter are active.
    expect(app.count("id:agent-style-spine")).toBe(1);
    expect(app.count("id:agent-spine-gutter")).toBeGreaterThan(0);

    // Run approve -> verify ContextMeter (`4%`, `1K`), expanded thought (`agentFoldThinking: false`), and work fold.
    await app.type(input, "approve");
    await app.press(send);
    await app.waitFor("id:agent-approval", { timeout: 8000 });
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-context-tip", { timeout: 8000 });
    expect(app.texts("id:agent-context-pct")).toContain("4%");
    expect(app.accessibility("id:agent-context-tip")?.label).toContain("4%");
    expect(app.accessibility("id:agent-context-tip")?.label).toContain("1K");
    expect(app.accessibility("id:agent-context-tip")?.role).toBe("progressbar");
    expect(app.layout("id:agent-context-tip")!.y).toBe(app.layout("id:agent-session-permissions")!.y);
    await app.press("id:agent-work-fold");
    await app.waitFor("id:agent-thought-body");
    await app.press("id:agent-thought");
    await app.waitUntil(() => !app.count("id:agent-thought-body"));
    await app.press("id:agent-thought");
    await app.waitFor("id:agent-thought-body");
    expect(app.texts("id:agent-thought-body").join(" ")).toContain("retry budget");

    // Switch style to Console and turn off context bar, verify live gutter + layout update!
    await app.press("id:agent-settings");
    await app.waitFor("id:page-agent-sessions");
    await app.press("id:agent-chat-style >> text:Console");
    await app.press("id:agent-context-bar");
    await app.waitUntil(() => saved().agentChatStyle === "console" && saved().agentContextBar === false);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.waitFor("id:agent-style-console");
    expect(app.count("id:agent-console-gutter")).toBeGreaterThan(0);
    expect(app.count("id:agent-context-tip")).toBe(0);
  } finally {
    app.dispose();
  }
}, 45000);

test("ACP status parity: background Blocked, hidden Done, markSeen, Error, Inbox, Agent Status and Dock AppIcon", async () => {
  const appliedIcons: number[] = [];
  const app = await open("../App.tsx", {
    width: 1200,
    height: 760,
    platform: "macos",
    storage: agentSettings({
      toolbarLayout: "left",
      sidebarVisible: true,
      agentStatusEnabled: true,
      playSounds: false,
      systemNotifications: false,
      appIcon: "omg-success",
      status: {
        blocked: { enabled: true, playSound: false, systemNotification: false },
        done: { enabled: true, playSound: false, systemNotification: false },
        error: { enabled: true, playSound: false, systemNotification: false },
      },
    }),
    modules: {
      "nex-native": {
        "Nex.setAppIcon": (png: Uint8Array) => {
          if (png[0] === 137 && png[1] === 80 && png[2] === 78 && png[3] === 71) {
            appliedIcons.push(Object.keys(png).length);
          }
        },
      },
    },
  });
  try {
    await app.waitFor("id:session-sidebar", { timeout: 20000 });
    await app.waitUntil(() => appliedIcons.length > 0, { timeout: 6000 });
    const chosenIcon = appliedIcons[0];

    // Start from a clean fresh session with 2 tabs; anchor selectors on the newly created session.
    const priorTab0 = app.count("id:sidebar-tab-0");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Session");
    await app.waitUntil(() => app.count("id:sidebar-tab-0") === priorTab0 + 1, { timeout: 8000 });
    const priorTab1 = app.count("id:sidebar-tab-1");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitUntil(() => app.count("id:sidebar-tab-1") === priorTab1 + 1, { timeout: 8000 });
    const tab0 = `id:sidebar-tab-0 >> nth=${priorTab0}`;
    const tab1 = `id:sidebar-tab-1 >> nth=${priorTab1}`;
    await app.press(tab0);
    await app.wait(150);

    // Open ACP Agent in Tab 0, trigger slow-block, and switch to Tab 1 BEFORE Blocked arrives.
    await app.keyboard.press("cmd+shift+a");
    await app.waitFor(input);
    await app.waitFor("id:agent-model-chip");
    await app.type(input, "slow-block");
    await app.press(send);
    await app.waitFor("id:agent-working", { timeout: 6000 });
    await app.press(tab1);

    // Dock AppIcon switches to Blocked icon; Left Sidebar dot & Inbox Attention show Tab 0.
    await app.waitUntil(() => appliedIcons[appliedIcons.length - 1] !== chosenIcon, { timeout: 8000 });
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-sidebar");
    await app.waitFor("id:inbox-section-attention", { timeout: 5000 });
    expect(app.texts("id:inbox-section-attention").join(" ")).toContain("Review the retry policy");

    // Agent Status right panel also shows the ACP Blocked entry!
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "agent status");
    await app.press("id:palette-row-view.toggleAgentStatus");
    await app.waitFor("id:agent-status-list");
    expect(app.texts("id:agent-status-list").join(" ")).toContain("Review the retry policy");
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "agent status");
    await app.press("id:palette-row-view.toggleAgentStatus");
    await app.waitUntil(() => app.count("id:agent-status-list") === 0);

    // Close Inbox, return to Tab 0, approve permission so turn completes, then start slow-done and HIDE to shell.
    await app.press("id:toolbar-activity");
    await app.waitFor("id:sidebar-list");
    await app.press(tab0);
    await app.waitFor("id:agent-approval");
    await app.waitUntil(() => appliedIcons[appliedIcons.length - 1] === chosenIcon, { timeout: 5000 });
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-markdown");
    await app.waitUntil(() => app.count("id:agent-stop") === 0);

    expect(app.texts().join(" ")).not.toContain("Custom: Needs permission");
    // Start slow-done, immediately hide ACP view behind the shell, and stay on Tab 0 shell!
    await app.type(input, "slow-done");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-working", { timeout: 5000 });
    await app.press("id:agent-hide");
    await app.waitFor(terminal);

    // A hidden view can still complete, while the title and mark belong to the shell.
    await app.waitUntil(() => app.texts().join(" ").includes("Custom: Finished"), { timeout: 6000 });
    expect(app.texts(tab0).join(" ")).not.toContain("Background audit");
    expect(app.count(`${tab0} >> id:pane-mark-agent`)).toBe(0);

    // Switching to Tab 1 reveals the Left Sidebar Done dot on Tab 0; returning to Tab 0's shell
    // (while ACP view is STILL hidden!) must NOT clear the hidden Done status!
    await app.press(tab1);
    await app.waitFor(`${tab0} >> id:sidebar-tab-activity-0`, { timeout: 5000 });
    await app.press(tab0);
    await app.wait(200);
    await app.press(tab1);
    await app.wait(150);
    expect(app.count(`${tab0} >> id:sidebar-tab-activity-0`)).toBe(1);

    // Revealing the ACP view on Tab 0 acknowledges Done (markSeen -> Idle) and clears the Left Sidebar Done dot!
    await app.press(tab0);
    await app.press(toggle);
    await app.waitFor(input);
    await app.press(tab1);
    await app.waitUntil(() => app.count(`${tab0} >> id:sidebar-tab-activity-0`) === 0, { timeout: 5000 });

    // Trigger Error in background -> verify Inbox Attention + Dock AppIcon change + markSeen without erasing error banner.
    await app.press(tab0);
    await app.waitFor(input);
    await app.type(input, "slow-fail");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-working", { timeout: 5000 });
    await app.press(tab1);
    await app.waitUntil(() => appliedIcons[appliedIcons.length - 1] !== chosenIcon, { timeout: 6000 });
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-section-attention", { timeout: 5000 });
    expect(app.texts("id:inbox-section-attention").join(" ")).toContain("Rate limit exceeded");
    await app.press("id:toolbar-activity");
    await app.press(tab0);
    await app.waitFor("id:agent-error");
    expect(app.texts("id:agent-error").join(" ")).toContain("Rate limit exceeded");
    await app.waitUntil(() => appliedIcons[appliedIcons.length - 1] === chosenIcon, { timeout: 5000 });
  } finally {
    app.dispose();
  }
}, 50000);

test("ActivityPopover and Toolbar + menu show ACP agent status and New Agent entry in above-toolbar layout", async () => {
  const app = await open("../App.tsx", {
    width: 1120,
    height: 740,
    platform: "macos",
    storage: agentSettings({
      toolbarLayout: "above",
      sidebarVisible: false,
      playSounds: false,
      systemNotifications: false,
    }),
  });
  try {
    await app.waitFor("id:toolbar-new-tab-shell", { timeout: 20000 });
    const initialTabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab-shell");
    await app.chooseMenuItem("New Agent (Custom)");
    await app.waitUntil(() => app.count("role:tab") === initialTabs + 1, { timeout: 10000 });
    await app.waitFor(input, { timeout: 10000 });
    await app.waitFor("id:agent-model-chip");

    await app.type(input, "approve");
    await app.press(send);
    await app.waitFor("id:agent-approval", { timeout: 8000 });
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover", { timeout: 5000 });
    const popText = app.texts("id:activity-popover").join(" ");
    expect(popText).toContain("Review the retry policy");
    expect(popText).toContain("Update retry limit");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    expect(app.texts("id:agent-approval").join(" ")).toContain("Update retry limit");
  } finally {
    app.dispose();
  }
}, 40000);
