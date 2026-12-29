import { focusPane, selectTab } from "./actions";
import { currentSessionId, tabOfPane } from "./client";
import type { Activity } from "./types";

/** Shared by the Activity popover and the optional grouped inspector. */
export const activityOrder: Exclude<Activity, "Idle">[] = ["Blocked", "Error", "Working", "Done"];

export function showActivityPane(pane: number) {
  const where = tabOfPane(pane);
  if (!where) return;
  currentSessionId.set(where.session.id);
  void selectTab(where.tab.id);
  void focusPane(pane);
}
