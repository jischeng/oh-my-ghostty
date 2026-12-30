// The Activity popover shows the latest brief a program reports with the
// Program Status Protocol (OSC 7501), including a child record's progress,
// and the filter matches it.
//
//   NEX_HOME=<a temp dir> NEX_NO_DAEMON=1 nsh test tests/activity.test.tsx

import { expect, open, test } from "nsh/test";

const TERMINAL = "id:pane-terminal";
// "Reproduce install script run locally" and "Reviewing changes", base64.
const MSG = "UmVwcm9kdWNlIGluc3RhbGwgc2NyaXB0IHJ1biBsb2NhbGx5";
const TITLE = "UmV2aWV3aW5nIGNoYW5nZXM=";

test("Activity shows a program's latest brief from a child record", async () => {
  const app = await open("../App.tsx", {
    width: 1302,
    height: 760,
    platform: "windows",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, keymap: "default", sidebarVisible: false, revision: 5 }) },
  });
  await app.waitFor(TERMINAL, { timeout: 20000 });
  await app.wait(1500);
  await app.type(
    TERMINAL,
    `printf '\\033]7501;state=working:app=claude-code:msg=${MSG}\\007\\033]7501;state=working:app=claude-code:id=task1:title=${TITLE}\\007'; sleep 20`,
  );
  await app.keyboard.press("enter");
  await app.press("id:toolbar-activity");
  await app.waitFor("text:Reviewing changes", { timeout: 8000 });
  await app.type("id:activity-filter", "Reviewing");
  await app.waitFor("text:Reviewing changes", { timeout: 4000 });
  expect(app.shows("text:Reviewing changes")).toBe(true);
  await app.type("id:activity-filter", "nomatch");
  await app.waitFor("text:No matching activity", { timeout: 4000 });
  app.dispose();
}, 60000);

test("Activity opens just under its button in the sidebar", async () => {
  for (const paneStyle of ["comfortable", "compact"]) {
    const app = await open("../App.tsx", {
      width: 1302,
      height: 760,
      platform: "macos",
      storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7, toolbarLayout: "left", sidebarVisible: true, paneStyle }) },
    });
    await app.waitFor("id:session-sidebar", { timeout: 20000 });
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover", { timeout: 5000 });
    const eye = app.layout("id:toolbar-activity")!;
    expect(app.layout("id:activity-popover")!.y - (eye.y + eye.height)).toBe(4);
    app.dispose();
  }
}, 60000);

test("an idle pane with a bell stays reachable after adding grouped Agent Status", async () => {
  const app = await open("../App.tsx", {
    width: 1080, height: 680, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, revision: 9, includeIdle: true,
      agentStatusEnabled: true, toolbarLayout: "above", playSounds: false, systemNotifications: false,
    }) },
  });
  try {
    await app.waitFor(TERMINAL, { timeout: 20000 });
    // Several tests share one server. Start a shell of our own for the bell.
    const tabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("role:tab") === tabs + 1);
    await app.type(TERMINAL, "sleep 3; printf '\\033]2;Bell check\\007\\007'; exec cat");
    await app.keyboard.press("enter");
    await app.press("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("role:tab") === tabs + 2);
    await app.press("id:toolbar-activity");
    await app.waitFor("text:Bells", { timeout: 8500 });
    await app.waitFor("id:activity-popover >> text:Bell check");
    await app.type("id:activity-filter", "Bell check");
    await app.keyboard.press("enter");
    await app.waitUntil(() => !app.count("id:activity-popover"));
    await app.waitFor("id:pane-title >> text:Bell check");
  } finally { app.dispose(); }
}, 30000);
