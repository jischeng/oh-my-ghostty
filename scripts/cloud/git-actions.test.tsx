import { expect, open, test } from "nsh/test";

test("File, hunk, commit and amend stay on one SSH pane through focus changes and a private outage", async () => {
  const app = await open("../../App.tsx", {
    width: 1280, height: 780, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, keymap: "default", toolbarLayout: "above", revision: 9, colorScheme: "dark",
      closeConfirm: "never", gitInspectorEnabled: true,
    }) },
  });
  const term = "id:pane-terminal";
  const target = () => app.texts("id:git-target").join(" ");
  const shot = async (name: string) => {
    await app.wait(200);
    await app.screenshot(".nsh/git-actions/" + name + ".png");
  };
  const send = async (line: string, id = term) => {
    await app.type(id, line);
    await app.keyboard.press("enter");
  };
  const command = async (query: string, id: string) => {
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.press("id:palette-row-" + id);
  };
  const select = async () => {
    await app.waitFor("id:git-file-0", { timeout: 15000 });
    await app.press("id:git-file-0");
    await app.waitFor("id:git-stage-file", { timeout: 12000 });
  };
  try {
    await app.waitFor(term, { timeout: 25000 });
    await send('cd "$OMG_E2E_ROOT/repo"');
    await app.press("id:git-toggle");
    await app.waitUntil(() => target().includes("local-only"), { timeout: 15000 });
    const root = target().match(/\/tmp\/omg-ga\.[a-zA-Z0-9]+\/repo/)?.[0];
    if (!root) throw new Error("Missing temporary working directory " + target());
    await select();
    await app.press("id:git-stage-file");
    await app.waitFor("label:Staged 中文/- [x] file.txt", { timeout: 12000 });
    await select();
    await app.press("id:git-stage-file");
    await app.waitFor("label:Unstaged 中文/- [x] file.txt", { timeout: 12000 });
    await command("omg ssh", "tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => target().includes("omg-ssh-test"), { timeout: 25000 });
    await send("cd " + root);
    await app.waitUntil(() => target().includes("ssh-only"), { timeout: 15000 });
    await select();
    await app.waitFor("id:git-stage-hunk");
    await shot("01-hunks");
    await app.press("id:git-stage-hunk");
    await app.waitFor("label:Staged 中文/- [x] file.txt", { timeout: 12000 });
    await app.waitFor("label:Unstaged 中文/- [x] file.txt");
    expect(app.count("id:git-file-1")).toBe(1);
    await app.press("id:git-commit");
    await app.type("id:git-message", "cancel me");
    await app.press("id:git-cancel");
    await app.press("id:git-commit");
    await app.type("id:git-message", "remote change");
    expect(app.value("id:git-message")).toBe("remote change");
    await shot("02-commit");
    await app.press("id:git-confirm");
    await app.waitFor("id:git-amend", { timeout: 15000 });
    await app.press("id:git-amend");
    await app.waitFor("id:git-message");
    expect(app.value("id:git-message").trim()).toBe("remote change");
    await app.clear("id:git-message");
    await app.type("id:git-message", "remote amended");
    expect(app.value("id:git-message")).toBe("remote amended");
    await shot("03-amend");
    await app.press("id:git-confirm");
    await app.waitFor("id:git-amend", { timeout: 15000 });
    await app.press("id:git-amend");
    await app.waitFor("id:git-message");
    await command("split with local", "pane.splitLocal");
    await app.waitUntil(() => app.count(term) === 2, { timeout: 10000 });
    await app.waitUntil(() => target().includes("Local"));
    expect(app.count("id:git-message")).toBe(0);
    await send('test -d "$OMG_E2E_ROOT" && (sleep 3; touch "$OMG_E2E_ROOT/offline"; sleep 6; rm -f "$OMG_E2E_ROOT/offline") &', term + " >> nth=1");
    await app.keyboard.press("ctrl+alt+left");
    await app.waitUntil(() => target().includes("ssh-only"), { timeout: 12000 });
    expect(app.count("id:git-message")).toBe(0);
    await select();
    await app.waitUntil(() => app.count("id:git-target") === 0, { timeout: 10000 });
    expect(app.count("id:git-stage-file")).toBe(0);
    expect(app.count("id:git-confirm")).toBe(0);
    await shot("04-offline");
    await app.waitUntil(() => target().includes("ssh-only"), { timeout: 32000 });
    await app.waitFor("id:git-file-0", { timeout: 15000 });
    expect(app.count("id:git-stage-file")).toBe(0);
    await send("exit", term + " >> nth=0");
    await app.waitUntil(() => app.count(term) === 1, { timeout: 12000 });
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 150000);
