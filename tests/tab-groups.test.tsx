// The real app, embedded server, terminal panes and both tab layouts.
import { expect, open, test } from "nsh/test";
import {
  groupIcon,
  initialGroups,
  nextDefaultGroupName,
  nextUnusedIcon,
  normalizeVisibleSlots,
  project,
  readGroups,
  reconcile,
  removeGroup,
  selectGroup,
  validName,
} from "../src/extensions/tab-groups/model";
import { computeCapsuleWindow } from "../src/ui/logo-capsule";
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

test("bad storage, duplicate or blank names, and icon assignment/persistence stay consistent", () => {
  const s = initialGroups();
  expect(s.groups[0]!.icon).toBe("home");
  expect(readGroups("{")).toEqual(s);
  expect(readGroups('{"groups":[]}')).toEqual(s);
  expect(validName(s.groups, " MaIN ")).toBe(false);
  expect(validName(s.groups, "  ")).toBe(false);
  expect(validName(s.groups, "two\nlines")).toBe(false);
  expect(validName(s.groups, " 工作 ")).toBe(true);
  // Distinct icons auto-assign without forcing users to type names.
  const secondIcon = nextUnusedIcon(s.groups);
  expect(secondIcon).not.toBe("home");
  const secondName = nextDefaultGroupName(s.groups, secondIcon);
  expect(validName(s.groups, secondName)).toBe(true);
  const parsed = readGroups(JSON.stringify({
    ...s,
    visibleSlots: 4,
    groups: [
      { id: 0, name: "Main", icon: "rocket" },
      { id: 1, name: "Code", icon: "code" },
    ],
  }));
  expect(groupIcon(parsed.groups[0]!, 0)).toBe("rocket");
  expect(groupIcon(parsed.groups[1]!, 1)).toBe("code");
  expect(parsed.visibleSlots).toBe(4);
  // visibleSlots survives reconcile across sessions and servers, and normalizes bounds safely.
  expect(reconcile(parsed, [session(1, [11])], "srv-a", true).visibleSlots).toBe(4);
  expect(reconcile(parsed, [session(1, [11])], "srv-b", true).visibleSlots).toBe(4);
  expect(normalizeVisibleSlots(0)).toBe(undefined);
  expect(normalizeVisibleSlots(-2)).toBe(undefined);
  expect(normalizeVisibleSlots("3")).toBe(undefined);
  expect(normalizeVisibleSlots(3)).toBe(3);
  expect(normalizeVisibleSlots(12)).toBe(8);
  // computeCapsuleWindow treats 0/undefined as Auto and caps to 1..8 while clamping to narrow widths.
  expect(computeCapsuleWindow(12, 5, 220, undefined).visibleSlots).toBe(8);
  expect(computeCapsuleWindow(12, 5, 220, 0).visibleSlots).toBe(8);
  expect(computeCapsuleWindow(12, 5, 220, 3).visibleSlots).toBe(3);
  expect(computeCapsuleWindow(12, 5, 220, 4).visibleSlots).toBe(4);
  expect(computeCapsuleWindow(12, 5, 84, 6).visibleSlots).toBe(3);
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
    // Tab group icon-only logo capsule mounts directly in the bottom-right of
    // `sidebar-footer` (replacing `[⊞+]` New Session, zero GroupDock row above).
    await app.waitFor("id:tab-group-capsule");
    expect(app.count("id:tab-group-dock")).toBe(0);
    expect(app.count("id:sidebar-new-session")).toBe(0);
    const footerBox = app.layout("id:sidebar-footer")!;
    const settingsBox = app.layout("id:sidebar-settings")!;
    const capsuleBox = app.layout("id:tab-group-capsule")!;
    const pickerBox = app.layout(picker)!;
    const hideBox = app.layout("id:hide-sidebar")!;
    expect(capsuleBox.y).toBeGreaterThan(hideBox.y + hideBox.height);
    expect(capsuleBox.y).toBeGreaterThanOrEqual(footerBox.y - 1);
    expect(capsuleBox.y + capsuleBox.height).toBeLessThanOrEqual(footerBox.y + footerBox.height + 1);
    expect(capsuleBox.height).toBe(28);
    expect(pickerBox.width).toBe(24);
    expect(pickerBox.height).toBe(24);
    expect(settingsBox.x + settingsBox.width).toBeLessThan(capsuleBox.x);
    expect(capsuleBox.x + capsuleBox.width).toBeLessThanOrEqual(180);
    // Capsule is strictly icon-only (zero text labels inside the capsule).
    expect(app.texts("id:tab-group-capsule").join("")).toBe("");
    expect(app.count("id:tab-group-last")).toBe(0);
    await nameTab(app, "Build");
    await app.keyboard.press("cmd+t");
    await app.waitUntil(() => app.count("role:tab") === 2);
    await nameTab(app, "Review");
    await app.keyboard.press("cmd+d");
    await app.waitUntil(() => app.count(terminal) === 2);

    await app.press(picker);
    await app.waitFor("id:tab-group-popover");
    const triggerBox = app.layout("id:tab-group-capsule")!;
    const popoverBox = app.layout("id:tab-group-popover")!;
    // Footer popover opens cleanly UPWARD above the capsule.
    expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(triggerBox.y + 1);
    // Direct visual Icon Picker grid lets users pick an icon in 1 click.
    await app.waitFor("id:tab-group-icon-picker");
    await app.press("id:tab-group-icon-rocket");
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").groups?.[0]?.icon === "rocket");
    // Optional Rename… still works for custom tooltip labels.
    await app.press("id:tab-group-rename");
    await app.waitFor("id:tab-group-inline-input");
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", "Work");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    // Creating a New Tab Group requires NO forced name — creates immediately with next distinct icon!
    await app.press(picker);
    await app.waitFor("id:tab-group-new");
    await app.press("id:tab-group-new");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
    await app.waitFor("id:empty-session-new-tab");
    // Optional rename of the new group validates duplicate names and accepts CJK labels.
    await app.press(picker);
    await app.waitFor("id:tab-group-rename");
    await app.press("id:tab-group-rename");
    await app.waitFor("id:tab-group-inline-input");
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", " work ");
    expect(app.enabled("id:tab-group-save")).toBe(false);
    await app.clear("id:tab-group-inline-input");
    await app.type("id:tab-group-inline-input", "休息一下");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);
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

test("bottom-right logo capsule creates groups via top [+] menu, switches in 1 click, picks icons, and handles overflow", async () => {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 696,
    storage: { [key]: JSON.stringify({ ...options, sidebarWidth: 260 }) },
  });
  try {
    await app.waitFor(terminal, { timeout: 25000 });
    await app.waitFor("id:tab-group-capsule");
    await app.waitFor(picker);
    // Single group: sleek icon-only capsule at bottom-right, zero text inside.
    expect(app.texts("id:tab-group-capsule").join("")).toBe("");
    expect(app.accessibility(picker)?.name).toBe("Tab group: Main");
    expect(app.shows("id:tab-group-pill-0")).toBe(true);

    // Single consolidated top [+] creation menu (zero separate chevron) creates a New Tab Group instantaneously.
    expect(app.count("id:toolbar-new-menu")).toBe(0);
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab Group");
    await app.waitFor("id:tab-group-pill-1");
    expect(app.shows("id:tab-group-pill-0")).toBe(true);
    expect(app.shows("id:tab-group-pill-1")).toBe(true);
    expect(app.texts("id:tab-group-capsule").join("")).toBe("");
    const storedAfter2 = JSON.parse(app.storage()[saved] ?? "{}");
    expect(storedAfter2.groups.length).toBe(2);
    expect(storedAfter2.groups[0].icon).not.toBe(storedAfter2.groups[1].icon);

    // 1-click switch to inactive group 0 switches immediately without opening popover.
    await app.press("id:tab-group-pill-0");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: Main");
    expect(app.count("id:tab-group-popover")).toBe(0);

    // Clicking the active group icon opens the upward management + icon picker popover.
    await app.press(picker);
    await app.waitFor("id:tab-group-popover");
    await app.waitFor("id:tab-group-icon-picker");
    const capsuleBox = app.layout("id:tab-group-capsule")!;
    const popoverBox = app.layout("id:tab-group-popover")!;
    expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(capsuleBox.y + 1);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);

    // Right-clicking an inactive group icon targets it directly for icon customization without switching away.
    await app.rightClick("id:tab-group-pill-1");
    await app.waitFor("id:tab-group-icon-flame");
    await app.press("id:tab-group-icon-flame");
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").groups?.[1]?.icon === "flame");
    expect(app.accessibility(picker)?.name).toBe("Tab group: Main");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:tab-group-popover") === 0);

    // Creating a new Session via the same single top [+] menu works seamlessly.
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Session");
    await app.waitFor("id:sidebar-session-1");
  } finally { app.dispose(); }
}, 90000);

