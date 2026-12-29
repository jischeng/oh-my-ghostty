import type { SessionInfo } from "../../nex/types";

// Group 0 is the permanent home for existing tabs. Names are presentation
// only. A tab keeps its membership when it moves between Nex sessions.
export interface Group {
  id: number;
  name: string;
  last?: number;
}

export interface Groups {
  groups: Group[];
  active: number;
  previous: number;
  server: string;
  membership: Record<number, number>;
}

export function initialGroups(): Groups {
  return { groups: [{ id: 0, name: "Main" }], active: 0, previous: 0, server: "", membership: {} };
}

export function validName(groups: Group[], name: string, except?: number) {
  return !!name.trim() && !/[\x00-\x1f\x7f]/.test(name) &&
    !groups.some(g => g.id !== except && g.name.toLowerCase() === name.trim().toLowerCase());
}

export function readGroups(raw: string | null): Groups {
  if (!raw) return initialGroups();
  try {
    const saved: Groups = JSON.parse(raw);
    if (!Array.isArray(saved.groups) || saved.groups[0]?.id !== 0) return initialGroups();
    const groups: Group[] = [];
    for (const g of saved.groups) {
      if (!Number.isSafeInteger(g.id) || g.id < 0 || groups.some(x => x.id === g.id) ||
          typeof g.name !== "string" || !validName(groups, g.name)) return initialGroups();
      groups.push({ id: g.id, name: g.name.trim(), last: Number.isSafeInteger(g.last) ? g.last : undefined });
    }
    const known = (id: number) => groups.some(g => g.id === id) ? id : 0;
    return {
      groups, active: known(saved.active), previous: known(saved.previous),
      server: typeof saved.server === "string" ? saved.server : "",
      membership: saved.membership ?? {},
    };
  } catch {
    return initialGroups();
  }
}

/** IDs are local to a running server. Only a live, complete model may
 * retire IDs. A new server keeps folder names but never inherits old IDs. */
export function reconcile(s: Groups, all: SessionInfo[], server: string, attaching: boolean): Groups {
  const same = server === s.server;
  const known = new Set(s.groups.map(g => g.id));
  const membership: Record<number, number> = {};
  let count = 0;
  let changed = !same;
  for (const session of all) for (const { id } of session.tabs) {
    const old = s.membership[id];
    membership[id] = !same ? 0 : known.has(old) ? old : attaching ? 0 : s.active;
    if (membership[id] !== old) changed = true;
    count++;
  }
  if (!changed && count === Object.keys(s.membership).length) return s;
  const groups = s.groups.map(g => same && g.last != null && membership[g.last] === g.id ? g : { id: g.id, name: g.name });
  return { groups, membership, server, active: same ? s.active : 0, previous: same ? s.previous : 0 };
}

export function selectGroup(s: Groups, id: number): Groups {
  return id === s.active || !s.groups.some(g => g.id === id) ? s : { ...s, active: id, previous: s.active };
}

export function removeGroup(s: Groups, id: number): Groups {
  if (!id || !s.groups.some(g => g.id === id)) return s;
  const membership = { ...s.membership };
  for (const key of Object.keys(membership)) if (membership[+key] === id) membership[+key] = 0;
  return {
    ...s, membership, groups: s.groups.filter(g => g.id !== id),
    active: s.active === id ? 0 : s.active, previous: s.previous === id ? 0 : s.previous,
  };
}

/** A window's projection. Never edit the shared server model. An empty
 * group retains one session as the destination of an explicit New Tab. */
export function project(s: Groups, all: SessionInfo[], session: number | null): SessionInfo[] {
  if (s.groups.length === 1 || !all.length) return all;
  const visible: SessionInfo[] = [];
  const last = s.groups.find(g => g.id === s.active)?.last;
  for (const row of all) {
    const tabs = row.tabs.filter(t => (s.membership[t.id] ?? s.active) === s.active);
    if (!tabs.length && (row.tabs.length || s.active !== 0)) continue;
    if (tabs.length === row.tabs.length) visible.push(row);
    else {
      const selected = tabs.find(t => t.id === row.active_tab) ?? tabs.find(t => t.id === last) ?? tabs[0];
      visible.push({ ...row, tabs, active_tab: selected.id });
    }
  }
  if (visible.length) return visible;
  const parent = all.find(row => row.id === session) ?? all[0];
  return [{ ...parent, tabs: [], active_tab: 0 }];
}
