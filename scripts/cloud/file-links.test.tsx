import { expect, open, test } from "nsh/test";

test("native file clicks open the owning pane at the requested line with no fallback", async () => {
  const app = await open("../../App.tsx", {
    width: 1280, height: 760, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, keymap: "default", toolbarLayout: "above", linkHandling: "alwaysOpen",
      closeConfirm: "never", colorScheme: "dark", fontSize: 14,
    }) },
  });
  const term = "id:pane-terminal";
  const send = async (text: string, input = term) => {
    await app.type(input, text);
    await app.keyboard.press("enter");
  };
  const shot = async (name: string) => {
    await app.wait(200);
    await app.screenshot(".nsh/file-links/" + name + ".png");
  };
  const printPath = async (path: string) => {
    await send("printf '\\033[2J\\033[H\"" + path + "\"\\n'");
    await app.wait(400);
  };
  const pressReference = async (pane = 0) => {
    const header = "id:pane-title >> nth=" + pane;
    const where = app.layout(header)!;
    const body = app.layout(term + " >> nth=" + pane)!;
    await app.press(header, { position: { x: body.x - where.x + 45, y: body.y - where.y + 13 } });
  };
  const click = async (pane = 0) => {
    await pressReference(pane);
    await app.waitFor("id:extension-editor", { timeout: 5000 });
  };
  const check = async (expected: string, line: number) => {
    await app.waitFor("id:code-viewer-editor", { timeout: 10000 });
    await app.waitUntil(() => app.texts("id:code-viewer-status-cursor").join("") === "Ln " + line + ", Col 1");
    await shot(expected + "-" + line);
    await app.press("id:code-viewer-copy-btn");
    await app.waitUntil(() => !!app.clipboard()?.includes(expected + " line 1"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:extension-editor"));
  };
  try {
    await app.waitFor(term, { timeout: 25000 });
    await send('cd "$OMG_E2E_ROOT"');
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("omg-fl."));
    const root = app.texts("id:pane-title").join(" ").match(/\/tmp\/omg-fl\.[a-zA-Z0-9]+/)?.[0];
    if (!root) throw new Error("missing test root");
    await printPath("./中文 file.txt:23:4");
    await shot("path");
    await click();
    await check("LOCAL_TEST", 23);
    // Opening the palette here also verifies keyboard routing after Escape.
    await app.keyboard.press("ctrl+shift+p");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/home/omgtest"), { timeout: 25000 });
    await send("cd " + root);
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes(root));
    await printPath(root + "/中文 file.txt:17");
    await click();
    await check("SSH_TEST", 17);
    await printPath("./only-here.txt:1");
    await click();
    await app.waitFor("id:code-viewer-error", { timeout: 10000 });
    expect(app.count("id:code-viewer-editor")).toBe(0);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:extension-editor"));
    await printPath("./中文 file.txt:12");
    await app.keyboard.press("ctrl+shift+p");
    await app.type("id:palette-input", "split with local");
    await app.press("id:palette-row-pane.splitLocal");
    await app.waitUntil(() => app.count(term) === 2);
    await send('cd "$OMG_E2E_ROOT"', term + " >> nth=1");
    await app.wait(400);
    await click(0);
    await check("SSH_TEST", 12);
    // Interrupt just this SSH relay while a preview is visible. The other
    // pane has the very same path. Clicking offline must not read that copy.
    await app.keyboard.press("ctrl+alt+right");
    await send('test -d "$OMG_E2E_ROOT" && (sleep 4; touch "$OMG_E2E_ROOT/offline"; sleep 6; rm -f "$OMG_E2E_ROOT/offline") &', term + " >> nth=1");
    await click(0);
    await app.waitFor("id:code-viewer-editor");
    await app.waitUntil(() => !app.count("id:extension-editor"), { timeout: 12000 });
    await pressReference(0);
    await app.wait(400);
    expect(app.count("id:extension-editor")).toBe(0);
    await shot("offline");
    await app.waitUntil(() => app.texts("id:pane-title >> nth=0").join(" ").includes(root), { timeout: 30000 });
    expect(app.count("id:extension-editor")).toBe(0);
    await click(0);
    await check("SSH_TEST", 12);
    // No selector-based type() here. Escape must have given the original
    // SSH terminal the keyboard, otherwise this will not close its shell.
    for (const key of ["e", "x", "i", "t", "enter"]) await app.keyboard.press(key);
    await app.waitUntil(() => app.count(term) === 1, { timeout: 10000 });
  } catch (e) {
    await shot("failure");
    throw e;
  } finally { app.dispose(); }
}, 135000);
