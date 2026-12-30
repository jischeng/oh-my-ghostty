import { batch, cleanup, computed, effect, signal, Storage, untracked } from "nsh";
import { selectTab } from "../../nex/actions";
import { currentSessionId, currentTab, model, modelReceived, serverSessions, sessionOfTab, status, tabView } from "../../nex/client";
import type { SessionInfo } from "../../nex/types";
import { closeInbox, inboxOpen } from "../../state/inbox";
import { showToast } from "../../state/toasts";
import { closeOverlay, find, overlay } from "../../state/ui";
import {
  initialGroups,
  isValidGroupIcon,
  nextDefaultGroupName,
  nextUnusedIcon,
  normalizeVisibleSlots,
  project,
  readGroups,
  reconcile,
  remoteTabs,
  removeGroup,
  selectGroup,
  validName,
  type Groups,
  type TabGroupIconName,
} from "./model";

const KEY = "omg.tab-groups.v1";
export const state = signal(initialGroups());
export const activeGroup = computed(() => state().groups.find(g => g.id === state().active)!);
const loaded = signal(false);
let writes = Promise.resolve();
let visibleSlotsTouched = false;
let pendingVisibleSlots: number | undefined;

function save(next: Groups) {
  const old = state();
  if (old === next) return;
  state.set(next);
  // Until a group is created or customized, ordinary tab changes cost no disk writes.
  if (
    next.groups.length === 1 &&
    old.groups.length === 1 &&
    next.groups[0].name === old.groups[0].name &&
    next.groups[0].icon === old.groups[0].icon &&
    next.visibleSlots === old.visibleSlots
  ) return;
  writes = writes.then(async () => {
    await Storage.setItem(KEY, JSON.stringify(state()));
  }).catch(() => {
    showToast({ kind: "error", title: "Couldn't save tab groups" });
  });
}

/** Configured maximum visible icon slots in the sidebar capsule (`0` = Auto, `1..8` = fixed cap). */
export function visibleSlots(): number {
  return state().visibleSlots ?? 0;
}

/** Updates and persists the sidebar capsule's maximum visible icon slots (`0` = Auto, `1..8` = cap). */
export function setVisibleSlots(slots: number) {
  const normalized = normalizeVisibleSlots(slots);
  visibleSlotsTouched = true;
  pendingVisibleSlots = normalized;
  const s = state();
  if (s.visibleSlots === normalized) return;
  const next: Groups = { ...s };
  if (normalized == null) delete next.visibleSlots;
  else next.visibleSlots = normalized;
  save(next);
}

function remember(s: Groups, tab: number): Groups {
  const group = s.groups.find(g => g.id === s.active)!;
  if (group.last === tab || s.membership[tab] !== s.active) return s;
  return { ...s, groups: s.groups.map(g => g === group ? { ...g, last: tab } : g) };
}

const view = {
  project: (all: SessionInfo[]) => project(state(), all, untracked(currentSessionId)),
  // Explicit navigation from a notification or the Rex plugin API.
  reveal(tab: number) {
    const id = state().membership[tab];
    const owner = sessionOfTab(tab);
    if (id == null || id === state().active || !owner) return;
    batch(() => {
      save(remember(selectGroup(state(), id), tab));
      currentSessionId.set(owner.id);
    });
  },
};

export const running = computed(() => tabView() === view);
export const previousGroup = computed(() => {
  const { groups, active, previous } = state();
  return groups.find(g => g.id === previous && g.id !== active) ?? groups.find(g => g.id !== active);
});

/** Change only the window selection. Empty groups wait for an explicit
 * New Tab and never run a shell as a side effect of switching. */
function show(next: Groups) {
  const rows = project(next, serverSessions(), currentSessionId());
  const last = next.groups.find(g => g.id === next.active)?.last;
  const row = rows.find(s => s.tabs.some(t => t.id === last)) ?? rows.find(s => s.tabs.length) ?? rows[0];
  const tab = row?.tabs.find(t => t.id === last)?.id ?? row?.active_tab;
  batch(() => {
    save(tab ? remember(next, tab) : next);
    if (row) currentSessionId.set(row.id);
  });
  if (tab && sessionOfTab(tab)?.active_tab !== tab) void selectTab(tab);
}

export function switchTo(id: number) {
  if (!running()) return;
  closeOverlay();
  if (inboxOpen()) closeInbox();
  if (id === state().active) return;
  find.set(null);
  show(selectGroup(state(), id));
}

/** Cycles to the previous (`-1`) or next (`+1`) Tab Group in capsule order
 * with clean wrap-around. */
