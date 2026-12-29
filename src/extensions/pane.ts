// A built-in may temporarily draw the body of an existing pane. The shell,
// split geometry, and server-side names stay intact. Hidden views still
// participate in activity and closing, but never take keyboard focus.
import { computed, signal, type JSX } from "nsh";
import { focusedPaneId } from "../nex/client";
import type { ProgramKind } from "../ui/program-icon";
import type { Activity } from "../nex/types";

interface PaneView {
  key: number;
  name: string;
  visible: () => boolean;
  title: () => string;
  program: () => ProgramKind;
  active: () => boolean;
  activity: () => Activity;
  render: () => JSX.Element;
}

const views = signal(new Map<number, PaneView>());

export function setPaneView(pane: number, view: PaneView | null) {
  const next = new Map(views());
  if (view) next.set(pane, view);
  else next.delete(pane);
  views.set(next);
}

export const paneView = (pane: number) => views().get(pane);
export function visibleView(pane: number) {
  const view = paneView(pane);
  return view?.visible() ? view : undefined;
}

export const inPaneView = computed(() => {
  const id = focusedPaneId();
  return id != null && !!visibleView(id);
});
