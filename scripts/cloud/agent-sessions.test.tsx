// Run with omg-dev test-gui scripts/cloud/agent-sessions.test.tsx.
// GTK4/Xvfb on Cloud or AppKit in an isolated Mac acceptance worktree.
// Real application, PTY and process pipes, scripted agent.
import { expect, open, test } from "nsh/test";
import { agentSettings } from "../../tests/agent-sessions.fixture";

const root = ".nsh/agent-sessions/";
const input = "id:agent-input";

test("agent conversation, approval, diff, history and a narrow window", async () => {
  const app = await open("../../App.tsx", {
    width: 1140, height: 790,
    storage: agentSettings({ colorScheme: "dark", interfaceStyle: "classic" }),
  });
  const shot = async (name: string) => {
    await app.wait(220);
    const bytes = await app.screenshot(root + name + ".png");
    expect(bytes.length).toBeGreaterThan(1024);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.wait(500);
    await shot("00-terminal");
    await app.press("id:agent-sessions-toggle");
    await app.waitFor(input);
    await shot("01-welcome");
    await app.press("id:agent-starter-0");
    await app.press("id:agent-connect");
    await app.waitFor("id:agent-options");
    expect(app.count("id:agent-user")).toBe(0);
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval", { timeout: 8000 });
    await shot("02-permission");
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-markdown");
    await app.waitUntil(() => app.count("id:agent-stop") === 0);
    await app.press("role:button[Update retry limit]");
    await app.waitFor("id:agent-diff");
    await shot("03-diff");
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-resume-0");
    await shot("04-history");
    await app.press("id:agent-resume-0");
    await app.waitFor("id:agent-markdown");
    await app.type(input, "Check the commands for Linux.");
    await app.press("id:agent-send");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 2"));
    await shot("05-resumed");
    const mac = app.count("id:window-controls") === 0;
    await app.keyboard.press(mac ? "cmd+d" : "ctrl+shift+d");
    await app.waitFor("id:pane-terminal");
    await shot("06-split");
    await app.keyboard.press(mac ? "cmd+alt+left" : "ctrl+alt+left");
    await app.wait(250);
    await app.press("id:agent-settings");
    await app.wait(500);
    const prefs = app.window("settings");
    await prefs.screenshot(root + "07-settings.png");
    await app.press("id:agent-install-codex");
    expect(app.clipboard()).toBe("npm install -g @agentclientprotocol/codex-acp");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-1300));
    await shot("failed");
    throw e;
  } finally { app.dispose(); }
}, 60000);

test("small light pane retains send, history and the approval choices", async () => {
  const app = await open("../../App.tsx", {
    width: 520, height: 360,
    storage: agentSettings({ colorScheme: "light", interfaceStyle: "classic" }),
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.wait(500);
    await app.keyboard.press(app.count("id:window-controls") ? "ctrl+alt+a" : "cmd+shift+a");
    await app.waitFor(input);
    await app.screenshot(root + "08-small.png");
    await app.type(input, "approve");
    await app.press("id:agent-connect");
    await app.waitFor("id:agent-options");
    expect(app.value(input)).toBe("approve");
    await app.screenshot(root + "08-small-ready.png");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    await app.wait(180);
    for (const action of ["allow_once", "reject_once"]) {
      const bounds = app.layout("id:agent-permission-" + action)!;
      const pane = app.layout("id:agent-pane")!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(pane.y + pane.height);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(pane.x + pane.width);
    }
    await app.screenshot(root + "09-small-permission.png");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.wait(450);
    await app.screenshot(root + "10-small-reply.png");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-1300));
    await app.screenshot(root + "small-failed.png");
    throw e;
  } finally { app.dispose(); }
}, 40000);

test("minimum 520 × 320 window with sidebar and a pinned Quick Input draft", async () => {
  const app = await open("../../App.tsx", {
    width: 520, height: 320, storage: agentSettings({
      sidebarVisible: true, toolbarLayout: "left", sidebarWidth: 260, paneStyle: "comfortable", colorScheme: "dark",
    }),
  });
  const shot = async (name: string) => {
    await app.wait(350);
    await app.screenshot(root + "min-" + name + ".png");
  };
  const inside = (id: string) => {
    const rect = app.layout("id:" + id)!;
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(520);
    expect(rect.y + rect.height).toBeLessThanOrEqual(320);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.wait(350);
    await app.press("id:quick-input-toggle");
    await app.press("id:quick-input-pin");
    await app.type("id:quick-input-editor", "Continue in the terminal.");
    await shot("terminal");
    inside("agent-sessions-toggle");
    await app.waitFor("id:tab-group-capsule");
    inside("tab-group-capsule");
    inside("toolbar-new-tab");
    expect(app.count("id:toolbar-new-menu")).toBe(0);
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-input");
    await shot("welcome");
    inside("agent-connect");
    expect(app.count("id:quick-input-editor")).toBe(0);
    await app.press("id:agent-connect");
    await app.waitFor("id:agent-options");
    await app.type("id:agent-input", "approve");
    await shot("draft");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval");
    await shot("permission");
    inside("agent-permission-allow_once");
    inside("agent-permission-reject_once");
    inside("agent-permission-more");
    await app.press("id:agent-permission-more");
    await app.chooseMenuItem("Always allow");
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-keep");
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await shot("reply");
    await app.press("id:agent-hide");
    await app.waitFor("id:pane-terminal");
    await app.waitFor("id:quick-input-editor");
    expect(app.value("id:quick-input-editor")).toBe("Continue in the terminal.");
    await shot("restored");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-680));
    await shot("failed");
    throw e;
  } finally { app.dispose(); }
}, 45000);
