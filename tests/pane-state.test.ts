import { expect, test } from "nsh/test";
import { foreground, mountPaneView, paneState, paneView, revealSource, viewReport, visibleView, type PaneContent } from "../src/extensions/pane";
import { paneReports, resolvePaneState, transitionPresentation } from "../src/nex/paneState";
import { createActivityIcon } from "../src/state/appIconPolicy";
import type { Activity, Model, PaneInfo } from "../src/nex/types";
import { paneTitle, tabPaneTitleParts } from "../src/workspace/titles";

const pane: PaneInfo = {
  id: 9919, program: "zsh", title: "zsh", name: null, cwd: "/dev/project", activity: "Idle", activity_message: null,
  pid: 10, cols: 96, rows: 30, exited: null, progress: null, bell: false, owner: null, last_output_ms: 0, at_prompt: true,
  context: { location: "Local", state: "Ready", generation: "gen" }, program_status: null,
};

test("CLI and extension activities share one priority order without changing the foreground", () => {
  const activities: Activity[] = ["Blocked", "Error", "Working", "Done", "Idle"];
  for (const [i, term] of activities.entries()) for (const [j, ext] of activities.entries()) for (const visible of [false, true]) {
    const terminal = { activity: term, message: "cli" };
    const view = { activity: ext, message: "plugin", visible };
    const state = resolvePaneState(terminal, view);
    const expected = term === "Idle" && ext === "Idle" ? visible : j <= i;
    expect(state.foreground).toBe(visible ? "view" : "terminal");
    expect(state.source).toBe(expected ? "view" : "terminal");
    expect(state.report).toBe(expected ? view : terminal);
    expect(state.visible).toBe(expected === visible);
  }
  expect(resolvePaneState({ activity: "Idle" }).source).toBe("terminal");
});

test("hide restores shell identity immediately, activity navigation respects origin and stale handles cannot return", () => {
  const id = pane.id;
  let valid = true;
  let disposed = 0;
  const content: PaneContent = {
    name: "Fixture", dedicated: false, onDetach: () => { disposed++; }, valid: () => valid, program: () => "codex", title: () => "Review logs",
    active: () => true, activity: () => "Blocked", activityMessage: () => "Waiting", render: () => null,
  };
  const first = mountPaneView(id, content);
  try {
    expect(foreground(id)).toBe("view");
    expect(paneTitle(pane)).toBe("Review logs");
    expect(tabPaneTitleParts(pane, undefined, "terminal").main).toBe("project");
    first.hide();
    expect(tabPaneTitleParts(pane).main).toBe("project");
    expect(visibleView(id)).toBe(undefined);
    expect(paneState(pane)).toMatchObject({ foreground: "terminal", source: "view", visible: false });
    expect(paneTitle(pane, undefined, "view")).toBe("Review logs");
    expect(revealSource(id, "view")).toBe(true);
    expect(visibleView(id)?.program()).toBe("codex");
    expect(revealSource(id, "terminal")).toBe(true);
    expect(first.visible()).toBe(false);
    expect(disposed).toBe(0);
    valid = false;
    expect(first.reveal()).toBe(false);
    valid = true;
    const next = mountPaneView(id, { ...content, title: () => "Replacement" });
    first.detach();
    first.hide();
    expect(disposed).toBe(1);
    expect(first.reveal()).toBe(false);
    expect(visibleView(id)).toBe(next);
    expect(paneTitle(pane)).toBe("Replacement");
    next.detach();
    next.detach();
    expect(disposed).toBe(2);
    expect(next.reveal()).toBe(false);
    expect(paneView(id)).toBe(undefined);
    expect(transitionPresentation("detached", "reveal")).toBe("detached");
    expect(foreground(id)).toBe("terminal");
  } finally { paneView(id)?.detach(); }
});

test("persistent views keep Escape for foreground content while explicit close keeps its semantics", () => {
  const base: PaneContent = {
    name: "Agent", dedicated: false, persistent: true, valid: () => true,
    program: () => "codex", title: () => "chat", active: () => false,
    activity: () => "Idle", render: () => null,
  };
  const attached = mountPaneView(pane.id, base);
  try {
    expect(attached.dismiss("escape")).toBe(true);
    expect(attached.visible()).toBe(true);
    expect(attached.dismiss("close")).toBe(true);
    expect(attached.visible()).toBe(false);
  } finally { attached.detach(); }

  const dedicated = mountPaneView(pane.id, { ...base, dedicated: true });
  try {
    expect(dedicated.dismiss("escape")).toBe(true);
    expect(dedicated.visible()).toBe(true);
    expect(dedicated.dismiss("close")).toBe(false);
    expect(dedicated.visible()).toBe(true);
  } finally { dedicated.detach(); }

  const transient = mountPaneView(pane.id, { ...base, name: "Preview", persistent: false });
  try {
    expect(transient.dismiss("escape")).toBe(true);
    expect(transient.visible()).toBe(false);
  } finally { transient.detach(); }
});

test("each activity keeps its own title and age across a foreground switch", () => {
  const shell: PaneInfo = { ...pane, activity: "Working", last_output_ms: 300000,
    title: "Terminal title", program_status: { app: "codex", title: "CLI review" } };
  const at = Date.now() - 7500;
  const view = mountPaneView(shell.id, {
    name: "Chat", dedicated: false, valid: () => true, active: () => true, render: () => null,
    title: () => "Review logs", program: () => "claude", activity: () => "Working", activityAt: () => at,
  });
  try {
    for (const visible of [true, false]) {
      if (!visible) view.hide();
      const reports = paneReports(shell, viewReport(shell.id));
      expect(reports.find(r => r.source === "terminal")?.report).toMatchObject({ title: "CLI review", ageMs: 300000 });
      const plugin = reports.find(r => r.source === "view")!.report;
      expect(plugin.title).toBe("Review logs");
      expect(plugin.ageMs!).toBeGreaterThanOrEqual(7500);
      expect(plugin.ageMs!).toBeLessThan(300000);
      expect(paneTitle(shell)).toBe(visible ? "Review logs" : "Terminal title");
      expect(paneTitle(shell, undefined, "terminal")).toBe("CLI review");
      expect(paneTitle({ ...shell, name: "Pinned" }, undefined, "terminal")).toBe("Pinned");
    }
  } finally { view.detach(); }
});

test("Dock acknowledgement is independent for two identical reports and a replacement view", () => {
  const id = pane.id;
  const model: Model = {
    version: 1, panes: [{ ...pane, activity: "Done", activity_message: "Complete" }],
    sessions: [{ id: 1, name: "dev", created_at: 1, last_active_at: 1, active_tab: 1, hidden: [],
      tabs: [{ id: 1, name: null, layout: { Pane: id }, focused: id, floats: [], zoomed: null, muted: false }] }],
  };
  const resolve = createActivityIcon();
  const show = (visible: boolean, key = 1) => resolve(model, id, () => true,
    () => ({ activity: "Done", message: "Complete", visible, key }));
  expect(show(true)).toBe("omg-success");
  expect(show(false)).toBe(null);
  expect(show(false, 2)).toBe("omg-success");
  expect(show(true, 2)).toBe(null);
});

test("a terminal bell has its own target while the visible plugin is idle", () => {
  expect(resolvePaneState({ activity: "Idle", bell: true }, { activity: "Idle", visible: true }))
    .toMatchObject({ foreground: "view", source: "terminal", visible: false });
});
