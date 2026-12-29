import { expect, open, test } from "nsh/test";
import { createActivityIcon, validIconId } from "../src/state/appIconPolicy";
import type { Activity, Model } from "../src/nex/types";

const key = "nex.settings.v1";

test("the picker replaces every legacy colour with OMG and saves an explicit choice", async () => {
  const app = await open("../App.tsx", {
    platform: "windows",
    width: 1200,
    height: 720,
    storage: { [key]: JSON.stringify({ onboarded: true, revision: 9, appIcon: "blue-black" }) },
  });
  try {
    await app.waitFor("id:sidebar-settings", { timeout: 20000 });
    await app.press("id:sidebar-settings");
    await app.waitFor("id:app-icon-picker");
    expect(app.count("id:app-icon-blue-black")).toBe(0);
    expect(app.count("id:app-icon-green-black")).toBe(0);
    expect(app.accessibility("role:radio[Default]")?.checked).toBe("true");
    for (const icon of ["omg", "omg-success", "omg-error", "omg-asking"]) {
      expect(app.count(`id:app-icon-${icon}`)).toBe(1);
    }
    await app.press("id:activity-app-icon");
    const saved = () => JSON.parse(app.storage()[key] ?? "{}");
    await app.waitUntil(() => saved().activityAppIcon === false);
    expect(saved().appIcon).toBe("omg");
    await app.press("role:radio[Waiting]");
    await app.waitUntil(() => saved().appIcon === "omg-asking");
    expect(app.accessibility("role:radio[Default]")?.checked).toBe("false");
    expect(app.accessibility("role:radio[Waiting]")?.checked).toBe("true");
  } finally { app.dispose(); }
});

test("activity priority, acknowledgement, muting and closed panes", () => {
  for (const old of ["green-gray", "purple-glass", "yellow-black", "green-black", "", null]) {
    expect(validIconId(old)).toBe("omg");
  }
  expect(validIconId("omg-error")).toBe("omg-error");
  const model = {
    sessions: [
      { tabs: [{ layout: { Pane: 1 }, floats: [{ pane: 2 }] }] },
      { tabs: [{ layout: { Pane: 3 } }, { layout: { Pane: 4 }, muted: true }] },
    ],
    panes: [
      { id: 1, activity: "Done" }, { id: 2, activity: "Error" },
      { id: 3, activity: "Blocked" }, { id: 4, activity: "Blocked" },
    ],
  } as Model;
  const resolve = createActivityIcon();
  const all = () => true;
  expect(resolve(model, null, all)).toBe("omg-asking");
  expect(resolve(model, 3, all)).toBe("omg-error");
  expect(resolve(model, null, all)).toBe("omg-error");
  expect(resolve(model, 2, all)).toBe("omg-success");
  expect(resolve(model, 1, all)).toBe(null);
  model.panes[2].activity_message = "another question";
  expect(resolve(model, 1, all)).toBe("omg-asking");
  expect(resolve(model, 1, (a: Activity) => a !== "Blocked")).toBe(null);
  model.panes[2].exited = 0;
  expect(resolve(model, null, all)).toBe(null);
  model.panes[1].activity = "Working";
  expect(resolve(model, null, all)).toBe(null);
  model.panes[1].activity = "Error";
  expect(resolve(model, null, all)).toBe("omg-error");
  model.sessions = [];
  expect(resolve(model, null, all)).toBe(null);
});
