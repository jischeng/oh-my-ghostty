import { expect, open, test } from "nsh/test";

// test-ssh-hosts.sh supplies absent config and runtime paths. A refusal
// must not create a plain local tab or record a successful connection.
test("empty config and unavailable omgd keep Settings open without a local fallback", async () => {
  const app = await open("../../App.tsx", {
    width: 1100, height: 720, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 9, keymap: "default", toolbarLayout: "above" }) },
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.waitFor("id:tab-0");
    await app.keyboard.press("ctrl+,");
    await app.waitFor("id:settings-nav-remote-hosts");
    await app.press("id:settings-nav-remote-hosts");
    await app.waitFor("id:ssh-empty");
    await app.waitFor("text:Revision unavailable");
    await app.type("id:ssh-search", "omg-ssh-test");
    await app.press("id:ssh-connect-omg-ssh-test");
    await app.waitFor("id:ssh-error");
    expect(app.count("id:tab-1")).toBe(0);
    expect(app.count("id:pane-terminal")).toBe(1);
    expect(app.count("id:ssh-clear")).toBe(0);
    expect(app.count("id:ssh-check")).toBe(0);
    await app.window("settings").screenshot(".nsh/ssh-hosts/refused.png");
  } finally {
    app.dispose();
  }
}, 45000);
