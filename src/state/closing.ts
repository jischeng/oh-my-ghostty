// Ask before ending a busy program. A confirmation applies only to the
// exact panes the user saw, even when another client edits the layout.
import { paneView } from "../extensions/pane";
import { Nex } from "nex-native";
import * as A from "../nex/actions";
import { model, sessions, status } from "../nex/client";
import { sameLocation } from "../nex/target";
import { sshTarget, tabPanes, type Model, type PaneInfo, type Status } from "../nex/types";
import { isShell, sessionTitle } from "../workspace/titles";
import { settings } from "./settings";
import { confirmClose } from "./ui";

type Target = { pane: number } | { tab: number } | { session: number };

function members(target: Target, m: Model): number[] | null {
  if ("session" in target) {
    const s = m.sessions.find(s => s.id === target.session);
    return s ? [...s.tabs.flatMap(tabPanes), ...(s.hidden ?? [])] : null;
  }
  for (const s of m.sessions) {
    for (const t of s.tabs) {
      if ("tab" in target && t.id !== target.tab) continue;
      const ids = tabPanes(t);
      if ("pane" in target) {
        if (!ids.includes(target.pane)) continue;
        if (ids.length > 1) return [target.pane];
      }
      // The server removes a session's hidden panes with its last tab.
      return s.tabs.length === 1 ? [...ids, ...(s.hidden ?? [])] : ids;
    }
  }
  return "pane" in target ? [target.pane] : null;
}

/** Numeric IDs are reused across server restarts. Titles and terminal
 * output may change while the dialog is open without changing its target. */
export function closeScope(target: Target, m: Model, server: Status) {
  if (server.state !== "connected") return null;
  const ids = members(target, m);
  if (!ids) return null;
  const selected = new Set(ids);
  const panes = m.panes.filter(p => selected.has(p.id));
  if (panes.length !== ids.length) return null;
  const contexts = new Map(panes.map(p => [p.id, p.context]));
  const current = (next: Model, connection: Status) => {
    if (connection.state !== "connected" || connection.generation !== server.generation) return false;
    const now = members(target, next);
    if (!now || now.length !== contexts.size || !now.every(id => contexts.has(id))) return false;
    let matched = 0;
    for (const p of next.panes) {
      const before = contexts.get(p.id);
      if (!before) continue;
      if (before.generation !== p.context.generation || !sameLocation(before.location, p.context.location)) return false;
      matched++;
    }
    return matched === contexts.size;
  };
  return { panes, current };
}

function busy(p: PaneInfo): boolean {
  return p.exited == null && (!!sshTarget(p) || !isShell(p.program) || p.pid == null || Nex.hasChildren(p.pid));
}

export function programName(p: PaneInfo): string {
  const ssh = sshTarget(p);
  if (ssh) return `SSH session on ${ssh.host}`;
  return p.name || p.title || p.program || "the program";
}

function ask(target: Target, title: string, confirm: string, run: () => void) {
  const scope = closeScope(target, model(), status());
  if (!scope) return;
  const { panes, current } = scope;
  const mode = settings().closeConfirm;
  // Closing a session also ends tabs hidden by the window's group projection.
  const other = "session" in target
    ? (model().sessions.find(s => s.id === target.session)?.tabs.length ?? 0)
      - (sessions().find(s => s.id === target.session)?.tabs.length ?? 0)
    : 0;
  const views = panes.map(p => paneView(p.id));
  const active = views.filter(v => v?.active());
  if (other <= 0 && (!panes.length || mode === "never" || (mode === "ifRunning" && !active.length && !panes.some(busy)))) {
    run();
    return;
  }
  const valid = () => current(model(), status()) && panes.every((p, i) => paneView(p.id) === views[i]);
  const running = panes.filter(p => p.exited == null);
  const what = running.length === 1 ? programName(running[0]) : `${running.length} programs`;
  const offline = running.some(p => sshTarget(p) && p.context.state !== "Ready");
  const body = !running.length ? "The program has already ended." :
    offline ? `Close ${what}? Remote programs may keep running while disconnected.` :
    `${what} will end.${"pane" in target && panes.length === 1 ? " Programs in other panes keep running." : ""}`;
  const extra = other > 0 ? " This includes " + (other === 1 ? "one tab" : other + " tabs") + " in other groups." : "";
  const agent = active.length ? " This will also end " + active.map(v => v!.name).join(", ") + "." : "";
  confirmClose.set({ title, body: body + extra + agent, confirm, valid, run: () => { if (valid()) run(); } });
}

export function requestClosePane(pane: number) {
  ask({ pane }, "Close this pane?", "Close Pane", () => A.closePane(pane));
}

export function requestCloseTab(tab: number) {
  ask({ tab }, "Close this tab?", "Close Tab", () => A.closeTab(tab));
}

export function requestCloseSession(session: number) {
  const s = model().sessions.find(s => s.id === session);
  if (s) ask({ session }, `Close the session “${sessionTitle(s)}”?`, "Close Session", () => A.closeSession(session));
}
