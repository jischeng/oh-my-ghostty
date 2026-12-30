// Interactive Linux acceptance driven by test-recovery.py. The only shell
// that can request a restart is the disposable local split created here.
import { expect, open, test } from "nsh/test";

test("the workspace reconnects to a restarted daemon without replaying the remote queue", async () => {
  const app = await open("../../App.tsx", {
    width: 1020, height: 680, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, keymap: "default", colorScheme: "dark",
      quickInputEnabled: true, closeConfirm: "never", sidebarVisible: true,
    }) },
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
  });
  const editor = "id:quick-input-editor";
  const term = "id:pane-terminal";
  const isRemote = () => app.texts("id:pane-title").join(" ").includes("demo-repo");
  const shot = async (label: string) => {
    const bytes = await app.screenshot(".nsh/recovery/" + label + ".png");
    expect(bytes.length).toBeGreaterThan(1024);
  };
  try {
    await app.waitUntil(isRemote, { timeout: 20000 });
    await app.waitFor("id:tab-group-picker");
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "move tab to group");
    await app.press("id:palette-row-tabGroups.move");
    await app.type("id:palette-input", "Release");
    await app.press("id:palette-row-group-new");
    const group = () => JSON.parse(app.storage()["omg.tab-groups.v1"] ?? "{}");
    await app.waitUntil(() => group().active === 1);
    const previous = group().server;
    await app.press("id:quick-input-toggle");
    await app.waitFor(editor);
    await app.press("id:quick-input-pin");
    await app.type(editor, "export AFTER_CONFIRM=yes");
    await app.press("id:quick-input-enqueue");
    await app.waitFor("id:quick-input-queue");
    await app.type(editor, "keep this draft");
    await app.waitUntil(() => JSON.stringify(app.storage()).includes("keep this draft"));
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "split with local");
    await app.press("id:palette-row-pane.splitLocal");
    await app.waitUntil(() => app.count(term) === 2);
    await app.waitUntil(() => app.value(editor) === "");
    await app.press("id:quick-input-close");
    await app.type(term + " >> nth=1", 'test -n "$OMG_RECOVERY_TEST" && touch "$OMG_RECOVERY_TEST/restart"');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count(term) === 1 && isRemote(), { timeout: 35000 });
    await app.waitUntil(() => group().server !== previous && group().active === 1);
    expect(app.accessibility("id:tab-group-picker")?.name).toContain("Release");
    expect(app.count("role:tab")).toBe(1);
    if (!app.shows(editor)) await app.press("id:quick-input-toggle");
    await app.waitFor("id:quick-input-queue-confirm", { timeout: 12000 });
    expect(app.value(editor)).toBe("keep this draft");
    if (!app.shows("id:quick-input-queue-list")) await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-0");
    expect(app.enabled("id:quick-input-queue-send-0")).toBe(false);
    await shot("01-recovered");
    await app.clear(editor);
    await app.type(editor, 'test "$OLD_SHELL" = "$$" && test -z "$AFTER_CONFIRM" && export RECOVERED=yes');
    await app.keyboard.press("ctrl+enter");
    await app.waitUntil(() => app.value(editor) === "");
    await app.press("id:quick-input-queue-confirm");
    await app.waitUntil(() => app.count("id:quick-input-queue-confirm") === 0);
    // Manual composer submission can collapse the queue. Expand it again
    // before looking up a row (its controls unmount while collapsed).
    if (!app.shows("id:quick-input-queue-list")) await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-send-0");
    await app.waitUntil(() => app.enabled("id:quick-input-queue-send-0"));
    await app.press("id:quick-input-queue-send-0");
    await app.waitUntil(() => app.count("id:quick-input-queue") === 0);
    await app.type(editor, 'printf "RECOVERY_%s_%s\\n" "$RECOVERED" "$AFTER_CONFIRM"');
    await app.keyboard.press("ctrl+enter");
    await app.waitUntil(() => app.value(editor) === "");
    await app.press("id:quick-input-close");
    await app.wait(400);
    await app.keyboard.press("ctrl+shift+a");
    await app.wait(120);
    await app.keyboard.press("ctrl+shift+c");
    await app.waitUntil(() => !!app.clipboard()?.includes("RECOVERY_yes_yes"));
    await shot("02-confirmed");
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 100000);
