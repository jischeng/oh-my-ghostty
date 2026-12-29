// OMG's four original agent status icons. Only unseen activity should
// temporarily replace the user's choice. Opening a pane acknowledges its
// current report without changing the status shown in the Activity list.
import { tabPanes, type Activity, type Model, type PaneInfo } from "../nex/types";

export const iconIds = ["omg", "omg-success", "omg-error", "omg-asking"] as const;
export type AppIconId = typeof iconIds[number];

export function validIconId(id: unknown): AppIconId {
  return iconIds.find(value => value === id) ?? "omg";
}

const priority: Record<Activity, number> = { Idle: 0, Working: 0, Done: 1, Error: 2, Blocked: 3 };
type Report = Pick<PaneInfo, "activity" | "activity_message">;

export function createActivityIcon() {
  let seen = new Map<number, Report>();
  return (model: Model, focused: number | null, enabled: (activity: Activity) => boolean) => {
    const unmuted = new Set<number>();
    for (const session of model.sessions) {
      for (const tab of session.tabs) {
        if (!tab.muted) for (const id of tabPanes(tab)) unmuted.add(id);
      }
    }
    const next = new Map<number, Report>();
    let highest = 0;
    for (const pane of model.panes) {
      const rank = priority[pane.activity];
      if (!rank || pane.exited != null || !unmuted.has(pane.id)) continue;
      const old = seen.get(pane.id);
      if (pane.id === focused || (old?.activity === pane.activity && old.activity_message === pane.activity_message)) {
        next.set(pane.id, { activity: pane.activity, activity_message: pane.activity_message });
      } else if (enabled(pane.activity)) {
        highest = Math.max(rank, highest);
      }
    }
    seen = next;
    return highest ? iconIds[highest] : null;
  };
}
