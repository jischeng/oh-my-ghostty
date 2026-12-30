import { focusPane, selectTab } from "./actions";
import { currentSessionId, paneInfo, tabOfPane, tabView } from "./client";
import { paneView } from "../extensions/pane";
import type { Activity } from "./types";

/** Shared by the Activity popover, Inbox and the grouped inspector. */
export const activityOrder: Exclude<Activity, "Idle">[] = ["Blocked", "Error", "Working", "Done"];

export function showActivityPane(pane: number) {
  const where = tabOfPane(pane);
  if (!where) return;
  const view = paneView(pane);
  const activity = view?.activity();
  const terminal = paneInfo(pane)?.activity ?? "Idle";
  tabView()?.reveal(where.tab.id);
  // A more urgent terminal signal belongs to the shell. Explicit navigation
  // to an agent event should also uncover a hidden approval or reply.
  if (activity && activity !== "Idle" &&
      (terminal === "Idle" || activityOrder.indexOf(activity) <= activityOrder.indexOf(terminal))) {
    view?.reveal?.();
  }
  currentSessionId.set(where.session.id);
  void selectTab(where.tab.id);
  void focusPane(pane);
}
