// The real app, embedded server, terminal panes and both tab layouts.
import { expect, open, test } from "nsh/test";
import { initialGroups, project, readGroups, reconcile, removeGroup, selectGroup, validName } from "../src/extensions/tab-groups/model";
import type { SessionInfo, TabInfo } from "../src/nex/types";

function session(id: number, tabs: number[]): SessionInfo {
  return {
    id, name: "Session " + id, active_tab: tabs[0] ?? 0, created_at: 1, last_active_at: 1, hidden: [],
    tabs: tabs.map(id => ({ id } as TabInfo)),
  };
}

test("tab IDs follow live tab moves, are retired on close and never cross servers", () => {
  const all = [session(1, [11, 12, 13]), session(2, [21])];
  const start = reconcile(initialGroups(), all, "first", true);
  expect(project(start, all, 1)).toBe(all);
  const saved = {
    ...start, groups: [{ id: 0, name: "Work", last: 11 }, { id: 1, name: "Break", last: 13 }],
    membership: { 11: 0, 12: 1, 13: 1, 21: 0 }, active: 1,
  };
  const s = reconcile(readGroups(JSON.stringify(saved)), all, "first", true);
  const ids = (rows: SessionInfo[]) => rows.map(row => row.tabs.map(t => t.id));
  expect(ids(project(s, all, 1))).toEqual([[12, 13]]);
  expect(project(s, all, 1)[0].active_tab).toBe(13);
  expect(ids(project(selectGroup(s, 0), all, 1))).toEqual([[11], [21]]);
  expect(ids(all)).toEqual([[11, 12, 13], [21]]);
  const moved = [session(1, [11]), session(2, [21, 13, 22])];
  const updated = reconcile(s, moved, "first", false);
  expect(ids(project(updated, moved, 2))).toEqual([[13, 22]]);
  expect(updated.membership[12]).toBe(undefined);
  expect(reconcile(s, moved, "first", true).membership[22]).toBe(0);
  const fresh = reconcile(updated, all, "replacement", true);
  expect(fresh.active).toBe(0);
  expect(fresh.groups[1].name).toBe("Break");
  expect(fresh.groups[1].last).toBe(undefined);
  expect(ids(project(fresh, all, 1))).toEqual(ids(all));
  expect(ids(project(selectGroup(fresh, 1), all, 2))).toEqual([[]]);
  expect(project(selectGroup(fresh, 1), all, 2)[0].id).toBe(2);
  expect(removeGroup(s, 0)).toBe(s);
  expect(ids(project(removeGroup(s, 1), all, 1))).toEqual(ids(all));
});

test("bad storage and duplicate or blank names cannot hide tabs", () => {
  const s = initialGroups();
  expect(readGroups("{")).toEqual(s);
  expect(readGroups('{"groups":[]}')).toEqual(s);
  expect(validName(s.groups, " MaIN ")).toBe(false);
  expect(validName(s.groups, "  ")).toBe(false);
  expect(validName(s.groups, "two\nlines")).toBe(false);
  expect(validName(s.groups, " 工作 ")).toBe(true);
});

const key = "nex.settings.v1";
const saved = "omg.tab-groups.v1";
const input = "id:palette-input";
const terminal = "id:pane-terminal";
const picker = "id:tab-group-picker";
const options = {
  onboarded: true, revision: 9, keymap: "default", sidebarWidth: 180,
  animationStyle: "off", closeConfirm: "never", askFullDiskAccess: false,
};
type App = Awaited<ReturnType<typeof open>>;
const selected = (app: App, name: string) => app.accessibility(`role:tab[${name}]`)?.selected === true;

async function command(app: App, id: string, query: string) {
  await app.keyboard.press("cmd+shift+p");
  await app.waitFor(input);
  await app.type(input, query);
  await app.press("id:palette-row-" + id);
}

async function enter(app: App, name: string) {
  await app.waitFor(input);
  await app.type(input, name);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count(input) === 0);
}

async function nameTab(app: App, name: string) {
  await command(app, "tab.rename", "rename tab");
  await enter(app, name);
  await app.waitUntil(() => selected(app, name));
}

