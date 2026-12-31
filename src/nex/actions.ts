// Requests to the Rex server, typed. Each runs once; a refusal is reported
// to the person (a toast), never retried.

import { isSSHDestination } from "../state/sshHosts";
export { isSSHDestination } from "../state/sshHosts";
import { Nex } from "nex-native";
import { currentSession, currentSessionId, currentTab, focusedPaneId, focusedPaneTarget, followedTab, model, paneInfo, sessionOfTab, sessions, status, tabOfPane, tabView } from "./client";
import { layoutPanes, localDirectory, type DirListing, type Direction, type ServerInfo, type SplitDirection } from "./types";
import { executeTarget, type PaneTarget } from "./target";
import { showToast } from "../state/toasts";

async function send<T = unknown>(request: Record<string, unknown> | string, quiet = false): Promise<T | null> {
  try {
    return (await Nex.request(request)) as T;
  } catch (e) {
    if (!quiet) showToast({ kind: "error", title: "OMG couldn't do that", body: String((e as Error)?.message ?? e) });
    return null;
  }
}

async function createSession(name?: string, cwd?: string | null, command?: string[] | null) {
  const reply = await send<{ Session: [number, number, number] }>({
    CreateSession: { name: name ?? null, cwd: cwd ?? null, command: command ?? null },
  });
  if (reply && "Session" in reply) {
    currentSessionId.set(reply.Session[0]);
    return reply.Session;
  }
  return null;
}

export async function newSession(name?: string, cwd?: string | null, command?: string[] | null): Promise<number | null> {
  return (await createSession(name, cwd, command))?.[0] ?? null;
}

export async function renameSession(session: number, name: string) {
  await send({ RenameSession: { session, name } });
}

export async function closeSession(session: number) {
  const all = sessions();
  const i = all.findIndex((s) => s.id === session);
  await send({ CloseSession: { session } });
  if (currentSessionId() === session) {
    const next = all[i + 1] ?? all[i - 1];
    currentSessionId.set(next ? next.id : null);
  }
}

/** Returns the created pane id so content can attach to that exact tab,
 * even if focus has moved by the time the server answers. */
export async function newTab(opts: { session?: number; cwd?: string | null; after?: number | null; command?: string[] | null } = {}) {
  const session = opts.session ?? currentSession()?.id;
  if (session == null) {
    return (await createSession(undefined, opts.cwd, opts.command))?.[2] ?? null;
  }
  // Plain new tabs are local, including when the focus is remote.
  const cwd = opts.cwd !== undefined ? opts.cwd : localDirectory(paneInfo(focusedPaneId()));
  const result = await send<{ Tab: [number, number] }>({
    NewTab: { session, cwd, after: opts.after ?? currentTab()?.id ?? null, command: opts.command ?? null },
  });
  return result?.Tab?.[1] ?? null;
}

export async function newRemoteTab(session: number, host: string): Promise<boolean> {
  if (!isSSHDestination(host) || currentSession()?.id !== session) return false;
  const reply = await send<{ Tab: [number, number] }>({ NewSshTab: { session, after: currentTab()?.id ?? null, host } });
  return !!reply?.Tab;
}

/** For focus-following tools. Null means the target went away. Errors for
 * the active target are returned to the caller, never retried elsewhere. */
export function runPaneCommand(target: PaneTarget, argv: string[], timeoutMs = 10_000) {
  return executeTarget(target, argv, timeoutMs, focusedPaneTarget, (op) => Nex.request(op));
}

export type PaneInputResult =
  | "sent"
  | "password-input"
  | "agent-not-foreground"
  | "target-mismatch"
  | "unsafe-payload"
  | "delivery-failed";

/** Submit exactly once. The server checks again at the PTY writer and
 * acknowledges the write, not command execution. Never retry an unknown result. */
