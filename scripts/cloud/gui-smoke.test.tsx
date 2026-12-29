// Real Linux GTK4 GUI interactive smoke & screenshot test (runs under Xvfb via
// `omg-dev gui-smoke` or `nsh test scripts/cloud/gui-smoke.test.tsx --target linux --headless`).

import { expect, open, test } from "nsh/test";

const OUT = ".nsh/gui-smoke";

function assertPng(bytes: Uint8Array, label: string) {
  expect(bytes.length).toBeGreaterThan(1024);
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    throw new Error(`${label} screenshot is not a valid PNG`);
  }
}

test("Linux GTK4 real window: terminal, split, palette, settings, and screenshots", async () => {
  const app = await open("../../App.tsx", {
    width: 1280,
    height: 760,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        keymap: "default",
        sidebarVisible: false,
        revision: 8,
      }),
    },
  });

  await app.waitFor("id:pane-terminal", { timeout: 25000 });
  await app.wait(1000);

  // Type a real shell command into the terminal so the screenshot proves live PTY rendering.
  await app.type("id:pane-terminal", "echo OMG_CLOUD_LINUX_GUI_OK");
  await app.keyboard.press("enter");
  await app.wait(800);
  const mainShot = await app.screenshot(`${OUT}/01-main.png`);
  assertPng(mainShot, "01-main");

  // Split pane and verify two live panes + hover behavior.
  await app.press("label:Split Right (Ctrl+Shift+D)");
  await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10000 });
  await app.wait(800);
  await app.hover("id:pane-terminal >> nth=0");
  await app.waitUntil(() => app.count("id:pane-close") === 2, { timeout: 5000 });
  const splitShot = await app.screenshot(`${OUT}/02-split.png`);
  assertPng(splitShot, "02-split");

  // Open Command Palette and filter commands.
  await app.press("id:toolbar-palette");
  await app.waitFor("id:palette-input", { timeout: 5000 });
  await app.type("id:palette-input", "splr");
  await app.wait(500);
  const paletteShot = await app.screenshot(`${OUT}/03-palette.png`);
  assertPng(paletteShot, "03-palette");

  // Open Settings window and screenshot it.
  await app.clear("id:palette-input");
  await app.type("id:palette-input", "settings");
  await app.press("id:palette-row-app.settings");
  await app.wait(1200);
  const settings = app.window("settings");
  const settingsShot = await settings.screenshot(`${OUT}/04-settings.png`);
  assertPng(settingsShot, "04-settings");
}, 120000);
