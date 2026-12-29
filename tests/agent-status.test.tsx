import { expect, open, test } from "nsh/test";
import { entries, stillHere } from "../src/extensions/agent-status/model";
import type { Model, PaneInfo } from "../src/nex/types";

const connected = { state: "connected", generation: 3 } as const;
function pane(id: number, activity: PaneInfo["activity"], remote = false): PaneInfo {
  return {
    id, name: null, title: "untrusted terminal title", cwd: "/same", program: "agent",
    pid: null, cols: 80, rows: 24, exited: null, activity, activity_message: "review",
    progress: null, bell: false, owner: null, last_output_ms: 1, at_prompt: false,
    context: { state: "Ready", generation: "g" + id, location: remote ? { Ssh: { host: "build", session: "p" + id } } : "Local" },
  };
}
function fixture(): Model {
  const panes: PaneInfo[] = [
    pane(1, "Done"), pane(2, "Blocked"), pane(3, "Error", true),
    { ...pane(4, "Working", true), cwd: "/other", progress: 43 },
    pane(5, "Idle"), { ...pane(6, "Idle"), progress: 0 }, { ...pane(7, "Working"), exited: 1 },
  ];
  return { version: 1, panes, sessions: [{
    id: 1, name: "project", created_at: 1, last_active_at: 1, active_tab: 1, hidden: [],
    tabs: panes.map((p) => ({ id: p.id, name: null, layout: { Pane: p.id }, focused: p.id, floats: [], zoomed: null, muted: false })),
  }] };
}

test("activity groups separate hosts at the same path and do not include terminal titles, idle or exited panes", () => {
  const m = fixture();
  const projects = entries(m, connected, "project");
  expect(projects.filter((p) => p.heading).length).toBe(3);
  expect(projects.map((p) => p.pane)).toEqual([2, 6, 1, 3, 4]);
  expect(projects[1]!.progress).toBe(0);
  expect(projects[4]!.progress).toBe(43);
  expect(JSON.stringify(projects)).not.toContain("untrusted");
  const hosts = entries(m, connected, "host");
  expect(hosts.filter((p) => p.heading).length).toBe(2);
  expect(hosts.map((p) => p.activity)).toEqual(["Blocked", "Working", "Done", "Error", "Working"]);
});

test("a detached, moved, offline or replaced pane is not a jump target", () => {
  const m = fixture();
  const row = entries(m, connected, "host").find((p) => p.pane === 3)!;
  expect(stillHere(row, m, connected)).toBe(true);
  expect(stillHere(row, m, { ...connected, generation: 4 })).toBe(false);
  expect(entries(m, { ...connected, state: "disconnected" }, "host")).toEqual([]);
  const p = m.panes[2]!;
  p.context.state = "Reconnecting";
  expect(entries(m, connected, "host").some((p) => p.pane === 3)).toBe(false);
  p.context.state = "Ready";
  p.context.generation = "replacement";
  expect(stillHere(row, m, connected)).toBe(false);
  p.context.generation = row.generation;
  p.context.location = { Ssh: { host: "other", session: "p3" } };
  expect(stillHere(row, m, connected)).toBe(false);
  p.context.location = "Unknown";
  expect(entries(m, connected, "project").some((p) => p.pane === 3)).toBe(false);
  const fresh = fixture();
  fresh.sessions[0]!.tabs.splice(2, 1);
  expect(stillHere(row, fresh, connected)).toBe(false);
  expect(entries(fresh, connected, "host").some((p) => p.pane === 3)).toBe(false);
});

test("real OSC reports, original pane focus, Quota and Activity survive enabling and disabling Agent Status", async () => {
  const key = "nex.settings.v1";
  const app = await open("../App.tsx", {
    width: 1120, height: 720, platform: "macos",
    storage: { [key]: JSON.stringify({ onboarded: true, revision: 9, toolbarLayout: "above", inspectorWidth: 268 }) },
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.type("id:pane-terminal", "cd /tmp; printf '\\033]7501;state=working:app=codex:title=UmV2aWV3IGNhY2hl:msg=VGVzdGluZw==\\007\\033]9;4;1;43\\007Private screen text'; cat");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/tmp"));
    await app.press("id:toolbar-new-tab");
    await app.waitFor("id:tab-1");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:agent-status-enabled");
    await app.waitUntil(() => JSON.parse(app.storage()[key]).agentStatusEnabled === true);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "agent status");
    await app.press("id:palette-row-view.toggleAgentStatus");
    await app.waitFor("id:agent-status-list");
    expect(app.texts("id:agent-status-list").join(" ")).not.toContain("Private screen text");
    await app.waitFor("text:43%");
    await app.press("Host");
    await app.waitFor("text:Local  (1)");
    await app.press("label:Go to Review cache · Local");
    await app.waitUntil(() => app.count("id:inspector") === 0);
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/tmp"));
    await app.press("id:agent-status-toggle");
    await app.press("Quota");
    await app.waitFor("id:agent-quota-inspector");
    expect(app.count("id:agent-status-list")).toBe(0);
    await app.press("Agents");
    await app.waitFor("id:agent-status-list");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-plugins");
    await app.press("id:settings-nav-plugins");
    await app.press("id:agent-status-enabled");
    await app.waitUntil(() => app.count("id:agent-status-inspector") === 0);
    await app.waitUntil(() => JSON.parse(app.storage()[key]).agentStatusEnabled === false);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    await app.keyboard.press("escape");
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "agent status");
    expect(app.count("id:palette-row-view.toggleAgentStatus")).toBe(0);
    expect(JSON.stringify(app.storage())).not.toContain("Private screen text");
  } finally { app.dispose(); }
}, 55000);
