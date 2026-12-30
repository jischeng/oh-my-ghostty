// Run through scripts/test-git-inspector.ts --ui with the protocol 9 runtime.
import { expect, open, test } from "nsh/test";

test("a real worktree via protocol 9, from a nested directory", async () => {
  const app = await open("../../App.tsx", {
    width: 1300, height: 770, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 9 }) },
    modules: { "nex-native": { "Nex.launch": { command: ["/bin/cat"], cwd: "__OMG_GIT_FIXTURE__", title: "gitcheck" } } },
  });
  await app.waitFor("label:Session gitcheck", { timeout: 10000 });
  const editor = "id:quick-input-editor";
  await app.press("id:quick-input-toggle");
  await app.waitFor(editor);
  await app.type(editor, "a");
  await app.press("id:quick-input-pin");
  await app.keyboard.press("b");
  expect(app.value(editor)).toBe("ab");
  await app.press("id:git-toggle");
  await app.waitFor("id:git-inspector");
  try {
    await app.waitFor("text:panel-check",{timeout: 5000});
    await app.waitFor("text:ready.md");
    await app.press("id:git-refresh");
    await app.waitFor("id:git-refresh");
    await app.keyboard.press("c");
    expect(app.value(editor)).toBe("abc");
    await app.press("id:git-file-0");
    await app.waitFor("text:+line after");
    await app.waitFor("text:-line before");
    await app.press("id:git-back");
    await app.keyboard.press("d");
    expect(app.value(editor)).toBe("abcd");
    await app.press("History");
    await app.waitFor("text:Independent inspector check");
    await app.press("id:git-commit-0");
    await app.waitFor("text:+line before");
    await app.press("id:git-close");
    await app.keyboard.press("e");
    expect(app.value(editor)).toBe("abcde");
    await app.press("id:quick-input-close");
    expect(app.count("id:pane-terminal")).toBe(1);
    await app.keyboard.press("cmd+alt+g");
    await app.waitFor("text:panel-check");
    await app.waitFor("text:ready.md");
  } catch(e) {
    throw new Error(String(e) + " " + JSON.stringify(app.texts()).slice(-780));
  }
  app.dispose();
}, 30000);
