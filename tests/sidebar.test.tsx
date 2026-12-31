// The sidebar's edge drags it wider or narrower, and the width is kept.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/sidebar.test.tsx

import { expect, open, test } from "nsh/test";

test("workspace actions collapse and reopen a group without changing the terminal", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 960, height: 640,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, language: "zh-CN", toolbarLayout: "left", revision: 10, closeConfirm: "never" }) },
  });
  try {
    await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
    await app.press("id:toolbar-new-tab");
    const labels = (app.menu() ?? []).map(item => item.label);
    expect(labels[0]).toBe("新建标签页");
    expect(labels).toContain("新建会话");
    expect(labels).toContain("新建标签组");
    await app.closeMenu();
    const title = "id:sidebar-session-0";
    const before = app.layout(title)!;
    await app.hover(title);
    await app.waitFor("id:sidebar-session-new-0");
    expect(app.layout(title)!.width).toBe(before.width);
    expect(app.layout(title)!.x).toBe(before.x);
    const sessionCreate = app.layout("id:sidebar-session-new-0")!;
    const sessionStyle = app.viewStyle("id:sidebar-session-new-0");
    expect(sessionCreate.width).toBe(24);
    expect(sessionCreate.height).toBe(24);
    expect(sessionStyle?.cornerRadii).toHaveLength(4);
    expect(sessionStyle?.cornerRadii?.every((r) => r >= 12)).toBe(true);
    expect(app.accessibility("id:sidebar-session-new-0")?.label).toBe("在此会话新建标签页");
    await app.press("id:sidebar-session-0-fold");
    await app.waitUntil(() => !app.count("id:sidebar-tab-0"));
    expect(app.count("id:pane-terminal")).toBe(1);
    await app.hover("id:sidebar-session-0");
    await app.press("id:sidebar-session-new-0");
    await app.waitFor("id:sidebar-tab-1");
    expect(app.count("role:tab")).toBe(2);
    await app.keyboard.press("cmd+alt+w");
    await app.waitUntil(() => app.count("role:tab") === 1);
  } finally { app.dispose(); }
}, 30000);

test("dragging the sidebar's edge resizes it, within its bounds", async () => {
  const app = await open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 4 }) },
  });
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  expect(app.layout("id:session-sidebar")!.width).toBe(260);
  await app.drag("id:sidebar-resize", { x: 60, y: 0 }, { hold: 120 });
  await app.waitUntil(() => app.layout("id:session-sidebar")!.width === 320, { timeout: 5000 });
  // The width follows the pointer while dragging; it is kept once the button is let go.
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"]).sidebarWidth === 320, { timeout: 5000 });
  // Never narrower than its minimum.
  await app.drag("id:sidebar-resize", { x: -400, y: 0 }, { hold: 120 });
  await app.waitUntil(() => app.layout("id:session-sidebar")!.width === 180, { timeout: 5000 });
});

test("narrowing the macOS sidebar hides secondary titlebar buttons instead of clipping +", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, sidebarWidth: 180, revision: 7 }) },
  });
  await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
  expect(app.shows("id:hide-sidebar")).toBe(true);
  expect(app.shows("id:toolbar-new-tab")).toBe(true);
  expect(app.count("id:toolbar-new-menu")).toBe(0);
  expect(app.shows("id:toolbar-activity")).toBe(false);
  expect(app.shows("id:toolbar-palette")).toBe(false);
});

