// Closing an idle shell just closes it. With a program running in it, in
// front or in the background, it asks first, naming what will end.
// Settings ▸ Interface ▸ Closing can make it ask always, or never.

import { Nex } from "nex-native";
import * as A from "../nex/actions";
import { model, paneInfo, sessions } from "../nex/client";
import { tabPanes } from "../nex/types";
import { isShell, sessionTitle } from "../workspace/titles";
import { settings } from "./settings";
import { confirmClose } from "./ui";

/** Whether closing `panes` would end a program. A pane started on a program
 * of its own (no shell) runs it until it exits; a shell does while it has
 * child processes (`at_prompt` needs the shell's integration, so it can not
 * tell, and says nothing of background jobs). */
function busy(panes: number[]): boolean {
  return panes.some((id) => {
    const p = paneInfo(id);
    if (!p || p.exited !== null) return false;
    return !isShell(p.program) || p.pid === null || Nex.hasChildren(p.pid);
  });
}

function ask(panes: number[], title: string, body: string, confirm: string, run: () => void) {
  const mode = settings().closeConfirm;
  if (mode === "never" || (mode === "ifRunning" && !busy(panes))) {
    run();
    return;
  }
  confirmClose.set({ title, body, confirm, run });
}

function programName(id: number): string {
  const p = paneInfo(id);
  return p?.name || p?.title || p?.program || "the program";
}

export function requestClosePane(pane: number) {
  ask([pane], "Close this pane?", `${programName(pane)} will end. Programs in other panes keep running.`, "Close Pane", () =>
    A.closePane(pane),
  );
}

export function requestCloseTab(tab: number) {
  const t = model()
    .sessions.flatMap((s) => s.tabs)
    .find((x) => x.id === tab);
  if (!t) return;
  const panes = tabPanes(t);
  const what = panes.length === 1 ? programName(panes[0]) : `${panes.length} programs`;
  ask(panes, "Close this tab?", `${what} will end.`, "Close Tab", () => A.closeTab(tab));
}

export function requestCloseSession(session: number) {
  const s = model().sessions.find((x) => x.id === session);
  if (!s) return;
  const visible = sessions().find(x => x.id === session)?.tabs.length ?? 0;
  if (visible < s.tabs.length) {
    const other = s.tabs.length - visible;
    confirmClose.set({
      title: `Close the session “${sessionTitle(s)}”?`,
      body: `All programs in this session will end, including ${other === 1 ? "one tab" : other + " tabs"} in other groups.`,
      confirm: "Close Session", run: () => void A.closeSession(session),
    });
    return;
  }
  // Its hidden panes end with it, also when its tabs were moved elsewhere.
  const panes = [...s.tabs.flatMap((t) => tabPanes(t)), ...(s.hidden ?? [])];
  if (panes.length === 0) return void A.closeSession(session);
  const tabs = s.tabs.length === 0 ? "" : s.tabs.length === 1 ? "tab and " : `${s.tabs.length} tabs and `;
  ask(
    panes,
    `Close the session “${sessionTitle(s)}”?`,
    `Its ${tabs}${panes.length === 1 ? "program" : `${panes.length} programs`} will end.`,
    "Close Session",
    () => A.closeSession(session),
  );
}