async function togglePlugin(app: App) {
  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-plugins");
  await app.press("id:settings-nav-plugins");
  await app.press("id:tab-groups-enabled");
  await app.keyboard.press("cmd+w");
  await app.waitUntil(() => app.count("id:settings-window") === 0);
}

test("the sidebar switches sets with live splits, local tab order, safe removal and a reversible plugin switch", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1110, height: 696, storage: { [key]: JSON.stringify(options) },
  });
  try {
    await app.waitFor(terminal, { timeout: 25000 });
    await app.waitFor(picker);
    const edge = app.layout("id:pane-area")!.x;
    // Tab group switcher mounts in `<GroupDock>` cleanly above the balanced Rex footer,
    // aligned strictly on the 12px left/right rail so the footer keeps `[✨ ⌨ | ⚙] ... [⊞+]`.
    await app.waitFor("id:tab-group-dock");
    const dockBox = app.layout("id:tab-group-dock")!;
    const footerBox = app.layout("id:sidebar-footer")!;
    const settingsBox = app.layout("id:sidebar-settings")!;
    const pickerBox = app.layout(picker)!;
    const newSessionBox = app.layout("id:sidebar-new-session")!;
    const hideBox = app.layout("id:hide-sidebar")!;
    expect(pickerBox.y).toBeGreaterThan(hideBox.y + hideBox.height);
    expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(footerBox.y + 1);
    expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(settingsBox.y + 1);
    expect(pickerBox.x).toBeGreaterThanOrEqual(11);
    expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(180 - 11);
    expect(settingsBox.x + settingsBox.width).toBeLessThan(newSessionBox.x);
    expect(newSessionBox.x + newSessionBox.width).toBeLessThanOrEqual(180);
    expect(app.count("id:tab-group-last")).toBe(0);
    await nameTab(app, "Build");
    await app.keyboard.press("cmd+t");
    await app.waitUntil(() => app.count("role:tab") === 2);
    await nameTab(app, "Review");
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count(terminal) === 2);

    await app.press(picker);
    await app.waitFor("id:tab-group-popover");
    const triggerBox = app.layout(picker)!;
    const popoverBox = app.layout("id:tab-group-popover")!;
    // Footer popover opens cleanly UPWARD above the trigger.
    expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(triggerBox.y + 1);
    await app.press("id:tab-group-rename");
    await app.waitFor("id:tab-group-inline-input");
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", "Work");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    await app.press(picker);
    await app.waitFor("id:tab-group-new");
    await app.press("id:tab-group-new");
    await app.waitFor("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", " work ");
    expect(app.enabled("id:tab-group-save")).toBe(false);
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", "休息一下");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    await app.waitFor("id:empty-session-new-tab");
    expect(app.count("role:tab")).toBe(0);
    expect(app.count(terminal)).toBe(0);
    await app.press("id:empty-session-new-tab");
    await app.waitFor(terminal);
    await nameTab(app, "Reading");
    await app.keyboard.press("cmd+t");
    await app.waitUntil(() => app.count("role:tab") === 2);
    await nameTab(app, "Music");
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => selected(app, "Reading"));
    expect(app.count("role:tab[Review]")).toBe(0);
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => selected(app, "Review") && app.count(terminal) === 2);
    expect(app.layout("id:pane-area")!.x).toBe(edge);
    expect(app.count("role:tab")).toBe(2);
    expect(app.accessibility(picker)?.name).toBe("Tab group: Work");
    // The redundant [⇄] sidebar button is removed while ⇧⌘J still toggles to the last group.
    expect(app.count("id:tab-group-last")).toBe(0);
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => selected(app, "Reading") && app.count(terminal) === 1);
    expect(app.layout("id:pane-area")!.x).toBe(edge);
    await app.keyboard.press("cmd+alt+k");
    await app.waitFor("id:tab-group-popover");
    await app.press("id:tab-group-row-0");
    await app.waitUntil(() => selected(app, "Review"));
    await app.keyboard.press("cmd+shift+p");
    await app.type(input, "Reading");
    expect(app.count("role:menuitem[Reading]")).toBe(0);
    await app.keyboard.press("escape");

    // Move an inactive tab. The active tab and its split must stay put.
    await app.rightClick("role:tab[Build]");
    await app.chooseMenuItem("Move to Tab Group > 休息一下");
    await app.waitUntil(() => app.count("role:tab") === 1);
    expect(selected(app, "Review")).toBe(true);
    await command(app, "session.close", "close session");
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-keep");
    await app.waitUntil(() => app.count("id:confirm-close") === 0);
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => app.count("role:tab") === 3);
    // The first two visible tabs are separated by a hidden tab on the server.
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => selected(app, "Build"));
    await app.keyboard.press("ctrl+shift+pagedown");
    await app.waitUntil(() => app.layout("role:tab[Build]")!.y > app.layout("role:tab[Reading]")!.y);
    await app.keyboard.press("cmd+/");
    await app.waitFor("id:tab-strip");
    expect(app.count("role:tab[Review]")).toBe(0);
    await app.rightClick("role:tab[Reading]");
    await app.chooseMenuItem("Close Other Tabs");
    await app.waitUntil(() => app.count("role:tab") === 1);
    await app.keyboard.press("cmd+/");
    await app.waitFor(picker);
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => selected(app, "Review") && app.count(terminal) === 2);
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").active === 0);
    expect(app.storage()[saved]).not.toContain("Reading");

    await togglePlugin(app);
    await app.waitUntil(() => app.count(picker) === 0 && app.count("role:tab") === 2);
    await app.rightClick("role:tab[Review]");
    expect(app.menu()?.some(i => i.label.includes("Tab Group"))).toBe(false);
    await app.closeMenu();
    await app.press("role:tab[Reading]");
    await app.waitUntil(() => selected(app, "Reading"));
    await togglePlugin(app);
    await app.waitFor(picker);
    expect(app.accessibility(picker)?.name).toBe("Tab group: 休息一下");
    expect(app.count("role:tab")).toBe(1);
    await app.press(picker);
    await app.waitFor("id:tab-group-remove");
    await app.press("id:tab-group-remove");
    await app.press("id:confirm-keep");
    expect(app.count("role:tab")).toBe(1);
    await command(app, "tabGroups.remove", "remove tab group");
    await app.press("id:confirm-close-action");
    await app.waitUntil(() => app.count("role:tab") === 2);
    expect(selected(app, "Reading")).toBe(true);
    expect(app.count("id:tab-group-last")).toBe(0);
    await app.press("role:tab[Review]");
    await app.waitUntil(() => app.count(terminal) === 2);
  } finally { app.dispose(); }
}, 90000);

