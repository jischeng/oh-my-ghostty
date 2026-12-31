import { focusPane, markSeen, selectTab } from "./actions";
import { currentSessionId, paneInfo, tabOfPane, tabView } from "./client";
import { closeEditor } from "../extensions/editor";
import { foreground, paneState, paneView, revealSource } from "../extensions/pane";
import type { PaneSource } from "./paneState";
export { activityOrder } from "./paneState";

/** Do not acknowledge the hidden source merely because it shares a pane.
 * Acknowledging a report is distinct from stopping or dismissing its work. */
export function acknowledgeSource(id: number, source: PaneSource = foreground(id)) {
  if (source === "view") {
    const view = paneView(id);
    const act = view?.activity();
    if (act === "Done" || act === "Error") view?.markSeen?.();
  } else {
    const p = paneInfo(id);
    if (p && (p.bell || p.activity === "Done")) void markSeen(id);
  }
}

export function showActivityPane(pane: number, source?: PaneSource) {
  const where = tabOfPane(pane);
  const info = paneInfo(pane);
  if (!where || !info) return;
  const target = source ?? paneState(info).source;
  if (!revealSource(pane, target)) return;
  closeEditor();
  tabView()?.reveal(where.tab.id);
  currentSessionId.set(where.session.id);
  void selectTab(where.tab.id);
  void focusPane(pane);
  acknowledgeSource(pane, target);
}