export async function submitPaneInput(
  target: PaneTarget,
  text: string,
  autoAgent?: string,
  expectedForegroundPid?: number,
): Promise<PaneInputResult> {
  const connection = status();
  const pane = paneInfo(target.pane);
  if (focusedPaneTarget() !== target || !pane || connection.clientId == null ||
      (connection.server?.protocol ?? 0) < 10 || connection.generation !== target.serverGeneration) {
    return "target-mismatch";
  }
  if (pane.password_input !== false) return "password-input";
  if (autoAgent !== undefined && (!expectedForegroundPid || expectedForegroundPid !== pane.foreground_pid ||
      autoAgent !== pane.program || target.location !== "Local")) return "agent-not-foreground";
  try {
    const reply = await Nex.request({
      SubmitPaneInput: {
        pane: target.pane, client: connection.clientId, generation: target.generation,
        foreground_pid: pane.foreground_pid ?? null, auto_agent: autoAgent ?? null,
        text: text.replace(/\r\n/g, "\n"),
      },
    }) as { PaneInput: PaneInputResult };
    return reply.PaneInput ?? "delivery-failed";
  } catch {
    // No fallback to raw input, a newly focused pane or a replacement server.
    return "delivery-failed";
  }
}

export async function closeTab(tab: number) {
  await send({ CloseTab: { tab } });
}

export async function renameTab(tab: number, name: string | null) {
  await send({ RenameTab: { tab, name } });
}

/** The UI indexes visible tabs. The server removes the source and
 * inserts at a physical index, including tabs hidden by a built-in. */
function serverIndex(session: number, index: number): number {
  const all = model().sessions.find(s => s.id === session)?.tabs ?? [];
  const visible = sessions().find(s => s.id === session)?.tabs;
  if (!visible || all.length === visible.length) return index;
  const anchor = visible[index];
  return anchor ? all.findIndex(t => t.id === anchor.id) : all.length;
}

export async function moveTab(tab: number, index: number) {
  const owner = sessionOfTab(tab);
  if (owner) await send({ MoveTab: { tab, index: serverIndex(owner.id, index) } });
}

/** Moves a tab to another session (`index` null: its end). A tab this window
 * shows is followed there. */
export async function moveTabToSession(tab: number, session: number, index: number | null = null) {
  const shown = currentTab()?.id === tab;
  if (shown) followedTab.set(tab);
  try {
    if ((await send({ MoveTabToSession: { tab, session, index: index == null ? null : serverIndex(session, index) } })) == null || !shown) return;
    await selectTab(tab);
    currentSessionId.set(session);
  } finally {
    if (shown && followedTab() === tab) followedTab.set(null);
  }
}

/** Moves the current tab to the session after (1) or before (-1) its own. */
export async function moveCurrentTabToAdjacentSession(delta: number) {
  // The key held down: until the last move is done, "adjacent" is unknown.
  if (followedTab() != null) return;
  const t = currentTab();
  const to = adjacentSession(delta);
  if (t && to != null && to !== currentSessionId()) await moveTabToSession(t.id, to);
}

export async function selectTab(tab: number) {
  // A notification or an explicit plugin request can target a hidden tab.
  tabView()?.reveal(tab);
  await send({ SelectTab: { tab } }, true);
}

export async function muteTab(tab: number, muted: boolean) {
  await send({ MuteTab: { tab, muted } });
}

export async function split(pane: number, direction: SplitDirection) {
  await send({ Split: { pane, direction, share: null, cwd: null } });
}

export async function splitLocal(pane: number, direction: SplitDirection = "Auto") {
  await send({ SplitLocal: { pane, direction, share: null } });
}

export async function retrySsh(pane: number) {
  const context = paneInfo(pane)?.context;
  if (!context || (context.state !== "Reconnecting" && context.state !== "Attention")) return;
  await send({ RetrySsh: { pane, generation: context.generation } });
}

export async function closePane(pane: number) {
  await send({ ClosePane: { pane } });
}

export async function focusPane(pane: number) {
  await send({ FocusPane: { pane } }, true);
}

export async function focusDirection(pane: number, direction: Direction) {
  await send({ FocusDirection: { pane, direction } }, true);
}

export async function setShares(tab: number, path: number[], shares: number[]) {
  await send({ SetShares: { tab, path, shares } }, true);
}

