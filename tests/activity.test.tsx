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

test("Activity switches the sidebar into Inbox mode (comfortable and compact) and opens popover in above layout", async () => {
  for (const paneStyle of ["comfortable", "compact"]) {
    const app = await open("../App.tsx", {
      width: 1302,
      height: 760,
      platform: "macos",
      storage: {
        "nex.settings.v1": JSON.stringify({
          onboarded: true,
          askFullDiskAccess: false,
          revision: 10,
          animationStyle: "off",
          toolbarLayout: "left",
          sidebarVisible: true,
          paneStyle,
        }),
      },
    });
    try {
      await app.waitFor("id:session-sidebar", { timeout: 20000 });
      await app.waitFor("id:sidebar-list", { timeout: 10000 });
      await app.waitFor("id:tab-group-capsule", { timeout: 10000 });
      expect(app.count("id:tab-group-dock")).toBe(0);

      // Clicking [👁] in sidebar switches the sidebar body cleanly to InboxSidebar.
      await app.press("id:toolbar-activity");
      await app.waitFor("id:inbox-sidebar", { timeout: 5000 });
      expect(app.count("id:activity-popover")).toBe(0);
      expect(app.count("id:sidebar-list")).toBe(0);
      expect(app.accessibility("id:toolbar-activity")?.selected).toBe(true);

      // Clicking [👁] again smoothly returns to normal Sessions view.
      await app.press("id:toolbar-activity");
      await app.waitFor("id:sidebar-list", { timeout: 5000 });
      expect(app.shows("id:tab-group-capsule")).toBe(true);
      expect(app.count("id:inbox-sidebar")).toBe(0);
      expect(app.accessibility("id:toolbar-activity")?.selected).toBe(false);

      // Opening via ⌘. and pressing Esc inside Inbox also returns smoothly to Sessions.
      await app.keyboard.press("cmd+.");
      await app.waitFor("id:inbox-sidebar", { timeout: 5000 });
      await app.keyboard.press("escape");
      await app.waitFor("id:sidebar-list", { timeout: 5000 });
      expect(app.count("id:inbox-sidebar")).toBe(0);
    } finally {
      app.dispose();
    }
  }

  // Above-toolbar layout keeps floating ActivityPopover anchored under its eye button.
  const above = await open("../App.tsx", {
    width: 1302,
    height: 760,
    platform: "macos",
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 10,
        animationStyle: "off",
        toolbarLayout: "above",
      }),
    },
  });
  try {
    await above.waitFor("id:toolbar-activity", { timeout: 20000 });
    await above.press("id:toolbar-activity");
    await above.waitFor("id:activity-popover", { timeout: 5000 });
    const eye = above.layout("id:toolbar-activity")!;
    expect(above.layout("id:activity-popover")!.y - (eye.y + eye.height)).toBe(4);
  } finally {
    above.dispose();
  }
}, 90000);

test("Sidebar Inbox tracks background Working -> Done transitions, lights the indicator dot, and exits on New Tab", async () => {
  const app = await open("../App.tsx", {
    width: 1200,
    height: 720,
    platform: "macos",
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 10,
        animationStyle: "off",
        toolbarLayout: "left",
        sidebarVisible: true,
        playSounds: false,
        systemNotifications: false,
      }),
    },
  });
  try {
    await app.waitFor(TERMINAL, { timeout: 20000 });
    // Several tests share one server (Test 1 runs `sleep 20` in tab 0).
    // Open a fresh shell tab of our own so the OSC 7501 command executes immediately.
    const initialTabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitUntil(() => app.count("role:tab") === initialTabs + 1, { timeout: 10000 });
    await app.wait(800);
    // Emit OSC 7501 Working -> Done on our fresh tab while switched away to a newer tab.
    await app.type(
      TERMINAL,
      `sleep 2; printf '\\033]7501;state=working:app=codex:title=${TITLE}\\007'; sleep 1; printf '\\033]7501;state=done:app=codex:title=${TITLE}\\007'; exec cat`,
    );
    await app.keyboard.press("enter");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitUntil(() => app.count("role:tab") === initialTabs + 2, { timeout: 10000 });

    // Background transition lights the quiet indicator dot on [👁] while Inbox is closed.
    await app.waitFor("id:toolbar-activity-dot", { timeout: 12000 });

    // Opening Inbox shows the finished run in Done and hides the closed-state dot.
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-sidebar", { timeout: 5000 });
    await app.waitFor("id:inbox-section-done", { timeout: 5000 });
    expect(app.count("id:toolbar-activity-dot")).toBe(0);
    expect(app.texts("id:inbox-section-done").join(" ")).toContain("Reviewing changes");

    // Pressing [+] -> New Tab cleanly exits Inbox mode and reveals the Sessions list.
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitFor("id:sidebar-list", { timeout: 5000 });
    expect(app.count("id:inbox-sidebar")).toBe(0);
    await app.waitUntil(() => app.count("role:tab") === initialTabs + 3, { timeout: 10000 });
  } finally {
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
