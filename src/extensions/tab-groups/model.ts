import { tabPanes, type PaneInfo, type SessionInfo } from "../../nex/types";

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
  remote?: Record<number, string>;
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
      remote: Object.fromEntries(Object.entries(saved.remote ?? {}).filter(([id, key]) =>
        /^[1-9]\d*$/.test(id) && typeof key === "string" && key.length > 0 && key.length <= 64 * 1024)) as Record<number, string>,
    };
  } catch {
    return initialGroups();
  }
}

/** A tab can outlive the server only through its managed remote PTYs.
 * Compare the complete set, including floats, independently of split order.
 * Local leaves disappear on restart and cannot establish identity. */
export function remoteTabs(all: SessionInfo[], panes: PaneInfo[]): Record<number, string> {
  const keys: Record<number, string> = {};
  const byPane = new Map(panes.map(p => [p.id, p]));
  for (const row of all) for (const t of row.tabs) {
    const remotes: string[] = [];
    for (const id of tabPanes(t)) {
      const p = byPane.get(id);
      const ctx = p?.context;
      const location = ctx?.location;
      if (!p || p.exited != null || !ctx || ctx.state === "SessionGone" ||
          !location || typeof location !== "object" || !location.Ssh) continue;
      const { host, session } = location.Ssh;
      if (host && /^[\w.@-]{1,255}$/.test(host) &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(session)) {
        remotes.push(host + ":" + session);
      }
    }
    if (remotes.length && new Set(remotes).size === remotes.length) keys[t.id] = remotes.sort().join("|");
  }
  return keys;
}

function uniqueTabs(remote: Record<number, string>) {
  const byRoute = new Map<string, number | null>();
  for (const [id, key] of Object.entries(remote)) {
    byRoute.set(key, byRoute.has(key) ? null : Number(id));
  }
  return byRoute;
}

/** A reused numeric id never carries a group across servers. Only an
 * unambiguous one-to-one SSH route match may recover the old membership. */
export function reconcile(
  s: Groups, all: SessionInfo[], server: string, attaching: boolean, remote: Record<number, string> = {},
): Groups {
  const same = server === s.server;
  const known = new Set(s.groups.map(g => g.id));
  const membership: Record<number, number> = {};
  const matched = new Map<number, number>();
  if (!same) {
    const old = uniqueTabs(s.remote ?? {});
    for (const [route, nextId] of uniqueTabs(remote)) {
      const priorId = old.get(route);
      if (nextId != null && priorId != null && known.has(s.membership[priorId])) matched.set(nextId, priorId);
    }
  }
  let count = 0;
  let changed = !same || Object.keys(remote).length !== Object.keys(s.remote ?? {}).length;
  for (const session of all) for (const { id } of session.tabs) {
    const old = s.membership[id];
    const prior = matched.get(id);
    membership[id] = same ? (known.has(old) ? old : attaching ? 0 : s.active)
      : prior == null ? 0 : s.membership[prior];
    if (membership[id] !== old || remote[id] !== s.remote?.[id]) changed = true;
    count++;
  }
  if (!changed && count === Object.keys(s.membership).length) return s;
  const restored = new Map([...matched].map(([next, prior]) => [prior, next]));
  const groups = s.groups.map(g => {
    const last = same || g.last == null ? g.last : restored.get(g.last);
    return last != null && membership[last] === g.id ? { ...g, last } : { id: g.id, name: g.name };
  });
  const active = same || Object.values(membership).includes(s.active) ? s.active : 0;
  return { groups, membership, server, remote, active, previous: same || matched.size ? s.previous : 0 };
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
