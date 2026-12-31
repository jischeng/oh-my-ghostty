import type { Activity, PaneInfo, TabInfo } from "./types";

/** Protocols own their raw events. The host owns which surface is visible
 * and which report needs attention. Neither implies the other. */
export type PaneSource = "terminal" | "view";
export type Presentation = "foreground" | "background" | "detached";
export type PaneEvent = "reveal" | "hide" | "detach";

/** Detached instances are terminal. Late callback delivery is harmless. */
export function transitionPresentation(state: Presentation, event: PaneEvent): Presentation {
  if (state === "detached" || event === "detach") return "detached";
  return event === "reveal" ? "foreground" : "background";
}

export const activityOrder: Exclude<Activity, "Idle">[] = ["Blocked", "Error", "Working", "Done"];
export const paneActivityOrder: readonly Activity[] = [...activityOrder, "Idle"];

export interface PaneReport {
  activity: Activity;
  /** A bell is a terminal event even when both activity reports are idle. */
  bell?: boolean;
  /** Elapsed time since this source produced output, as of this snapshot. */
  ageMs?: number;
  message?: string | null;
  title?: string | null;
}

export interface ViewReport extends PaneReport {
  key?: number;
  activityId?: string | number;
  visible?: boolean;
}

/** Floating panes remain above a zoomed tile. A minimized float is not seen. */
export function paneIsShown(tab: TabInfo, id: number): boolean {
  const floating = tab.floats?.find(f => f.pane === id);
  return floating ? !floating.minimized : tab.zoomed == null || tab.zoomed === id;
}

export const foregroundSource = (view: Pick<ViewReport, "visible"> | null | undefined): PaneSource =>
  view && view.visible !== false ? "view" : "terminal";

export type ReportingPane = Pick<PaneInfo, "id" | "activity" | "activity_message" | "program_status" | "bell">
  & Partial<Pick<PaneInfo, "last_output_ms">>;

/** OSC 7501 and protocol-backed views adapt to the same host report. */
export function terminalReport(p: ReportingPane): PaneReport {
  return { activity: p.activity, bell: p.bell, ageMs: p.last_output_ms,
    message: p.activity_message, title: p.program_status?.title };
}

export interface SourcedReport {
  key: string;
  source: PaneSource;
  report: PaneReport;
  visible: boolean;
  viewKey?: number;
}

/** A tab badge is a summary. Lists and acknowledgements keep both sources,
 * even when their states, titles and messages happen to be identical. */
export function paneReports(p: ReportingPane, view?: ViewReport | null): SourcedReport[] {
  const shown = foregroundSource(view);
  const terminal: SourcedReport = {
    key: "terminal:" + p.id, source: "terminal", report: terminalReport(p), visible: shown === "terminal",
  };
  if (!view) return [terminal];
  const content: SourcedReport = {
    key: "view:" + p.id + ":" + view.key, source: "view", viewKey: view.key, report: view, visible: shown === "view",
  };
  return resolvePaneState(terminal.report, view).source === "view" ? [content, terminal] : [terminal, content];
}

/** Equal live reports favour the view, including a hidden approval.
 * With no activity, navigation and presentation follow the foreground. */
export function resolvePaneState(terminal: PaneReport, view?: ViewReport | null) {
  const foreground = foregroundSource(view);
  const fromView = !!view && (view.activity === "Idle"
    ? terminal.activity === "Idle" && !terminal.bell && foreground === "view"
    : paneActivityOrder.indexOf(view.activity) <= paneActivityOrder.indexOf(terminal.activity));
  const source: PaneSource = fromView ? "view" : "terminal";
  return {
    foreground,
    source,
    report: fromView ? view! : terminal,
    visible: foreground === source,
  };
}