test("a group spans sessions and restores the selected tab on reattach to the same server", async () => {
  const start = (data?: string) => open("../App.tsx", {
    platform: "macos", width: 1080, height: 680,
    storage: { [key]: JSON.stringify(options), ...(data ? { [saved]: data } : {}) },
  });
  let app = await start();
  try {
    await app.waitFor(picker, { timeout: 20000 });
    const initial = app.count("role:tab");
    await app.keyboard.press("cmd+t");
    await app.waitUntil(() => app.count("role:tab") === initial + 1 && app.count(terminal) === 1);
    await nameTab(app, "Alpha");
    await command(app, "tabGroups.move", "move tab to group");
    await enter(app, "Study");
    await app.waitUntil(() => app.count("role:tab") === 1 && selected(app, "Alpha"));
    await app.keyboard.press("cmd+shift+n");
    await app.waitFor("id:sidebar-session-1");
    await nameTab(app, "Beta");
    // ⌘1..⌘9 scope the entire active Tab Group across sessions, never jumping to other groups.
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => selected(app, "Alpha"));
    await app.keyboard.press("cmd+2");
    await app.waitUntil(() => selected(app, "Beta"));
    // Out-of-range index stays in the active group (never reveals Main's hidden tab).
    await app.keyboard.press("cmd+3");
    await app.wait(100);
    expect(selected(app, "Beta")).toBe(true);
    expect(app.accessibility(picker)?.name).toBe("Tab group: Study");
    await app.keyboard.press("cmd+1");
    await app.waitUntil(() => selected(app, "Alpha"));
    // ⌘9 jumps to the last tab in the active Tab Group (across to Session 1's Beta).
    await app.keyboard.press("cmd+9");
    await app.waitUntil(() => selected(app, "Beta"));
    await app.press("role:tab[Alpha]");
    await app.waitUntil(() => selected(app, "Alpha"));
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => app.count("role:tab[Alpha]") === 0 && app.count("role:tab[Beta]") === 0);
    await app.keyboard.press("cmd+shift+j");
    await app.waitUntil(() => selected(app, "Alpha"));
    await app.window("main").pressClose();
    await app.reopen();
    await app.waitUntil(() => app.count("role:tab") === 2 && selected(app, "Alpha"));
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").active === 1);
    const snapshot = app.storage()[saved];
    app.dispose();
    app = await start(snapshot);
    await app.waitFor(picker, { timeout: 20000 });
    await app.waitUntil(() => app.count("role:tab") === 2 && selected(app, "Alpha"));
    expect(app.accessibility(picker)?.name).toBe("Tab group: Study");
    await app.keyboard.press("cmd+alt+w");
    await app.waitUntil(() => selected(app, "Beta"));
    await app.keyboard.press("cmd+alt+w");
    await app.waitFor("id:empty-session-new-tab");
    expect(app.count("role:tab")).toBe(0);
    await app.keyboard.press("cmd+shift+j");
    await app.waitFor(terminal);
  } finally { app.dispose(); }
}, 60000);

