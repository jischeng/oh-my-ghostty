// Omarchy's keys and what Super stands for.

import { expect, test } from "nsh/test";
import { commandsById, keymapBindings, withSuper } from "../src/state/commands";

const keys = (id: string, superKey: "super" | "alt" = "super") => keymapBindings(commandsById.get(id)!, "omarchy", superKey);

test("Omarchy: panes, tabs and sessions on Super", () => {
  // Splitting is Super+Enter alone.
  expect(keys("pane.splitBestFit")).toEqual(["super+enter"]);
  expect(keys("pane.splitRight")).toEqual([]);
  expect(keys("pane.splitDown")).toEqual([]);
  expect(keys("pane.close")[0]).toBe("super+w");
  expect(keys("pane.focusLeft")[0]).toBe("super+left");
  expect(keys("pane.focusDown")[0]).toBe("super+down");
  // Super+F finds; full screen keeps only its Default keys.
  expect(keys("find.find")[0]).toBe("super+f");
  expect(keys("window.toggleFullScreen").includes("super+f")).toBe(false);
  expect(keys("tab.new")[0]).toBe("super+t");
  expect(keys("session.new")[0]).toBe("super+n");
  expect(keys("tab.goTo1")[0]).toBe("super+1");
  expect(keys("app.settings")[0]).toBe("super+,");
  // The Command Palette keeps its Default key.
  expect(keys("app.commandPalette").some((k) => k.includes("super"))).toBe(false);
});

test("Super+O pops the pane out (zoom), and shown keys say Super", async () => {
  expect(keys("pane.zoom")[0]).toBe("super+o");
  const { bindingsOf } = await import("../src/state/commands");
  const { setSetting } = await import("../src/state/settings");
  setSetting("keymap", "omarchy");
  setSetting("superKey", "alt");
  expect(bindingsOf(commandsById.get("tab.new")!)[0]).toBe("super+t");
});

test("Super can stand for Alt", () => {
  expect(keys("pane.splitBestFit", "alt")[0]).toBe("alt+enter");
  expect(keys("pane.moveLeft", "alt")[0]).toBe("alt+shift+left");
  // A key that already has Alt would collide (Super+Alt+F as Super+F): unbound.
  expect(withSuper("super+alt+f", "alt")).toBe(null);
  expect(keys("pane.zoom", "alt").includes("alt+f")).toBe(false);
  expect(withSuper("ctrl+shift+p", "alt")).toBe("ctrl+shift+p");
});

test("Super can stand for Ctrl, Shift or both", () => {
  expect(withSuper("super+w", "ctrl")).toBe("ctrl+w");
  expect(withSuper("super+shift+left", "ctrl")).toBe("ctrl+shift+left");
  expect(withSuper("super+enter", "shift")).toBe("shift+enter");
  // Two modifiers stand in, in keymap order.
  expect(withSuper("super+w", "ctrl+shift")).toBe("ctrl+shift+w");
  expect(withSuper("super+alt+f", "ctrl+shift")).toBe("ctrl+alt+shift+f");
  // A key that already has one of them would collide: unbound.
  expect(withSuper("super+shift+left", "ctrl+shift")).toBe(null);
  expect(withSuper("super+shift+left", "shift")).toBe(null);
});

test("active Tab Group jump numbering and modifier hold detection follow Rex conventions", async () => {
  const { isJumpModifierHeld, resolveGroupTabIndex, tabJumpDigitForList, tabJumpLabel } = await import("../src/state/keymap");
  const makeList = (n: number) => Array.from({ length: n }, (_, i) => ({ tab: { id: 100 + i } }));

  // 3 tabs -> 1, 2, 3
  const three = makeList(3);
  expect(three.map((e) => tabJumpDigitForList(three, e.tab.id))).toEqual([1, 2, 3]);
  expect(resolveGroupTabIndex(three, 0)?.tab.id).toBe(100);
  expect(resolveGroupTabIndex(three, -1)?.tab.id).toBe(102);
  expect(resolveGroupTabIndex(three, 5)).toBeUndefined();

  // 9 tabs -> 1..9
  const nine = makeList(9);
  expect(nine.map((e) => tabJumpDigitForList(nine, e.tab.id))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

  // 12 tabs -> 1..8 on first 8, null on 9..11, and 9 on last (12th)
  const twelve = makeList(12);
  expect(twelve.map((e) => tabJumpDigitForList(twelve, e.tab.id))).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, null, null, null, 9,
  ]);
  expect(resolveGroupTabIndex(twelve, -1)?.tab.id).toBe(111);

  // macOS: Command alone triggers ⌘1..⌘9; chords with Shift/Alt/Ctrl do not
  const mods = { control: false, alt: false, shift: false, platform: false, altGraph: false };
  expect(isJumpModifierHeld({ ...mods, platform: true }, "macos")).toBe(true);
  expect(isJumpModifierHeld({ ...mods, platform: true, shift: true }, "macos")).toBe(false);
  expect(isJumpModifierHeld({ ...mods, platform: true, alt: true }, "macos")).toBe(false);
  expect(isJumpModifierHeld({ ...mods, control: true }, "macos")).toBe(false);
  expect(tabJumpLabel(1, "macos")).toBe("⌘1");
  expect(tabJumpLabel(9, "macos")).toBe("⌘9");

  // Non-macOS: Ctrl (or Ctrl+Alt) triggers ^1..^9; Shift/Super chords do not
  expect(isJumpModifierHeld({ ...mods, control: true }, "linux")).toBe(true);
  expect(isJumpModifierHeld({ ...mods, control: true, alt: true }, "windows")).toBe(true);
  expect(isJumpModifierHeld({ ...mods, control: true, shift: true }, "linux")).toBe(false);
  expect(isJumpModifierHeld({ ...mods, platform: true }, "linux")).toBe(false);
  expect(tabJumpLabel(3, "linux")).toBe("^3");
});

