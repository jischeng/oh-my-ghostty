import { expect, open, test } from "nsh/test";

test("group real local and managed SSH reports, switch host and return to the source pane", async () => {
  const app = await open("../../App.tsx", {
    width: 1240, height: 740, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, keymap: "default", toolbarLayout: "above", inspectorWidth: 268,
      colorScheme: "dark", agentStatusEnabled: true, closeConfirm: "never",
    }) },
  });
  const send = async (s: string) => {
    await app.type("id:pane-terminal", s);
    await app.keyboard.press("enter");
  };
  const palette = async (q: string, id: string) => {
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", q);
    await app.press("id:palette-row-" + id);
  };
  const ssh = () => app.texts("id:pane-title").join(" ").includes("omg-ssh-test");
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await send("cd /tmp; printf '\\033]7501;state=working:app=codex:title=UmV2aWV3IGNhY2hl:msg=VGVzdGluZw==\\007\\033]9;4;1;43\\007'; cat");
    await palette("omg ssh", "tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => ssh() && app.texts("id:pane-title").join(" ").trimEnd().endsWith("~"), { timeout: 25000 });
    await send("cd /tmp; printf '\\033]7501;state=blocked:app=codex:title=UmV2aWV3IGNvZGU=:msg=QXBwcm92YWw=\\007'; sleep 45; exit");
    await palette("agent status", "view.toggleAgentStatus");
    await app.waitFor("id:agent-status-list");
    await app.waitFor("text:Waiting", { timeout: 10000 });
    await app.waitFor("text:Working");
    await app.waitFor("text:43%");
    await app.screenshot(".nsh/agent-status-project.png");
    await app.press("Host");
    await app.waitUntil(() => app.texts("id:agent-status-list").join(" ").includes("SSH · omg-ssh-test"));
    await app.screenshot(".nsh/agent-status-host.png");
    await app.press("label:Go to Review cache · Local");
    await app.waitUntil(() => !ssh() && app.count("id:inspector") === 0);
    await app.press("id:agent-status-toggle");
    await app.waitFor("id:agent-status-list");
    await app.press("label:Go to Review code · SSH · omg-ssh-test");
    await app.waitUntil(() => ssh() && app.count("id:inspector") === 0);
    await app.keyboard.press("ctrl+c");
    await app.wait(200);
    if (ssh()) await send("exit");
    await app.waitUntil(() => !ssh(), { timeout: 10000 });
    await app.press("id:agent-status-toggle");
    await app.waitFor("label:Go to Review cache · Local");
    await app.waitUntil(() => app.count("label:Go to Review code · SSH · omg-ssh-test") === 0);
    expect(app.count("text:Working")).toBe(1);
    expect(app.texts("id:agent-status-inspector").join(" ")).not.toContain("omg-ssh-test");
  } catch (e) {
    await app.screenshot(".nsh/agent-status-failure.png");
    throw e;
  } finally { app.dispose(); }
}, 100000);
