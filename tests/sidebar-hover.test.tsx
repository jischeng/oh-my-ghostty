import { expect, open, test } from "nsh/test";

test("hover reveals Close without shifting or selecting an inactive long title", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false,
      revision: 9, language: "en", toolbarLayout: "left", closeConfirm: "never" }) },
  });
  try {
    const title = "调研 iOS 终端应用 oh-my-ghostty-nex";
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.press("id:toolbar-palette");
    await app.type("id:palette-input", "rename tab");
    await app.press("id:palette-row-tab.rename");
    await app.type("id:palette-input", title);
    await app.keyboard.press("enter");
    await app.waitFor("role:tab[" + title + "]");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitFor("id:sidebar-tab-1");
    const name = "text:" + title;
    await app.hover("id:toolbar-new-tab");
    const before = app.layout(name)!;
    await app.hover("id:sidebar-tab-0");
    await app.waitFor("id:sidebar-tab-close-0");
    expect(app.layout(name)!.width).toBe(before.width);
    expect(app.layout(name)!.x).toBe(before.x);
    await app.hover("id:sidebar-tab-close-0");
    expect(app.accessibility("id:sidebar-tab-1")?.selected).toBe(true);
    await app.hover("id:toolbar-new-tab");
    await app.waitUntil(() => app.count("id:sidebar-tab-close-0") === 0);
    expect(app.layout(name)!.width).toBe(before.width);
  } finally { app.dispose(); }
}, 30000);
