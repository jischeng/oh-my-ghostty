import { expect, open, test } from "nsh/test";
import { filterHistory } from "../src/extensions/agent-sessions/model";
import { agentSettings } from "./agent-sessions.fixture";

const box = "id:agent-history-search";
const first = "id:agent-resume-0";
const more = "id:agent-history-more";

test("history search combines Unicode title, id and date while preserving the original item", () => {
  const items = [
    { id: "a19", title: "Fix 登录", updated: "2026-12-29" },
    { id: "x20", title: "ＦＩＸ 标签", updated: "2026-12-30" },
  ];
  expect(filterHistory(items, " ")).toBe(items);
  expect(filterHistory(items, "fix 标签 12-30 X2")[0]).toBe(items[1]);
  expect(filterHistory(items, "登录 12-30")).toEqual([]);
  expect(filterHistory(items, "[.*]")).toEqual([]);
});

async function history() {
  const app = await open("../App.tsx", {
    platform: "macos", width: 990, height: 670, storage: agentSettings(),
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.press("id:agent-sessions-toggle");
  await app.waitFor("id:agent-input");
  await app.waitFor("id:agent-model-chip");
  await app.type("id:agent-input", "unsent draft");
  await app.press("id:agent-show-history");
  await app.waitFor(first, { timeout: 10000 });
  return app;
}

test("filters loaded ACP pages without sending the query or crossing project boundaries", async () => {
  const app = await history();
  try {
    await app.type(box, "foreign");
    await app.waitFor("id:agent-history-empty");
    expect(app.count(first)).toBe(0);
    await app.press("id:agent-history-clear");
    await app.type(box, "second 2026-12-30");
    expect(app.count(first)).toBe(0);
    await app.press(more);
    await app.waitFor(first);
    expect(app.value(box)).toBe("second 2026-12-30");
    expect(app.texts(first).join(" ")).toContain("发布记录");
    expect(app.count("id:agent-resume-1")).toBe(0);
    expect(app.count(more)).toBe(0);
    expect(JSON.stringify(app.storage())).not.toContain("second 2026-12-30");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-user");
    expect(app.texts("id:agent-user").join(" ")).toContain("Review the release");
    expect(app.value("id:agent-input")).toBe("");
    expect(app.count("id:agent-approval")).toBe(0);
  } finally { app.dispose(); }
}, 35000);

test("Escape clears the filter first; a late second page cannot reopen a dismissed search", async () => {
  const app = await history();
  try {
    await app.type(box, "release");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.value(box) === "");
    expect(app.count(first)).toBe(1);
    await app.press(more);
    await app.press("id:agent-history-back");
    await app.waitFor("id:agent-input");
    await app.wait(420);
    expect(app.count(box)).toBe(0);
    expect(app.value("id:agent-input")).toBe("unsent draft");
    await app.press("id:agent-show-history");
    await app.waitFor(first);
    expect(app.value(box)).toBe("");
    await app.keyboard.press("escape");
    await app.waitFor("id:agent-input");
    expect(app.value("id:agent-input")).toBe("unsent draft");
  } finally { app.dispose(); }
}, 35000);
