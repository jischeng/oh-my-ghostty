// Settings ▸ General ▸ App Icon: the chosen icon is saved and becomes the
// app's mark (and, in a real window, the taskbar's).
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/app-icon.test.tsx
//   (add --target windows to see the taskbar take it)

import { expect, open, test } from "nsh/test";

test("Picking an icon saves it and checks it", async () => {
  const app = await open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7, appIcon: "green-black" }) },
  });
  await app.waitFor("id:toolbar-palette", { timeout: 20000 });
  await app.press("id:toolbar-palette");
  await app.type("id:palette-input", "settings");
  await app.press("id:palette-row-app.settings");
  await app.waitFor("id:settings-nav-general", { timeout: 10000 });
  await app.press("id:settings-nav-general");
  await app.waitFor("id:app-icon-picker", { timeout: 10000 });

  // OMG is the default; a saved Green Black was the earlier one.
  expect(app.count("id:app-icon-omg")).toBe(1);
  expect(app.count("id:app-icon-picker")).toBe(1);
  expect(app.accessibility("id:app-icon-omg")?.checked).toBe("true");

  await app.press("id:app-icon-blue-black");
  await app.waitUntil(() => app.accessibility("id:app-icon-blue-black")?.checked === "true", { timeout: 5000 });
  expect(app.accessibility("id:app-icon-omg")?.checked).toBe("false");
  await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").appIcon === "blue-black", { timeout: 5000 });
});
