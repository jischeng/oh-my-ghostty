// Run only through omg-dev test-gui, against the isolated test container.
import { expect, open, test } from "nsh/test";
import { agentSettings } from "../../tests/agent-sessions.fixture";

const root = ".nsh/agent-sessions-";
const input = "id:agent-input";

test("A managed SSH pane cannot start a local adapter or restore the other pane's draft", async () => {
  const app = await open("../../App.tsx", {
    width: 1120, height: 710,
    storage: agentSettings({ colorScheme: "dark", interfaceStyle: "classic" }),
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.keyboard.press("ctrl+alt+a");
    await app.waitFor(input);
    await app.waitFor("id:agent-model-chip");
    await app.type(input, "local only");
    await app.press("id:agent-hide");
    await app.waitFor("id:pane-terminal");
    await app.wait(350);
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.waitUntil(() => app.value("id:palette-input") === "");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.waitFor("Connect to omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => app.count("id:palette-input") === 0);
    const remoteHome = () => {
      const title = app.texts("id:pane-title").join(" ").trimEnd();
      return title.includes("omg-ssh-test") && title.endsWith("~");
    };
    await app.waitUntil(remoteHome, { timeout: 20000 });
    try {
      await app.press("id:agent-sessions-toggle");
      await app.waitFor("Agents needs a verified local pane");
      expect(app.count("id:agent-pane")).toBe(0);
      expect(app.texts().join(" ")).not.toContain("local only");
      await app.screenshot(root + "11-ssh-blocked.png");
    } finally {
      // Close this test's actual remote shell before disposing of the viewer.
      if (remoteHome() && app.count("id:pane-terminal") === 1) {
        await app.type("id:pane-terminal", "exit 0");
        await app.keyboard.press("enter");
        await app.waitUntil(() => !remoteHome());
      }
    }
  } finally { app.dispose(); }
}, 40000);
