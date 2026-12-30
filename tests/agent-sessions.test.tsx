import { expect, open, test } from "nsh/test";
import { agentSettings } from "./agent-sessions.fixture";

const toggle = "id:agent-sessions-toggle";
const input = "id:agent-input";
const send = "id:agent-send";
const terminal = "id:pane-terminal";
async function workspace(extra: object = {}) {
  const app = await open("../App.tsx", { width: 1120, height: 760, platform: "macos", storage: agentSettings({ agentReviewMode: false, ...extra }) });
  await app.waitFor(terminal, { timeout: 20000 });
  if (app.count(terminal) > 1) {
    await app.keyboard.press("cmd+shift+n");
    await app.waitUntil(() => app.count(terminal) === 1);
  }
  await app.keyboard.press("cmd+shift+a");
  await app.waitFor(input);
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
    await app.waitFor(terminal);
  } finally { app.dispose(); }
}, 30000);

test("The composer respects marked text, routes shortcuts and accepts an adapter config change", async () => {
  const app = await workspace();
  try {
    await app.press("id:agent-connect");
    await app.waitFor("id:agent-options");
    await app.press("id:agent-options");
    await app.chooseMenuItem("Mode > Review");
    await app.waitUntil(() => app.texts().includes("Review"));
    await app.type(input, "/re");
    await app.press("/review");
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

test("Connect before sending keeps the first draft local until the mode is visible", async () => {
  const app = await workspace({ agentReviewMode: true });
  try {
    await app.type(input, "only after review");
    expect(app.count(send)).toBe(0);
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-options");
    expect(app.texts("id:agent-mode-hint").join(" ")).toContain("Ask");
    expect(app.value(input)).toBe("only after review");
    expect(app.count("id:agent-user")).toBe(0);
    await app.press("id:agent-options");
    await app.chooseMenuItem("Mode > Review");
    await app.waitUntil(() => app.texts("id:agent-mode-hint").join(" ").includes("Review"));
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
    expect(app.count("id:agent-options")).toBe(0);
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
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+shift+a");
    await app.waitFor("id:agent-stop");
    await app.keyboard.press("escape");
    await app.waitFor("Stopped");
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
    await app.waitUntil(() => app.count(input) === 2);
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
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:confirm-close");
    await app.keyboard.press("escape");
    expect(app.count(input)).toBe(2);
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
    await app.waitFor("id:agent-tool-group");
    expect(app.texts().join(" ")).toContain("100 reads");
    expect(app.count("id:agent-tool-status")).toBe(0);
    await app.press("id:agent-tool-group");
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