test("workspace switcher renders tonal pill for 1 group, Arc inline pill strip for 2-3 groups, and collapses cleanly at 4+ groups", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 696,
    storage: { [key]: JSON.stringify({ ...options, sidebarWidth: 360 }) },
  });
  try {
    await app.waitFor(terminal, { timeout: 25000 });
    await app.waitFor(picker);
    // 1 group: compact borderless tonal pill, no inline strip.
    expect(app.count("id:tab-group-strip")).toBe(0);
    expect(app.accessibility(picker)?.name).toBe("Tab group: Main");

    const addGroup = async (name: string) => {
      await app.press(picker);
      await app.waitFor("id:tab-group-new");
      await app.press("id:tab-group-new");
      await app.waitFor("id:tab-group-inline-input");
      await app.type("id:tab-group-inline-input", name);
      await app.keyboard.press("enter");
      await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    };

    // 2 groups: Arc-style inline pill strip with 1-click switching and trailing ⌃⌄ trigger.
    await addGroup("omg");
    await app.waitFor("id:tab-group-strip");
    expect(app.shows("id:tab-group-pill-0")).toBe(true);
    expect(app.shows("id:tab-group-pill-1")).toBe(true);
    expect(app.accessibility(picker)?.name).toBe("Tab group: omg");

    // 1-click switch to inactive Main pill switches immediately without opening popover.
    await app.press("id:tab-group-pill-0");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: Main");
    expect(app.count("id:tab-group-popover")).toBe(0);

    // Clicking the active pill opens the upward management popover.
    await app.press("id:tab-group-pill-0");
    await app.waitFor("id:tab-group-popover");
    const stripBox = app.layout("id:tab-group-strip")!;
    const popoverBox = app.layout("id:tab-group-popover")!;
    expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(stripBox.y + 1);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);

    // 3 groups: stays in sleek inline pill strip.
    await addGroup("ops");
    await app.waitFor("id:tab-group-pill-2");
    expect(app.count("id:tab-group-strip")).toBe(1);

    // 4 groups: seamlessly collapses back to compact tonal pill trigger.
    await addGroup("docs");
    await app.waitUntil(() => app.count("id:tab-group-strip") === 0);
    expect(app.accessibility(picker)?.name).toBe("Tab group: docs");
    await app.press(picker);
    await app.waitFor("id:tab-group-popover");
    expect(app.shows("id:tab-group-row-0")).toBe(true);
    expect(app.shows("id:tab-group-row-3")).toBe(true);
  } finally { app.dispose(); }
}, 90000);
