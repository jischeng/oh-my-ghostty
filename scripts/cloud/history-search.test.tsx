// Native GTK4/AppKit verification with the test-only stdio adapter.
import { expect, open, test } from "nsh/test";
import { agentSettings } from "../../tests/agent-sessions.fixture";

test("filter and resume a second-page conversation at compact width", async () => {
  const app = await open("../../App.tsx", {
    width: 890, height: 640,
    storage: agentSettings({ colorScheme: "dark", interfaceStyle: "classic" }),
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-input");
    await app.waitFor("id:agent-model-chip");
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-history-search", { timeout: 10000 });
    await app.type("id:agent-history-search", "second");
    await app.waitFor("id:agent-history-empty");
    await app.press("id:agent-history-more");
    await app.waitFor("id:agent-resume-0", { timeout: 8000 });
    expect(app.texts("id:agent-resume-0").join(" ")).toContain("发布记录");
    await app.setViewport(540, 380);
    await app.wait(240);
    expect(app.layout("id:agent-history-search")?.clipped).toBe(false);
    expect(app.layout("id:agent-history-clear")?.clipped).toBe(false);
    expect(app.layout("id:agent-resume-0")?.clipped).toBe(false);
    await app.screenshot(".nsh/history-search.png");
    await app.press("id:agent-resume-0");
    await app.waitFor("id:agent-user");
    expect(app.texts("id:agent-user").join(" ")).toContain("Review the release");
    expect(app.count("id:agent-approval")).toBe(0);
  } finally { app.dispose(); }
}, 50000);
