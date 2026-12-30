// A built-in may temporarily draw the body of an existing pane. The shell,
// split geometry, and server-side names stay intact. Hidden views still
// participate in activity and closing, but never take keyboard focus.
import { computed, signal, type JSX } from "nsh";
import { focusedPaneId } from "../nex/client";
import type { ProgramKind } from "../ui/program";
import { visibleTabActivity } from "../state/settings";
import type { Activity } from "../nex/types";

export interface PaneView {
  key: number;
  name: string;
  visible: () => boolean;
  title: () => string;
  program: () => ProgramKind;
  active: () => boolean;
  activity: () => Activity;
  /** Optional status detail (pending permission title, error text, active tool). */
  activityMessage?: () => string;
  /** Optional hook to acknowledge unacknowledged status (e.g. Done / Error -> Idle). */
  markSeen?: () => void;
  /** Reveal the existing view on explicit activity navigation. Never starts a process. */
  reveal?: () => void;
  /** Whether this view represents a native ACP agent session. */
  isAgent?: () => boolean;
  render: () => JSX.Element;
}

const views = signal(new Map<number, PaneView>());

export function setPaneView(pane: number, view: PaneView | null) {
  const next = new Map(views());
  if (view) next.set(pane, view);
  else next.delete(pane);
  views.set(next);
}

/** Reactive read-only snapshot of all registered pane views (visible or hidden). */
export const paneViews = (): ReadonlyMap<number, PaneView> => views();
export const paneView = (pane: number) => views().get(pane);
export function visibleView(pane: number) {
  const view = paneView(pane);
  return view?.visible() ? view : undefined;
}

export function paneViewActivityMessage(pane: number): string {
  return paneView(pane)?.activityMessage?.() ?? "";
}

export function markPaneViewSeen(pane: number): void {
  paneView(pane)?.markSeen?.();
}

export function isAgentPaneView(pane: number): boolean {
  return paneView(pane)?.isAgent?.() ?? false;
}

const ACTIVITY_ORDER: readonly Activity[] = ["Blocked", "Error", "Working", "Done", "Idle"];

/** Highest-urgency raw activity combining terminal and any in-pane view (including hidden views). */
export function paneRawActivity(id: number, terminal: Activity = "Idle"): Activity {
  const view = paneView(id)?.activity() ?? "Idle";
  return ACTIVITY_ORDER.indexOf(terminal) <= ACTIVITY_ORDER.indexOf(view) ? terminal : view;
}

/** A running native view can request attention even while its shell is visible. */
export function paneTabActivity(id: number, terminal: Activity = "Idle"): Activity {
  const a = visibleTabActivity(terminal);
  const b = visibleTabActivity(paneView(id)?.activity() ?? "Idle");
  return ACTIVITY_ORDER.indexOf(a) <= ACTIVITY_ORDER.indexOf(b) ? a : b;
}

export const inPaneView = computed(() => {
  const id = focusedPaneId();
  return id != null && !!visibleView(id);
});
