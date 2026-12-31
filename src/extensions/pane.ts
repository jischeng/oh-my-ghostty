// A plugin owns its protocol, content and tools. The host owns presentation,
// focus, activity routing and the split/close controls of the underlying pane.
import { batch, cleanup, computed, signal, type JSX, type Signal } from "nsh";
import { focusedPaneId } from "../nex/client";
import { foregroundSource, resolvePaneState, terminalReport, transitionPresentation, type ReportingPane, type PaneSource, type Presentation, type ViewReport } from "../nex/paneState";
import { visibleTabActivity } from "../state/settings";
import type { Activity } from "../nex/types";
import type { ProgramKind } from "../ui/program";
import type { IconName } from "../ui/icons";

export interface PaneAction {
  id: string;
  icon: IconName;
  label: string;
  compact?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  run: () => void;
}

export type DismissReason = "escape" | "close";

/** Scoped to one rendered instance. Local menus or searches can handle a
 * dismissal first. Native marked text keeps Escape while composing. */
export interface PaneInput {
  composing: Signal<boolean>;
  onDismiss: (handle: (reason: DismissReason) => boolean) => void;
}

export interface PaneContent {
  name: string;
  /** A dedicated pane closes like a normal split. An attached view returns
   * to the shell without closing an existing terminal. */
  dedicated: boolean;
  /** Persistent views keep their foreground content on Escape. Local menus,
   * search/history, IME and stopping the current turn still take it first. */
  persistent?: boolean;
  valid: () => boolean;
  title: () => string;
  program: () => ProgramKind;
  /** Work that would be lost on close. Never used for display identity. */
  active: () => boolean;
  activity: () => Activity;
  activityMessage?: () => string;
  /** Last meaningful output from this instance, independent of the underlying PTY. */
  activityAt?: () => number;
  /** Stable identity of a request, even when the next request has identical copy. */
  activityId?: () => string | number | undefined;
  notificationTitle?: (activity: Activity) => string | undefined;
  markSeen?: () => void;
  onReveal?: () => void;
  /** Release protocol state once on removal or replacement, never on hide. */
  onDetach?: () => void;
  actions?: () => PaneAction[];
  end?: PaneAction;
  render: (input: PaneInput) => JSX.Element;
}

export interface PaneView extends Omit<PaneContent, "render"> {
  render: () => JSX.Element;
  composing: () => boolean;
  dismiss: (reason: DismissReason) => boolean;
  key: number;
  visible: () => boolean;
  reveal: () => boolean;
  hide: () => void;
  detach: () => void;
}

const views = signal(new Map<number, PaneView>());
let serial = 0;
export const mountedPaneViews = () => views().entries();
export const paneView = (pane: number) => views().get(pane);

/** A stale event from a replaced view must never reveal or detach its successor. */
export function mountPaneView(pane: number, content: PaneContent): PaneView {
  const presentation = signal<Presentation>("foreground");
  const current = () => paneView(pane) === view;
  const composing = signal(false);
  let dismissInner: ((reason: DismissReason) => boolean) | undefined;
  const view: PaneView = {
    ...content,
    key: ++serial,
    composing,
    render: () => content.render({
      composing,
      onDismiss(handle) {
        dismissInner = handle;
        cleanup(() => {
          if (dismissInner !== handle) return;
          dismissInner = undefined;
          composing.set(false);
        });
      },
    }),
    dismiss(reason) {
      // A stale or composing view must never pass a close through to the PTY.
      if (!current() || !view.visible() || composing() || dismissInner?.(reason)) return true;
      if (reason === "escape" && view.persistent) return true;
      if (reason === "close" && view.dedicated) return false;
      view.hide();
      return true;
    },
    visible: () => presentation() === "foreground",
    reveal() {
      if (!current() || !content.valid()) return false;
      presentation.set(transitionPresentation(presentation(), "reveal"));
      content.onReveal?.();
      return true;
    },
    hide() {
      if (current()) presentation.set(transitionPresentation(presentation(), "hide"));
    },
    detach() {
      if (!current()) return;
      const next = new Map(views());
      next.delete(pane);
      batch(() => {
        presentation.set(transitionPresentation(presentation(), "detach"));
        views.set(next);
        content.onDetach?.();
      });
    },
  };
  batch(() => {
    paneView(pane)?.detach();
    views.set(new Map(views()).set(pane, view));
  });
  return view;
}

export function foreground(pane: number): PaneSource {
  const view = paneView(pane);
  return foregroundSource(view && { visible: view.visible() });
}

export function visibleView(pane: number) {
  return foreground(pane) === "view" ? paneView(pane) : undefined;
}

export function viewReport(id: number): ViewReport | undefined {
  const v = paneView(id);
  if (!v) return;
  const at = v.activityAt?.();
  return {
    key: v.key, activity: v.activity(), activityId: v.activityId?.(), visible: v.visible(),
    title: v.title(), message: v.activityMessage?.(), ageMs: at == null ? undefined : Math.max(0, Date.now() - at),
  };
}

export function paneState(p: ReportingPane) {
  return resolvePaneState(terminalReport(p), viewReport(p.id));
}

export function revealSource(id: number, source: PaneSource) {
  const view = paneView(id);
  if (source === "view") return !!view?.reveal();
  view?.hide();
  return true;
}

export function paneTabActivity(id: number, terminal: Activity = "Idle"): Activity {
  const view = paneView(id);
  return resolvePaneState({ activity: visibleTabActivity(terminal) },
    view && { activity: visibleTabActivity(view.activity()), visible: view.visible() }).report.activity;
}

export const inPaneView = computed(() => {
  const id = focusedPaneId();
  return id != null && !!visibleView(id);
});
