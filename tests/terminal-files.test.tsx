// What AI agents' terminals need: files dropped on a pane or pasted from a
// file manager go in as paths, and a link opens with a click. The shell
// sets the tab's title to what it got, which the test reads.
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/terminal-files.test.tsx

import { expect, open, test } from "nsh/test";

const TERMINAL = "id:pane-terminal";

async function start() {
  const app = await open("../App.tsx", {
    width: 1100,
    height: 700,
    platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7 }) },
  });
  await app.waitFor(TERMINAL, { timeout: 20000 });
  // A tab of its own: the tests of a file share the server.
  await app.keyboard.press("cmd+t");
  await app.wait(1500);
  return app;
}

test("files dropped on a terminal go in as escaped paths", async () => {
  const app = await start();
  await app.type(TERMINAL, "printf '\\e]2;got:%s|%s\\a' ");
  await app.dropFiles(TERMINAL, ["file:///tmp/My%20Shot%20(1).png", "file:///tmp/b.txt"]);
  await app.type(TERMINAL, "; sleep 20");
  await app.keyboard.press("enter");
  await app.waitFor("text:got:/tmp/My Shot (1).png|/tmp/b.txt", { timeout: 8000 });
}, 60000);

test("files copied in Finder paste as paths", async () => {
  const app = await start();
  await app.type(TERMINAL, "printf '\\e]2;got:%s\\a' ");
  await app.paste(TERMINAL, { text: "截图 1.png", uris: ["file:///tmp/%E6%88%AA%E5%9B%BE%201.png"] });
  await app.type(TERMINAL, "; sleep 20");
  await app.keyboard.press("enter");
  await app.waitFor("text:got:/tmp/截图 1.png", { timeout: 8000 });
}, 60000);

test("Cmd-click opens a link, whole where it wraps", async () => {
  const app = await start();
  // Long enough to cover the middle of the terminal, where the mouse goes.
  // (A plain click opens it too, as the mouse lets go, which headless runs
  // don't report for a terminal.)
  // Build the same URL in fish, zsh and bash without shell-specific expansion.
  await app.type(TERMINAL, "clear; printf 'https://example.com/%03000d。\\n' 0 | tr 0 a; sleep 20");
  await app.keyboard.press("enter");
  await app.wait(1500);
  await app.drag(TERMINAL, { x: 0, y: 0 });
  expect(app.openedUrls()).toEqual([]);
  await app.wait(800);
  await app.keyboard.down("cmd");
  await app.drag(TERMINAL, { x: 0, y: 0 });
  await app.keyboard.up("cmd");
  expect(app.openedUrls().map((u) => [u.slice(0, 22), u.length])).toEqual([["https://example.com/aa", 3020]]);
}, 60000);