export function cycleGroup(delta: -1 | 1) {
  if (!running()) return;
  const { groups, active } = state();
  if (groups.length < 2) return;
  const idx = groups.findIndex(g => g.id === active);
  const current = idx >= 0 ? idx : 0;
  const target = groups[(current + delta + groups.length) % groups.length];
  if (target && target.id !== active) switchTo(target.id);
}

export function moveTo(tab: number, id: number, s = state()) {
  if (!running() || !sessionOfTab(tab) || !s.groups.some(g => g.id === id)) return;
  const next = {
    ...s, membership: { ...s.membership, [tab]: id },
    groups: s.groups.map(g => g.last === tab
      ? { id: g.id, name: g.name, ...(g.icon ? { icon: g.icon } : {}) }
      : g),
  };
  if (currentTab()?.id === tab) show(remember(selectGroup(next, id), tab));
  else save(next);
}

export function create(name?: string, tab?: number, icon?: TabGroupIconName) {
  const s = state();
  if (!running()) return;
  const chosenIcon = icon && isValidGroupIcon(icon) ? icon : nextUnusedIcon(s.groups);
  const resolvedName = name?.trim() ? name.trim() : nextDefaultGroupName(s.groups, chosenIcon);
  if (!validName(s.groups, resolvedName)) return;
  const id = Math.max(...s.groups.map(g => g.id)) + 1;
  const next = { ...s, groups: [...s.groups, { id, name: resolvedName, icon: chosenIcon }] };
  if (tab != null) moveTo(tab, id, next);
  else {
    if (inboxOpen()) closeInbox();
    find.set(null);
    show(selectGroup(next, id));
  }
}

export function setIcon(id: number, icon: TabGroupIconName) {
  const s = state();
  if (!running() || !isValidGroupIcon(icon) || !s.groups.some(g => g.id === id)) return;
  save({ ...s, groups: s.groups.map(g => g.id === id ? { ...g, icon } : g) });
}

export function rename(id: number, name: string) {
  const s = state();
  if (!running() || !validName(s.groups, name, id)) return;
  save({ ...s, groups: s.groups.map(g => g.id === id ? { ...g, name: name.trim() } : g) });
}

export function remove(id: number) {
  const s = state();
  if (!running() || !id || !s.groups.some(g => g.id === id)) return;
  if (s.active === id) {
    if (inboxOpen()) closeInbox();
    const tab = currentTab()?.id;
    const next = removeGroup(s, id);
    show(tab != null ? remember(next, tab) : next);
  } else {
    save(removeGroup(s, id));
  }
}

export function startTabGroups() {
  const resuming = loaded();
  if (!resuming) {
    let live = true;
    void Storage.getItem(KEY).then(readGroups, () => initialGroups()).then(saved => {
      if (!live) return;
      if (visibleSlotsTouched) {
        const next: Groups = { ...saved };
        if (pendingVisibleSlots == null) delete next.visibleSlots;
        else next.visibleSlots = pendingVisibleSlots;
        state.set(next);
      } else {
        state.set(saved);
      }
      loaded.set(true);
    });
    cleanup(() => { live = false; });
  }
  let attached = false;
  let lastModel: ReturnType<typeof model> | null = null;
  effect(() => {
    const st = status();
    if (!loaded() || st.state !== "connected" || !st.server || !modelReceived()) return;
    const server = JSON.stringify([st.server.host_name, st.server.pid, st.server.started_at, st.address]);
    const all = serverSessions();
    const snapshot = model();
    untracked(() => {
      // A new connection can be announced before its first model arrives.
      // Never relabel the previous daemon's numeric IDs with the new server.
      if (snapshot === lastModel && state().server !== server) return;
      lastModel = snapshot;
      const next = reconcile(state(), all, server, !attached, remoteTabs(all, snapshot.panes));
      if (attached) return save(next);
      attached = true;
      const tab = currentTab()?.id;
      batch(() => {
        tabView.set(view);
        // Re-enabling follows the tab the user chose while groups were off.
        if (resuming && tab != null) save(remember(selectGroup(next, next.membership[tab]), tab));
        else if (next.groups.length > 1) show(next);
        else save(next);
      });
    });
  });
  effect(() => {
    if (!running()) return;
    const tab = currentTab()?.id;
    if (tab != null) untracked(() => save(remember(state(), tab)));
  });
  cleanup(() => {
    tabView.set(null);
    const o = overlay();
    if (o?.kind === "palette" && o.page?.kind === "builtin" && o.page.owner === "tab-groups") closeOverlay();
  });
}
