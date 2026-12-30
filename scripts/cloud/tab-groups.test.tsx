// omg-dev test-gui scripts/cloud/tab-groups.test.tsx
// Also runs on the macOS host with --target macos --headless.
import { expect, open, test } from "nsh/test";

test("switch groups in the native sidebar without moving the terminal", async () => {
  const app = await open("../../App.tsx", {
    width: 1080, height: 640,
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, askFullDiskAccess: false, keymap: "default", sidebarVisible: true, revision: 9,
    }) },
  });
  const shot = async (name: string) => {
    await app.wait(350);
    const png = await app.screenshot(`.nsh/tab-groups-${name}.png`);
    expect(png.length).toBeGreaterThan(1024);
  };
  const rename = async (name: string) => {
    await app.keyboard.press("mod+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "rename tab");
    await app.waitFor("id:palette-row-tab.rename");
    await app.press("id:palette-row-tab.rename");
    await app.type("id:palette-input", name);
    await app.press("id:palette-row-rename");
    await app.waitFor(`role:tab[${name}]`);
  };
  const enter = async (name: string) => {
    await app.waitFor("id:tab-group-inline-input");
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", name);
    await app.press("id:tab-group-save");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.waitFor("id:tab-group-picker");
    const edge = app.layout("id:pane-area")!.x;
    await rename("Editor");
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitUntil(() => app.count("role:tab") === 2);
    await rename("Build");
    await app.type("id:pane-terminal", "project=sidebar; echo ready");
    await app.keyboard.press("enter");
    await app.press("id:tab-group-picker");
    await app.waitFor("id:tab-group-popover");
    await app.waitFor("id:tab-group-rename");
    await app.press("id:tab-group-rename");
    await enter("Work");
    await shot("01-work");
    await app.press("id:tab-group-picker");
    await app.waitFor("id:tab-group-new");
    await app.press("id:tab-group-new");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    await app.waitFor("id:empty-session-new-tab");
    await shot("02-empty");
    await app.press("id:empty-session-new-tab");
    await app.waitFor("id:pane-terminal");
    await rename("Reading");
    await shot("03-personal");
    await app.press("id:tab-group-picker");
    await app.waitFor("id:tab-group-row-0");
    await shot("04-picker");
    await app.press("id:tab-group-row-0");
    await app.waitFor("role:tab[Build]");
    expect(app.count("id:tab-group-last")).toBe(0);
    for (let i = 0; i < 8; i++) {
      await app.keyboard.press("mod+shift+j");
      const expected = i % 2 === 0 ? "Reading" : "Build";
      await app.waitUntil(() => app.accessibility(`role:tab[${expected}]`)?.selected === true);
      expect(app.count("role:tab")).toBe(i % 2 === 0 ? 1 : 2);
      expect(app.layout("id:pane-area")!.x).toBe(edge);
    }
    await app.type("id:pane-terminal", "echo $project");
    await app.keyboard.press("enter");
    await shot("05-return");
    await app.drag("id:sidebar-resize", { x: -120, y: 0 });
    await app.waitUntil(() => app.layout("id:session-sidebar")?.width === 180);
    await app.press("id:tab-group-picker");
    await app.waitFor("id:tab-group-rename");
    await app.press("id:tab-group-rename");
    await enter("Workspace with a very long folder name");
    const capsule = app.layout("id:tab-group-capsule")!;
    const footer = app.layout("id:sidebar-footer")!;
    const settingsBtn = app.layout("id:sidebar-settings")!;
    const newTab = app.layout("id:toolbar-new-tab")!;
    expect(app.count("id:tab-group-last")).toBe(0);
    expect(app.count("id:tab-group-dock")).toBe(0);
    expect(app.count("id:sidebar-new-session")).toBe(0);
    expect(app.count("id:toolbar-new-menu")).toBe(0);
    expect(capsule.y >= footer.y - 1).toBe(true);
    expect(capsule.y + capsule.height <= footer.y + footer.height + 1).toBe(true);
    expect(settingsBtn.x + settingsBtn.width < capsule.x).toBe(true);
    expect(capsule.x + capsule.width <= 180).toBe(true);
    expect(newTab.x + newTab.width <= 180).toBe(true);
    await shot("06-narrow");
    await app.hover("id:tab-group-picker");
    await app.wait(650);
    await shot("07-name");
  } finally { app.dispose(); }
}, 120000);
