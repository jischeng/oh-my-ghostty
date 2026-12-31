// Which gap a dragged tab goes to, and how far the others move over for it.
//
//   nsh test tests/tab-shift.test.ts

import { expect, test } from "nsh/test";
import { shiftsFor } from "../src/state/tabDrag";
import { createSidebarFolds } from "../src/workspace/SidebarHosts";
import { nearestPlace } from "../src/workspace/Sidebar";

const all = [
  { id: 1, tabs: [{ id: 10 }, { id: 11 }, { id: 12 }] },
  { id: 2, tabs: [{ id: 20 }, { id: 21 }] },
  { id: 3, tabs: [{ id: 30 }] },
] as any[];

function shifted(tab: number, session: number, index: number) {
  const { tabs, groups } = shiftsFor(all, tab, { session, index });
  const moved = (m: Map<number, number>) => [...m].filter(([, by]) => by !== 0).map(([id, by]) => `${id}:${by}`).join(" ");
  return { tabs: moved(tabs), groups: moved(groups) };
}

test("folded workspace rows never attract drops and host projections fold separately", () => {
  const folds = createSidebarFolds();
  folds.toggle(undefined, 2);
  expect(folds.has("ssh:build", 2)).toBe(false);
  expect(nearestPlace(all, 10, 180, true, folds)?.place).toEqual({ session: 3, index: 0 });
});

test("in its session, only the tabs it passes move over", () => {
  expect(shifted(10, 1, 0)).toEqual({ tabs: "", groups: "" });
  expect(shifted(10, 1, 1)).toEqual({ tabs: "11:-1", groups: "" });
  expect(shifted(10, 1, 2)).toEqual({ tabs: "11:-1 12:-1", groups: "" });
  expect(shifted(12, 1, 1)).toEqual({ tabs: "11:1", groups: "" });
});

test("into a later session, the sessions between move up", () => {
  expect(shifted(11, 2, 0)).toEqual({ tabs: "12:-1 20:1 21:1", groups: "2:-1" });
  expect(shifted(11, 2, 2)).toEqual({ tabs: "12:-1", groups: "2:-1" });
  expect(shifted(11, 3, 1)).toEqual({ tabs: "12:-1", groups: "2:-1 3:-1" });
});

test("into an earlier session, the sessions between move down", () => {
  expect(shifted(30, 1, 1)).toEqual({ tabs: "11:1 12:1", groups: "2:1 3:1" });
  expect(shifted(20, 1, 3)).toEqual({ tabs: "21:-1", groups: "2:1" });
});

test("off the tabs, or once they are gone, nothing moves", () => {
  expect(shiftsFor(all, 10, null).tabs.size).toBe(0);
  expect(shiftsFor(all, 99, { session: 1, index: 0 }).tabs.size).toBe(0);
  expect(shiftsFor(all, 10, { session: 99, index: 0 }).groups.size).toBe(0);
});

test("an older server's tabs stay in their session", () => {
  const over = (across: boolean) => nearestPlace(all, 10, 1000, across)!.place;
  expect(over(true)).toEqual({ session: 3, index: 1 });
  expect(over(false)).toEqual({ session: 1, index: 2 });
});
