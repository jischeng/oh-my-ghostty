import { expect, open, test } from "nsh/test";

test("SSH host manager opens the selected managed tab and checks only the attached runtime", async () => {
  const app = await open("../../App.tsx", {
    width: 1200, height: 760, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 9, keymap: "default", toolbarLayout: "above" }) },
  });
  const showHosts = async () => {
    await app.keyboard.press("ctrl+,");
    await app.waitFor("id:settings-nav-remote-hosts", { timeout: 10000 });
    await app.press("id:settings-nav-remote-hosts");
    await app.waitFor("id:ssh-row-omg-ssh-test");
    return app;
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    const hosts = await showHosts();
    expect(hosts.count("id:ssh-row-OMG-SSH-TEST")).toBe(0);
    expect(hosts.count("id:ssh-check")).toBe(0);
    await hosts.press("id:ssh-pin-omg-ssh-test");
    await hosts.waitFor("text:Favorite");
    await app.window("settings").screenshot(".nsh/ssh-hosts/hosts.png");
    await hosts.press("id:ssh-connect-omg-ssh-test");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/home/omgtest"), { timeout: 25000 });
    const active = await showHosts();
    await active.waitFor("id:ssh-clear");
    await active.press("id:ssh-check");
    await active.waitFor("text:Matching omgd installed", { timeout: 8000 });
    await app.window("settings").screenshot(".nsh/ssh-hosts/diagnostic.png");
    await app.keyboard.press("escape");
    await app.type("id:pane-terminal", "exit");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:tab-1") === 0, { timeout: 12000 });
  } finally {
    app.dispose();
  }
}, 70000);