test("sliding-window LogoCapsule scales to 12 tab groups with bounded viewport and smoothly shifts focus from 0 -> 6 -> 11", async () => {
  const icons = ["home", "sparkles", "code", "rocket", "terminal", "layers", "flame", "globe", "briefcase", "folder", "cpu", "star"] as const;
  const twelveGroups = icons.map((icon, id) => ({ id, name: `G${id}`, icon }));
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 696,
    storage: {
      [key]: JSON.stringify({ ...options, sidebarWidth: 220 }),
      [saved]: JSON.stringify({
        groups: twelveGroups,
        active: 0,
        previous: 0,
        server: "",
        membership: {},
      }),
    },
  });
  try {
    await app.waitFor(terminal, { timeout: 25000 });
    await app.waitFor("id:tab-group-capsule");
    await app.waitFor(picker);

    const capsuleBox = app.layout("id:tab-group-capsule")!;
    const footerBox = app.layout("id:sidebar-footer")!;
    // Bounded sliding window (3-4 visible slots): stays well within the 220px sidebar without shrinking icons.
    expect(capsuleBox.height).toBe(28);
    expect(capsuleBox.width).toBeLessThanOrEqual(112);
    expect(capsuleBox.x + capsuleBox.width).toBeLessThanOrEqual(220);
    expect(capsuleBox.y).toBeGreaterThanOrEqual(footerBox.y - 1);

    const assertPickerInsideCapsule = () => {
      const cap = app.layout("id:tab-group-capsule")!;
      const p = app.layout(picker)!;
      expect(p.width).toBe(24);
      expect(p.height).toBe(24);
      expect(p.clipped).toBe(false);
      expect(p.x).toBeGreaterThanOrEqual(cap.x);
      expect(p.x + p.width).toBeLessThanOrEqual(cap.x + cap.width);
    };

    // Index 0: active pill 0 is inside the capsule viewport; distant pills 6 & 11 are clipped off the right edge.
    assertPickerInsideCapsule();
    expect(app.accessibility(picker)?.name).toBe("Tab group: G0");
    expect(app.shows("id:tab-group-pill-0")).toBe(true);
    expect(app.shows("id:tab-group-pill-1")).toBe(true);
    expect(app.layout("id:tab-group-pill-6")?.clipped ?? true).toBe(true);
    expect(app.layout("id:tab-group-pill-11")?.clipped ?? true).toBe(true);

    // Click visible neighbor pill 1 -> glides smoothly into focus!
    await app.press("id:tab-group-pill-1");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G1");
    assertPickerInsideCapsule();

    // Jump to middle index 6 via popover -> sliding window centers around index 6!
    await app.press(picker);
    await app.waitFor("id:tab-group-search");
    await app.type("id:tab-group-search", "G6");
    await app.press("id:tab-group-row-6");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G6");
    assertPickerInsideCapsule();
    const pill6At6 = app.layout("id:tab-group-pill-6")!;
    expect(pill6At6.clipped).toBe(false);
    expect(pill6At6.x).toBeGreaterThanOrEqual(capsuleBox.x);
    expect(pill6At6.x + pill6At6.width).toBeLessThanOrEqual(capsuleBox.x + capsuleBox.width);
    // Pill 0 has now slid off the left edge of the viewport; pill 5 & 7 flank pill 6.
    expect(app.layout("id:tab-group-pill-0")?.clipped ?? true).toBe(true);
    expect(app.layout("id:tab-group-pill-5")?.clipped).toBe(false);
    expect(app.layout("id:tab-group-pill-7")?.clipped).toBe(false);

    // Jump to final index 11 -> sliding window clamps cleanly to the tail [..11].
    await app.press(picker);
    await app.waitFor("id:tab-group-search");
    await app.type("id:tab-group-search", "G11");
    await app.press("id:tab-group-row-11");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G11");
    assertPickerInsideCapsule();
    const pill11At11 = app.layout("id:tab-group-pill-11")!;
    expect(pill11At11.clipped).toBe(false);
    expect(pill11At11.x).toBeGreaterThanOrEqual(capsuleBox.x);
    expect(pill11At11.x + pill11At11.width).toBeLessThanOrEqual(capsuleBox.x + capsuleBox.width);
    expect(app.layout("id:tab-group-pill-10")?.clipped).toBe(false);

    // Zero-conflict left/right cycling shortcuts wrap around cleanly and glide the LogoCapsule window!
    // At G11 -> cmd+alt+] wraps forward to G0!
    await app.keyboard.press("cmd+alt+]");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G0");
    assertPickerInsideCapsule();
    expect(app.layout("id:tab-group-pill-0")?.clipped).toBe(false);
    // Secondary macOS arrow shortcut ctrl+cmd+right cycles right to G1 -> G2!
    await app.keyboard.press("ctrl+cmd+right");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G1");
    await app.keyboard.press("cmd+alt+]");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G2");
    assertPickerInsideCapsule();
    // Cycling left with cmd+alt+[ and ctrl+cmd+left steps G2 -> G1 -> G0 -> wraps back to G11!
    await app.keyboard.press("cmd+alt+[");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G1");
    await app.keyboard.press("ctrl+cmd+left");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G0");
    await app.keyboard.press("cmd+alt+[");
    await app.waitUntil(() => app.accessibility(picker)?.name === "Tab group: G11");
    assertPickerInsideCapsule();
    expect(app.layout("id:tab-group-pill-11")?.clipped).toBe(false);
  } finally { app.dispose(); }
}, 90000);