test("holding Cmd reveals Rex-style ⌘1..⌘9 jump badges across sessions in the active Tab Group", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 9,
        animationStyle: "off",
        closeConfirm: "never",
        language: "en",
        showTabNumbers: false,
      }),
    },
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    // Pure Rex top bar at default 260px width: single [+] button (no chevron) beside
    // Activity and Command Palette; Tab Group logo capsule sits in the bottom-right footer.
    expect(app.shows("id:hide-sidebar")).toBe(true);
    expect(app.shows("id:toolbar-activity")).toBe(true);
    expect(app.shows("id:toolbar-palette")).toBe(true);
    expect(app.shows("id:toolbar-new-tab")).toBe(true);
    expect(app.count("id:toolbar-new-menu")).toBe(0);
    expect(app.count("id:tab-group-dock")).toBe(0);
    expect(app.count("id:sidebar-new-session")).toBe(0);
    await app.waitFor("id:tab-group-capsule");
    await app.waitFor("id:tab-group-picker");
    const footerBox = app.layout("id:sidebar-footer")!;
    const settingsBox = app.layout("id:sidebar-settings")!;
    const capsuleBox = app.layout("id:tab-group-capsule")!;
    expect(capsuleBox.y).toBeGreaterThanOrEqual(footerBox.y - 1);
    expect(capsuleBox.y + capsuleBox.height).toBeLessThanOrEqual(footerBox.y + footerBox.height + 1);
    expect(capsuleBox.x).toBeGreaterThan(settingsBox.x + settingsBox.width);
    expect(capsuleBox.x + capsuleBox.width).toBeLessThanOrEqual(260);
    // Single top [+] creation menu consolidates New Tab (first), New Session, and New Tab Group.
    await app.press("id:toolbar-new-tab");
    const menuLabels = (app.menu() ?? []).map((m) => m.label);
    expect(menuLabels[0]).toBe("New Tab");
    expect(menuLabels).toContain("New Session");
    expect(menuLabels).toContain("New Tab Group");
    await app.closeMenu();
    // Single-host mode (0 managed remote hosts): renders flat with zero `This Mac` chrome.
    expect(app.count("id:sidebar-host-local")).toBe(0);

    // Split tab 0 so it shows a pane count badge ("2") at rest.
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count("id:pane-terminal") === 2);
    await app.waitFor("id:sidebar-tab-panes-0");
    // Add a second tab in session 0 and a second session with 1 tab -> 3 tabs across 2 sessions.
    await app.keyboard.press("cmd+t");
    await app.waitUntil(() => app.count("role:tab") === 2);
    await app.keyboard.press("cmd+shift+n");
    await app.waitFor("id:sidebar-session-1");
    await app.waitUntil(() => app.count("role:tab") === 3);

    // At rest (showTabNumbers: false), no jump badges are shown and split pane count is visible.
    expect(app.count("id:sidebar-tab-jump-1")).toBe(0);
    expect(app.shows("id:sidebar-tab-panes-0")).toBe(true);

    // Hold Cmd: ⌘1, ⌘2, ⌘3 keycaps appear across both sessions and take precedence over pane count.
    await app.keyboard.down("mod");
    await app.hover("id:workspace");
    await app.waitFor("id:sidebar-tab-jump-1");
    expect(app.texts("id:sidebar-tab-jump-1")).toEqual(["⌘1"]);
    expect(app.texts("id:sidebar-tab-jump-2")).toEqual(["⌘2"]);
    expect(app.texts("id:sidebar-tab-jump-3")).toEqual(["⌘3"]);
    expect(app.count("id:sidebar-tab-panes-0")).toBe(0);

    // Releasing Cmd hides all jump badges and restores the pane count cleanly.
    await app.keyboard.up("mod");
    await app.hover("id:sidebar-list");
    await app.waitUntil(() => app.count("id:sidebar-tab-jump-1") === 0);
    expect(app.count("id:sidebar-tab-jump-2")).toBe(0);
    expect(app.count("id:sidebar-tab-jump-3")).toBe(0);
    expect(app.shows("id:sidebar-tab-panes-0")).toBe(true);

    // Jump across sessions with ⌘1 and ⌘3, then clean up extra tabs/splits for subsequent tests.
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => app.accessibility("id:sidebar-session-0")?.selected === true && app.count("id:pane-terminal") === 2);
    await app.keyboard.press("cmd+3");
    await app.waitUntil(() => app.accessibility("id:sidebar-session-1")?.selected === true && app.count("id:pane-terminal") === 1);
    await app.keyboard.press("cmd+alt+w"); // closes session 1's only tab
    await app.waitUntil(() => app.count("role:tab") === 2 && app.count("id:sidebar-session-1") === 0);
    await app.keyboard.press("cmd+2");
    await app.waitUntil(() => app.accessibility("id:sidebar-tab-1")?.selected === true);
    await app.keyboard.press("cmd+alt+w"); // closes tab 1
    await app.waitUntil(() => app.count("role:tab") === 1);
    await app.keyboard.press("cmd+w"); // closes split pane
    await app.waitUntil(() => app.count("id:pane-terminal") === 1);
  } finally {
    app.dispose();
  }
}, 45000);

test("numbered tabs follow selection in a scrolling sidebar and a crowded tab bar", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 520, height: 340,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, revision: 9, animationStyle: "off", showTabNumbers: true,
    }) },
  });
  try {
    await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
    for (let i = 1; i < 12; i++) {
      await app.keyboard.press("cmd+t");
      await app.waitUntil(() => app.accessibility(`id:sidebar-tab-${i}`)?.selected === true);
    }
    const visible = (id: string) => app.layout("id:" + id)?.clipped === false;
    expect(visible("sidebar-tab-11")).toBe(true);
    expect(visible("sidebar-tab-0")).toBe(false);
    // Holding Cmd on 12 tabs labels the last tab (12th) as ⌘9, matching Rex.
    await app.keyboard.down("mod");
    await app.hover("id:workspace");
    await app.waitFor("id:sidebar-tab-jump-9");
    expect(app.texts("id:sidebar-tab-jump-9")).toEqual(["⌘9"]);
    await app.keyboard.up("mod");
    await app.hover("id:sidebar-list");
    await app.waitUntil(() => app.count("id:sidebar-tab-jump-9") === 0);
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => visible("sidebar-tab-0"));
    expect(app.texts("id:sidebar-session-count-0")).toEqual(["12"]);
    await app.keyboard.press("cmd+9");
    await app.waitUntil(() => visible("sidebar-tab-11"));
    await app.press("id:hide-sidebar");
    await app.waitUntil(() => visible("tab-number-11"));
    expect(app.texts("id:tab-number-11")).toEqual(["12"]);
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => visible("tab-0"));
    expect(visible("tab-11")).toBe(false);
    await app.keyboard.press("cmd+9");
    await app.waitUntil(() => visible("tab-11"));
    expect(app.count("id:pane-terminal")).toBe(1);
  } finally { app.dispose(); }
}, 45000);

