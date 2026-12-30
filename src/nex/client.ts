// The app's view of the Rex server: the model and connection status (both
// owned by Rust and mirrored here as accessors), the session this window
// shows, and the terminal events.

import { computed, effect, signal } from "nsh";
import { Nex } from "nex-native";
import { rememberSSHHost } from "../state/sshHosts";
import { share } from "./share";
import { resolveTarget, type PaneTarget } from "./target";
import { emptyModel, tabPanes, type Model, type PaneEvent, type PaneInfo, type SessionInfo, type Status, type TabInfo } from "./types";

const modelSource = signal<(() => unknown) | null>(null);
const statusSource = signal<(() => unknown) | null>(null);

/** The server's model (empty until connected). */
export const model = computed((last: Model | undefined): Model => share(last, (modelSource()?.() as Model | null) ?? emptyModel));

/** Whether the server's model has arrived: until then `model()` is empty
 * whatever the server holds. */
export const modelReceived = computed(() => modelSource()?.() != null);

const idleStatus: Status = {
  state: "idle",
  message: null,
  origin: null,
  address: null,
  clientId: null,
  server: null,
  generation: 0,
};

/** The connection's state. */
export const status = computed<Status>(() => (statusSource()?.() as Status | null) ?? idleStatus);

/** Whether the server can move a tab to another session (protocol 8): one
 * started by an older Nex keeps running after an update. */
export const canMoveToSession = computed(() => (status().server?.protocol ?? 0) >= 8);

/** The session this window shows (client-side: other clients show their own). */
export const currentSessionId = signal<number | null>(null);

/** Server ownership stays intact even when a window filters its tabs. */
export const serverSessions = computed(() => model().sessions);

/** Optional presentation supplied by a built-in. All tab navigation,
 * dragging and bulk tab actions use the same visible order. */
export const tabView = signal<{
  project: (all: SessionInfo[]) => SessionInfo[];
  reveal: (tab: number) => void;
} | null>(null);
export const sessions = computed(() => tabView()?.project(serverSessions()) ?? serverSessions());

/** A tab this window follows to another session: shown wherever it is until
 * the move is done, so no other tab shows (and counts as seen) meanwhile. */
export const followedTab = signal<number | null>(null);

export const currentSession = computed<SessionInfo | null>(() => {
  const id = currentSessionId();
  const all = sessions();
  const followed = followedTab();
  const at = followed == null ? undefined : all.find((s) => s.tabs.some((t) => t.id === followed));
  if (at) return at;
  return all.find((s) => s.id === id) ?? null;
});

export const currentTab = computed<TabInfo | null>(() => {
  const s = currentSession();
  if (!s) return null;
  const followed = followedTab();
  return s.tabs.find((t) => t.id === followed) ?? s.tabs.find((t) => t.id === s.active_tab) ?? s.tabs[0] ?? null;
});

export const focusedPaneId = computed<number | null>(() => currentTab()?.focused ?? null);

export function paneInfo(id: number | null | undefined): PaneInfo | undefined {
  if (id == null) return undefined;
  return model().panes.find((p) => p.id === id);
}

/** A focused target is stable across title/output changes. Switching away
 * and back creates a new target even when both panes have the same cwd. */
export const focusedPaneTarget = computed<PaneTarget | null>((last) =>
  resolveTarget(last, paneInfo(focusedPaneId()), status()),
);

export function sessionOfTab(tabId: number): SessionInfo | undefined {
  return model().sessions.find((s) => s.tabs.some((t) => t.id === tabId));
}

export function tabOfPane(paneId: number): { session: SessionInfo; tab: TabInfo } | undefined {
  for (const s of model().sessions) {
    for (const t of s.tabs) {
      if (tabPanes(t).includes(paneId)) return { session: s, tab: t };
    }
  }
  return undefined;
}

type Listener = (e: PaneEvent) => void;
const listeners = new Set<Listener>();

/** Hears every terminal event (bell, notification, activity, clipboard, exit). */
export function onPaneEvent(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

let started = false;

/** Connects to the Rex server (starting one when none runs). */
export async function startRex(): Promise<void> {
  if (started) return;
  started = true;
  // Observe intermediate focus changes while an inspector awaits a reply.
  effect(() => {
    const target = focusedPaneTarget();
    if (!target || target.location === "Local") return;
    const host = target.location.Ssh.host;
    // Persist outside the model effect. Never record a failed connection.
    void Promise.resolve().then(() => {
      if (focusedPaneTarget() === target) rememberSSHHost(host);
    });
  });
  modelSource.set(await Nex.model());
  statusSource.set(await Nex.status());
  await Nex.onEvent((e) => {
    for (const l of listeners) l(e as PaneEvent);
  });
  await Nex.connect();
}

/** Keeps the current session valid: the most recently active one when
 * none is chosen or the chosen one ended. Returns the session shown. */
export function reconcileSession(): number | null {
  const all = sessions();
  const id = currentSessionId();
  if (id != null && all.some((s) => s.id === id)) return id;
  if (all.length === 0) return null;
  const next = [...all].sort((a, b) => b.last_active_at - a.last_active_at)[0];
  currentSessionId.set(next.id);
  return next.id;
}
