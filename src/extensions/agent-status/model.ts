import { t } from "../../state/i18n";
import { activityOrder } from "../../nex/activity";
import { tabPanes, type Activity as PaneActivity, type Model, type PaneInfo, type Status } from "../../nex/types";
import { paneView } from "../pane";

export type GroupBy = "project" | "host";
type Connection = Pick<Status, "state" | "generation">;
type Activity = typeof activityOrder[number];
export const activityLabels = {
  get Blocked() { return t("ext.agentStatus.waiting"); },
  get Error() { return t("activity.error"); },
  get Working() { return t("activity.working"); },
  get Done() { return t("activity.done"); },
};

export interface PaneViewStatus {
  activity: PaneActivity;
  title?: string | null;
  message?: string | null;
}

export interface Entry {
  pane: number;
  session: number;
  tab: number;
  generation: string;
  server: number;
  location: string;
  host: string;
  project: string;
  activity: Activity;
  title: string;
  message: string;
  progress: number | null;
  sessionName: string;
  heading: string;
  groupCount?: number;
}

function display(value?: string | null) {
  return (value ?? "").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 512);
}

function ready(p: PaneInfo) {
  return p.exited == null && p.context?.state === "Ready" && p.context.location !== "Unknown" && !!p.context.generation;
}

function defaultViewStatus(id: number): PaneViewStatus | null {
  const v = paneView(id);
  if (!v) return null;
  const activity = v.activity();
  return {
    activity,
    title: v.title(),
    message: v.activityMessage?.() ?? "",
  };
}

/** Project means the exact reported working directory on a particular host.
 * Do not inspect the repository, terminal text or process tree. */
export function entries(
  model: Model,
  status: Connection,
  by: GroupBy,
  viewStatus: (paneId: number) => PaneViewStatus | null | undefined = defaultViewStatus,
): Entry[] {
  if (status.state !== "connected") return [];
  const panes = new Map(model.panes.map((p) => [p.id, p]));
  const groups = new Map<string, Entry[]>();
  for (const session of model.sessions) for (const tab of session.tabs) {
    for (const id of tabPanes(tab)) {
      const p = panes.get(id);
      if (!p || !ready(p)) continue;
      const vs = viewStatus(id);
      const viewAct: Activity | null = vs?.activity && vs.activity !== "Idle" ? vs.activity : null;
      const termAct: Activity | null = p.activity !== "Idle" ? p.activity : null;
      const progress = p.progress != null && Number.isFinite(p.progress) ? Math.max(0, Math.min(100, Math.round(p.progress))) : null;
      if (!termAct && !viewAct && progress == null) continue;
      const viewWins = !!viewAct && (!termAct || activityOrder.indexOf(viewAct) <= activityOrder.indexOf(termAct));
      const activity: Activity = viewWins ? viewAct! : (termAct ?? "Working");
      const loc = p.context.location;
      const remote = typeof loc === "object" ? loc.Ssh : null;
      const host = remote ? "SSH · " + display(remote.host) : t("common.local");
      const project = display(p.cwd) || t("ext.agentStatus.noDirectory");
      const key = JSON.stringify([remote?.host ?? null, by === "project" ? p.cwd : null]);
      const group = groups.get(key) ?? [];
      const title = viewWins
        ? (display(p.name) || display(vs?.title) || display(p.program_status?.title) || display(p.program_status?.app) || display(p.program) || "Pane " + id)
        : (display(p.name) || display(p.program_status?.title) || display(p.program_status?.app) || display(p.program) || "Pane " + id);
      const message = viewWins ? display(vs?.message) : display(p.activity_message);
      group.push({
        pane: id, tab: tab.id, session: session.id, generation: p.context.generation, server: status.generation,
        location: JSON.stringify(loc), host, project, activity,
        title, message, progress: viewWins ? null : progress, sessionName: display(session.name), heading: "",
      });
      groups.set(key, group);
    }
  }
  const compare = (a: Entry, b: Entry) => activityOrder.indexOf(a.activity) - activityOrder.indexOf(b.activity);
  const sorted = Array.from(groups.values(), (group) => group.sort(compare)).sort((a, b) => compare(a[0]!, b[0]!));
  return sorted.flatMap((group) => {
    const first = group[0]!;
    first.heading = by === "project" ? first.project + " · " + first.host : first.host;
    first.groupCount = group.length;
    return group;
  });
}

/** A reused pane id after reconnect, or a stale row after a move, cannot
 * redirect a click. Check both the owner and the current attachment. */
export function stillHere(row: Entry, model: Model, status: Connection) {
  if (status.state !== "connected" || row.server !== status.generation) return false;
  const p = model.panes.find((pane) => pane.id === row.pane);
  const session = model.sessions.find((item) => item.id === row.session);
  const tab = session?.tabs.find((item) => item.id === row.tab);
  return !!p && ready(p) && p.context.generation === row.generation &&
    JSON.stringify(p.context.location) === row.location && !!tab && tabPanes(tab).includes(row.pane);
}