test("orderGroupTabsForSidebar matches SidebarHostList visual order across This Mac and remote hosts", async () => {
  const { orderGroupTabsForSidebar, tabJumpDigitForList } = await import("../src/state/keymap");
  const makePane = (id: number, host?: string) => ({
    id,
    name: null,
    title: "zsh",
    cwd: "/work",
    program: "zsh",
    pid: id,
    cols: 80,
    rows: 24,
    exited: null,
    activity: "Idle" as const,
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: true,
    context: host
      ? { location: { Ssh: { host, session: `s-${id}` } }, state: "Ready" as const, generation: `g-${id}` }
      : { location: "Local" as const, state: "Ready" as const, generation: `g-${id}` },
  });
  const makeTab = (id: number, pane: number) => ({
    id,
    name: null,
    layout: { Pane: pane },
    focused: pane,
    zoomed: null,
    muted: false,
    floats: [],
  });
  const panes = [makePane(1), makePane(2, "cloud"), makePane(3), makePane(4, "cloud")];
  const allSessions = [
    { id: 1, name: "main", tabs: [makeTab(10, 1), makeTab(11, 2), makeTab(12, 3)], active_tab: 10, created_at: 1, last_active_at: 1, hidden: [] },
    { id: 2, name: "remote", tabs: [makeTab(20, 4)], active_tab: 20, created_at: 2, last_active_at: 2, hidden: [] },
  ];
  const managed = [{
    host: "cloud", label: "cloud", icon: "cloud" as const, status: "ready" as const,
    omgdRevision: null, lastError: null, addedAt: 1, lastCheckedAt: null,
  }];

  const ordered = orderGroupTabsForSidebar(allSessions, panes, managed);
  // Visual order: This Mac tabs (10, 12), then cloud tabs (11, 20).
  expect(ordered.map((e) => e.tab.id)).toEqual([10, 12, 11, 20]);
  expect(ordered.map((e) => tabJumpDigitForList(ordered, e.tab.id))).toEqual([1, 2, 3, 4]);
});

test("Tab Group cycling shortcuts (group.prev / group.next) have zero conflicts across macOS, non-macOS, Default and Omarchy keymaps", async () => {
  const { allCommands, keyId } = await import("../src/state/commands");
  const prev = commandsById.get("group.prev")!;
  const next = commandsById.get("group.next")!;
  const last = commandsById.get("tabGroups.last")!;
  const switcher = commandsById.get("tabGroups.switch")!;
  expect(prev).toBeDefined();
  expect(next).toBeDefined();
  expect(prev.mac).toEqual(["cmd+alt+[", "ctrl+cmd+left"]);
  expect(next.mac).toEqual(["cmd+alt+]", "ctrl+cmd+right"]);
  expect(prev.other).toEqual(["ctrl+alt+shift+["]);
  expect(next.other).toEqual(["ctrl+alt+shift+]"]);

  const groupIds = new Set(["group.prev", "group.next", "tabGroups.last", "tabGroups.switch"]);
  const reservedMac = new Set(["cmd+q", "cmd+h", "cmd+alt+h", "cmd+m", "cmd+z", "cmd+shift+z", "cmd+x", "cmd+shift+w"]);
  const all = allCommands();

  // Check raw mac & other bindings across every command for collisions against Tab Group shortcuts.
  for (const field of ["mac", "other"] as const) {
    const groupKeys = new Map<string, string>();
    for (const c of [prev, next, last, switcher]) {
      for (const k of c[field] ?? []) {
        expect(groupKeys.has(k)).toBe(false);
        groupKeys.set(k, c.id);
        if (field === "mac") expect(reservedMac.has(k)).toBe(false);
      }
    }
    for (const c of all) {
      if (groupIds.has(c.id)) continue;
      for (const k of c[field] ?? []) {
        expect(groupKeys.has(k)).toBe(false);
      }
    }
  }

  // Check resolved keymapBindings in both Default and Omarchy across every Super stand-in.
  for (const km of ["default", "omarchy"] as const) {
    const superKeys = km === "omarchy" ? (["super", "alt", "ctrl", "shift", "ctrl+shift"] as const) : (["super"] as const);
    for (const sk of superKeys) {
      const groupKeyIds = new Set<string>();
      for (const c of [prev, next, last, switcher]) {
        for (const k of keymapBindings(c, km, sk)) {
          const id = keyId(k);
          expect(groupKeyIds.has(id)).toBe(false);
          groupKeyIds.add(id);
        }
      }
      for (const c of all) {
        if (groupIds.has(c.id)) continue;
        for (const k of keymapBindings(c, km, sk)) {
          expect(groupKeyIds.has(keyId(k))).toBe(false);
        }
      }
    }
  }
});
