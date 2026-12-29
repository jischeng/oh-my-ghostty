import { expect, open, test } from "nsh/test";
test("Nex pane-bound quota on local, SSH and a local split", async () => {
  const app = await open("./live.harness.tsx", { width: 640, height: 440 });
  try {
    await app.waitFor("text:83% left", { timeout: 13000 });
    await app.wait(250);
    await app.screenshot(".nsh/agent-quota/live-local.png");
    await app.press("id:open-remote");
    await app.waitFor("text:omg-ssh-test", { timeout: 18000 });
    await app.waitFor("id:quota-inspector-unavailable-hint", { timeout: 15000 });
    expect(app.texts("id:agent-quota-inspector").join(" ")).toContain("Codex is not installed on this host.");
    expect(app.count("text:83% left")).toBe(0);
    await app.wait(250);
    await app.screenshot(".nsh/agent-quota/live-remote.png");
    await app.press("id:open-local");
    await app.waitFor("text:83% left", { timeout: 12000 });
    expect(app.count("text:omg-ssh-test")).toBe(0);
  } catch(error) {
    throw new Error(String(error) + " " + JSON.stringify(app.texts("id:agent-quota-inspector")).slice(-420));
  } finally {app.dispose();}
}, 65000);