test("Tab Groups Settings page configures capsule visible icons inside tab-groups storage and lists live shortcuts", async () => {
  const icons = ["home", "sparkles", "code", "rocket", "terminal", "layers", "flame", "globe"] as const;
  const eightGroups = icons.map((icon, id) => ({ id, name: `W${id}`, icon }));
  const app = await open("../App.tsx", {
    platform: "macos", width: 1200, height: 696,
    storage: {
      [key]: JSON.stringify({ ...options, sidebarWidth: 320 }),
      [saved]: JSON.stringify({
        groups: eightGroups,
        active: 3,
        previous: 0,
        server: "",
        membership: {},
      }),
    },
  });
  try {
    await app.waitFor(terminal, { timeout: 25000 });
    await app.waitFor("id:tab-group-capsule");
    await app.waitFor(picker);

    // Wide 320px sidebar with Auto shows > 4 slots cleanly (width > 106px).
    const autoWidth = app.layout("id:tab-group-capsule")!.width;
    expect(autoWidth).toBeGreaterThan(106);

    // Open Settings -> Extensions -> Tab Groups.
    await app.keyboard.press("cmd+,");
    const settingsWin = app.window("settings");
    await app.waitFor("id:settings-nav-ext-tab-groups", { timeout: 10000 });
    await app.press("id:settings-nav-ext-tab-groups");
    await app.waitFor("id:page-tab-groups");
    expect(app.shows("id:tab-groups-visible-slots")).toBe(true);

    // Shortcuts card shows live bindings for all 4 navigation commands.
    expect(app.texts("id:tab-groups-shortcut-group.prev").join(" ")).toContain("⌥⌘[");
    expect(app.texts("id:tab-groups-shortcut-group.next").join(" ")).toContain("⌥⌘]");
    expect(app.texts("id:tab-groups-shortcut-tabGroups.last").join(" ")).toContain("⇧⌘J");
    expect(app.texts("id:tab-groups-shortcut-tabGroups.switch").join(" ")).toContain("⌥⌘K");

    // Set Visible icons to 3 -> capsule shrinks to exact 3-slot width (3*24 + 2*2 + 4 = 80px)
    // and persists in omg.tab-groups.v1 (NEVER pollutes core nex.settings.v1).
    await app.press("id:tab-groups-visible-slots");
    await app.press("text:3");
    await app.waitUntil(() => app.layout("id:tab-group-capsule")?.width === 80, { timeout: 5000 });
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").visibleSlots === 3, { timeout: 5000 });
    expect("tabGroupCapsuleSlots" in JSON.parse(app.storage()[key] ?? "{}")).toBe(false);

    // Set Visible icons to 4 -> capsule updates immediately to 4-slot width (4*24 + 3*2 + 4 = 106px).
    await app.press("id:tab-groups-visible-slots");
    await app.press("text:4");
    await app.waitUntil(() => app.layout("id:tab-group-capsule")?.width === 106, { timeout: 5000 });
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").visibleSlots === 4, { timeout: 5000 });

    // Set Visible icons back to Auto -> restores full adaptive width and clears visibleSlots.
    await app.press("id:tab-groups-visible-slots");
    await app.press("text:Auto");
    await app.waitUntil(() => app.layout("id:tab-group-capsule")?.width === autoWidth, { timeout: 5000 });
    await app.waitUntil(() => JSON.parse(app.storage()[saved] ?? "{}").visibleSlots === undefined, { timeout: 5000 });

    // Clicking "Customize shortcuts…" jumps cleanly to Settings ▸ Shortcuts.
    await app.press("id:tab-groups-customize-shortcuts");
    await app.waitFor("id:page-shortcuts");

    settingsWin.dispose();
  } finally { app.dispose(); }
}, 90000);