test("shared drawer motion slides the right inspector cleanly and unmounts on close", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 9,
        animationStyle: "snappy",
        inspectorVisible: false,
      }),
    },
  });
  try {
    await app.waitFor("id:sidebar-tab-0", { timeout: 20000 });
    expect(app.count("id:inspector")).toBe(0);
    // Open right sidebar via shortcut and confirm it reaches full width.
    await app.keyboard.press("cmd+shift+b");
    await app.waitFor("id:inspector-header", { timeout: 5000 });
    await app.waitUntil(() => (app.layout("id:inspector")?.width ?? 0) === 348, { timeout: 5000 });
    // Close right sidebar and confirm it unmounts cleanly after its exit slide.
    await app.keyboard.press("cmd+shift+b");
    await app.waitUntil(() => app.count("id:inspector") === 0, { timeout: 5000 });
    expect(app.count("id:git-inspector")).toBe(0);
  } finally {
    app.dispose();
  }
}, 45000);

test("sidebar shows persistent managed remote hosts beside This Mac and cleanly switches into Inbox mode", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        askFullDiskAccess: false,
        revision: 10,
        animationStyle: "off",
        sshFavorites: ["cloud"],
      }),
    },
  });
  try {
    await app.waitFor("id:session-sidebar", { timeout: 20000 });
    // With >= 1 managed remote host, `This Mac` + persistent `cloud` appear even at 0 remote tabs.
    await app.waitFor("id:sidebar-host-local", { timeout: 10000 });
    await app.waitFor("id:sidebar-host-cloud", { timeout: 10000 });
    await app.waitFor("id:sidebar-host-empty-cloud", { timeout: 10000 });
    expect(app.shows("id:sidebar-tab-0")).toBe(true);

    // Tab Group logo capsule sits directly in the bottom-right footer (no GroupDock row).
    await app.waitFor("id:tab-group-capsule");
    expect(app.count("id:tab-group-dock")).toBe(0);
    expect(app.count("id:sidebar-new-session")).toBe(0);

    // Local host, remote host, and session creation share the same round 24 pt
    // hover container geometry.
    await app.hover("id:sidebar-host-local");
    await app.waitFor("id:sidebar-host-local-new");
    const localHostStyle = app.viewStyle("id:sidebar-host-local-new")!;
    const localHostBox = app.layout("id:sidebar-host-local-new")!;
    await app.hover("id:sidebar-host-cloud");
    await app.waitFor("id:sidebar-host-new-cloud");
    const remoteHostStyle = app.viewStyle("id:sidebar-host-new-cloud")!;
    const remoteHostBox = app.layout("id:sidebar-host-new-cloud")!;
    await app.hover("id:sidebar-session-0");
    await app.waitFor("id:sidebar-session-new-0");
    const sessionStyle = app.viewStyle("id:sidebar-session-new-0")!;
    const sessionBox = app.layout("id:sidebar-session-new-0")!;
    for (const box of [localHostBox, remoteHostBox, sessionBox]) {
      expect(box.width).toBe(24);
      expect(box.height).toBe(24);
    }
    for (const style of [localHostStyle, remoteHostStyle, sessionStyle]) {
      expect(style.cornerRadii).toHaveLength(4);
      expect(style.cornerRadii!.every((r) => r >= 12)).toBe(true);
    }
    expect(localHostStyle.backgroundColor).toBe(sessionStyle.backgroundColor);
    expect(remoteHostStyle.backgroundColor).toBe(sessionStyle.backgroundColor);
    const hoverCreate = async (row: string, button: string) => {
      await app.hover(row);
      await app.waitFor(button);
      await app.hover(button);
      return app.viewStyle(button)?.backgroundColor;
    };
    const localHover = await hoverCreate("id:sidebar-host-local", "id:sidebar-host-local-new");
    const remoteHover = await hoverCreate("id:sidebar-host-cloud", "id:sidebar-host-new-cloud");
    const sessionHover = await hoverCreate("id:sidebar-session-0", "id:sidebar-session-new-0");
    expect(localHover).toBeDefined();
    expect(remoteHover).toBe(localHover);
    expect(sessionHover).toBe(localHover);

    // Toggling Inbox swaps sidebar body to InboxSidebar and hides host sections cleanly.
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-sidebar", { timeout: 5000 });
    expect(app.count("id:sidebar-host-cloud")).toBe(0);
    expect(app.shows("id:tab-group-capsule")).toBe(true);

    // Toggling Inbox off restores host sections cleanly.
    await app.press("id:toolbar-activity");
    await app.waitFor("id:sidebar-host-cloud", { timeout: 5000 });
    expect(app.count("id:inbox-sidebar")).toBe(0);
  } finally {
    app.dispose();
  }
}, 45000);
