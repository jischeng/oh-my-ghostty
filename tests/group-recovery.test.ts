import { expect, test } from "nsh/test";
import { initialGroups, readGroups, reconcile, remoteTabs, type Groups } from "../src/extensions/tab-groups/model";
import type { PaneInfo, SessionInfo, TabInfo } from "../src/nex/types";

const first = "6b076f5b-4f43-4f08-b4c2-4d0604417111";
const second = "684572c1-94b6-4b69-957c-742df8ee90ce";
function pane(id: number, uuid?: string, host = "build"): PaneInfo {
  return { id, cwd: "/project/not-saved", title: "private", exited: null,
    context: { location: uuid ? { Ssh: { host, session: uuid } } : "Local", state: "Ready", generation: "unused" },
  } as PaneInfo;
}
function session(tab: number, a: number, b: number | null = null): SessionInfo[] {
  const entry: TabInfo = { id: tab, name: "tab", focused: a, zoomed: null, muted: false, floats: [],
    layout: b == null ? { Pane: a } : { Split: { axis: "Horizontal", children: [[0.5, { Pane: a }], [0.5, { Pane: b }]] } } };
  return [{ id: 10, name: "work", active_tab: entry.id, tabs: [entry], hidden: [], created_at: 0, last_active_at: 0 }];
}
function saved(alsoRemote = false): Groups {
  const old = session(1, 8, 9);
  return readGroups(JSON.stringify({
    ...initialGroups(), server: "before", groups: [{ id: 0, name: "Main" }, { id: 1, name: "Build", last: 1 }],
    active: 1, previous: 0, membership: { 1: 1 },
    remote: remoteTabs(old, [pane(8, first), pane(9, alsoRemote ? second : undefined)]),
  }));
}
test("a recovered remote leaf carries group and last tab across new numbers and a removed local split", () => {
  const all = session(7, 12);
  const old = saved();
  const keys = remoteTabs(all, [pane(12, first)]);
  const next = reconcile(old, all, "after", true, keys);
  expect(next.membership).toEqual({ 7: 1 });
  expect(next.active).toBe(1);
  expect(next.groups[1].last).toBe(7);
  expect(JSON.stringify(next)).not.toContain("private");
  expect(JSON.stringify(next)).not.toContain("not-saved");
  expect(reconcile(next, all, "after", false, keys)).toBe(next);
});
test("only exact unambiguous sets match, even for a reused id and identical cwd", () => {
  const all = session(1, 8);
  for (const input of [pane(8), pane(8, second), pane(8, first, "other"), pane(8, "missing"),
    { ...pane(8, first), exited: 0 }]) {
    const next = reconcile(saved(), all, "new", true, remoteTabs(all, [input]));
    expect(next.membership[1]).toBe(0);
    expect(next.groups[1].last).toBeUndefined();
  }
  const keys = remoteTabs(all, [pane(8, first)]);
  expect(reconcile(saved(true), all, "new", true, keys).active).toBe(0);
  expect(reconcile(saved(), all, "new", true, { ...keys, 9: keys[1] }).active).toBe(0);
  const bad = { ...saved(), remote: { ...keys, 2: keys[1] } };
  expect(reconcile(bad, all, "new", true, keys).active).toBe(0);
  expect(reconcile({ ...saved(), remote: undefined }, all, "new", true, keys).active).toBe(0);
});
test("reordered remote splits and floats compare by PTY identity", () => {
  const all = session(31, 50);
  all[0].tabs[0].floats.push({ pane: 51, bounds: [0, 0, 0.6, 0.4], minimized: true });
  const keys = remoteTabs(all, [pane(50, second), pane(51, first)]);
  expect(reconcile(saved(true), all, "after", false, keys).membership[31]).toBe(1);
  expect(reconcile(saved(true), all, "after", false, remoteTabs(all, [pane(50, first), pane(51, first)])).active).toBe(0);
});