export async function resizePane(pane: number, direction: Direction, amount: number) {
  await send({ ResizePane: { pane, direction, amount } }, true);
}

export async function balance(tab: number) {
  await send({ Balance: { tab } });
}

export async function zoom(pane: number, on?: boolean) {
  await send({ Zoom: { pane, zoom: on ?? null } });
}

/** Moves `pane` beside `target` on `direction`'s side (dragged onto its edge). */
export async function dockPane(pane: number, target: number, direction: SplitDirection) {
  await send({ DockPane: { pane, target, direction } });
}

/** Swaps two panes of a tab (one dragged onto the other's middle). */
/** Lifts a tiled pane out of its split to float above the tab. */
export async function floatPane(pane: number) {
  await send({ FloatPane: { pane, bounds: null } });
}

export async function swapPanes(a: number, b: number) {
  await send({ SwapPanes: { a, b } });
}

export async function swapDirection(pane: number, direction: Direction) {
  await send({ SwapDirection: { pane, direction } });
}

export async function movePaneToTab(pane: number, tab: number | null) {
  await send({ MovePaneToTab: { pane, tab } });
}

export async function renamePane(pane: number, name: string | null) {
  await send({ RenamePane: { pane, name } });
}

export async function markSeen(pane: number) {
  await send({ MarkSeen: { pane } }, true);
}

export async function clearScrollback(pane: number, screen: boolean) {
  await send({ ClearScrollback: { pane, screen } });
}

export async function listDir(pane: number, path: string | null): Promise<DirListing | null> {
  const reply = await send<{ Dir: DirListing }>({ ListDir: { pane, path } }, true);
  return reply && "Dir" in reply ? reply.Dir : null;
}

export async function serverInfo(): Promise<ServerInfo | null> {
  const reply = await send<{ ServerInfo: ServerInfo }>("ServerInfo", true);
  return reply && "ServerInfo" in reply ? reply.ServerInfo : null;
}

export async function stopServer() {
  await send("StopServer");
}

/** Sessions in order, relative to the current one. */
export function adjacentSession(delta: number): number | null {
  const all = sessions();
  if (all.length === 0) return null;
  const i = Math.max(0, all.findIndex((s) => s.id === currentSessionId()));
  return all[(i + delta + all.length) % all.length].id;
}

/** Tabs in order, relative to the active one. */
export async function adjacentTab(delta: number) {
  const s = currentSession();
  const t = currentTab();
  if (!s || !t) return;
  const i = s.tabs.findIndex((x) => x.id === t.id);
  const next = s.tabs[(i + delta + s.tabs.length) % s.tabs.length];
  if (next) await selectTab(next.id);
}

export async function goToTab(index: number) {
  const s = currentSession();
  if (!s || s.tabs.length === 0) return;
  // -1 is the last tab, as ⌘9.
  const tab = index < 0 ? s.tabs[s.tabs.length - 1] : s.tabs[index];
  if (tab) await selectTab(tab.id);
}

export async function moveCurrentTab(delta: number) {
  const s = currentSession();
  const t = currentTab();
  if (!s || !t) return;
  const i = s.tabs.findIndex((x) => x.id === t.id);
  const j = Math.max(0, Math.min(s.tabs.length - 1, i + delta));
  if (j !== i) await moveTab(t.id, j);
}

/** Focus the previous or next pane of the current tab, in reading order. */
export async function cyclePane(delta: number) {
  const t = currentTab();
  if (!t) return;
  const panes = layoutPanes(t.layout);
  const i = panes.indexOf(t.focused);
  const next = panes[(i + delta + panes.length) % panes.length];
  if (next != null) await focusPane(next);
}

export function paneCount(paneId: number): number {
  const where = tabOfPane(paneId);
  return where ? layoutPanes(where.tab.layout).length : 0;
}

export { model };

/** The shell new panes start; `null` for the platform's default. */
export async function setShell(command: string[] | null): Promise<void> {
  await send({ SetShell: { command } }, true);
}
