// The update notice: what it says from the check to the relaunch, with the
// updater stood in for.
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/update-notice.test.tsx

import { expect, open, test } from "nsh/test";

test("a packaged OMG build without a feed cannot contact the Nex updater", async () => {
  const calls: string[] = [];
  const app = await open("../App.tsx", {
    width: 1100, height: 700, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 7 }) },
    modules: {
      "nsh/updater": {
        shellInfo: { version: "1.0.0-alpha.1", build: 1 },
        checkForUpdate: () => { calls.push("check"); return null; },
        downloadUpdate: () => void calls.push("download"),
      },
    },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.keyboard.press("cmd+shift+p");
  await app.type("id:palette-input", "check for updates");
  await app.keyboard.press("enter");
  await app.waitFor("text:Updates are disabled in this build");
  await app.wait(8500);
  expect(calls).toEqual([]);
  expect(app.count("id:update-notice")).toBe(0);
  app.dispose();
}, 60000);
