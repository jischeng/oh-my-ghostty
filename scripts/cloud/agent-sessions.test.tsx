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
