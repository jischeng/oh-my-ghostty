// OMG's four original agent status icons. Only unseen activity should
// temporarily replace the user's choice. Opening a pane acknowledges its
// current report without changing the status shown in the Activity list.
import { tabPanes, type Activity, type Model, type PaneInfo } from "../nex/types";
import { paneReports, paneIsShown, type ViewReport } from "../nex/paneState";

export const iconIds = ["omg", "omg-success", "omg-error", "omg-asking"] as const;
export type AppIconId = typeof iconIds[number];

export function validIconId(id: unknown): AppIconId {
  return iconIds.find(value => value === id) ?? "omg";
}

const priority: Record<Activity, number> = { Idle: 0, Working: 0, Done: 1, Error: 2, Blocked: 3 };
type Report = Pick<PaneInfo, "activity" | "activity_message">;

export type ViewActivityReport = ViewReport;

export function createActivityIcon() {
  let seen = new Map<string, Report>();
  return (
    model: Model,
    focused: number | null,
    enabled: (activity: Activity) => boolean,
    viewReport?: (paneId: number) => ViewActivityReport | null | undefined,
  ) => {
    const unmuted = new Map<number, boolean>();
    for (const session of model.sessions) {
      for (const tab of session.tabs) {
        if (!tab.muted) for (const id of tabPanes(tab)) unmuted.set(id, paneIsShown(tab, id));
      }
    }
    const next = new Map<string, Report>();
    let highest = 0;
    for (const pane of model.panes) {
      if (pane.exited != null || !unmuted.has(pane.id)) continue;
      const vr = viewReport?.(pane.id);
      // Track ownership independently. A visible report cannot acknowledge
      // a hidden one with identical text, even when both are Done.
      const record = (key: string, activity: Activity, activity_message: string | null, visible: boolean) => {
        const rank = priority[activity];
        if (!rank || !enabled(activity)) return;
        const old = seen.get(key);
        if ((pane.id === focused && unmuted.get(pane.id) && visible) || (old?.activity === activity && old.activity_message === activity_message)) {
          next.set(key, { activity, activity_message });
        } else {
          highest = Math.max(rank, highest);
        }
      };
      for (const { key, source, report, visible } of paneReports(pane, vr)) {
        const identity = source === "view" ? JSON.stringify([key, vr?.activityId]) : key;
        record(identity, report.activity, report.message ?? null, visible);
      }
    }
    seen = next;
    return highest ? iconIds[highest] : null;
  };
}
