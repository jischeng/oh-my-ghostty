import { Nex } from "nex-native";
import { computed, signal, Storage, untracked } from "nsh";
import { currentSession, currentSessionId, model, sessions, status } from "../nex/client";
import { sshTarget, tabPanes, type ConnectionState, type PaneInfo } from "../nex/types";
import { setSetting, settings } from "./settings";
import { showToast } from "./toasts";

export interface HostCatalogEntry {
  alias: string;
  hostName?: string | null;
  source?: string | null;
}

export interface HostCatalog {
  aliases: string[];
  entries?: HostCatalogEntry[];
  revision: string | null;
  status: "ok" | "missing" | "limited" | "unreadable" | "unsupported";
}

export type ManagedHostStatus = "ready" | "installing" | "offline" | "uninstalled";
export type ManagedHostIcon =
  | "cloud"
  | "server"
  | "globe"
  | "laptop"
  | "monitor"
  | "terminal"
  | "layers"
  | "hammer";

export interface ManagedSSHHost {
  readonly host: string;
  readonly label: string;
  readonly icon: ManagedHostIcon;
  readonly status: ManagedHostStatus;
  readonly omgdRevision: string | null;
  readonly lastError: string | null;
  readonly addedAt: number;
  readonly lastCheckedAt: number | null;
}

export interface ManagedHostDraft {
  host: string;
  label?: string;
  icon?: ManagedHostIcon;
  status?: ManagedHostStatus;
  omgdRevision?: string | null;
  lastError?: string | null;
}

export interface ManagedHostProvisionResult {
  readonly ok: boolean;
  readonly status: ManagedHostStatus;
  readonly revision: string | null;
  readonly message: string;
}

export const MANAGED_HOST_ICONS: { value: ManagedHostIcon; label: string }[] = [
  { value: "cloud", label: "Cloud" },
  { value: "server", label: "Server" },
  { value: "globe", label: "Globe" },
  { value: "laptop", label: "MacBook" },
  { value: "monitor", label: "Desktop" },
  { value: "terminal", label: "Terminal" },
  { value: "layers", label: "Cluster" },
  { value: "hammer", label: "Build" },
];

export const MANAGED_SSH_HOSTS_STORAGE_KEY = "omg.managedSshHosts.v1";

const VALID_ICONS = new Set<ManagedHostIcon>(MANAGED_HOST_ICONS.map((icon) => icon.value));
const VALID_STATUSES = new Set<ManagedHostStatus>(["ready", "installing", "offline", "uninstalled"]);

const managedHostRecords = signal<Record<string, ManagedSSHHost>>({});
export const provisioningState = signal<Record<string, "installing" | "checking">>({});

let recordsLoaded = false;
let loadPromise: Promise<void> | null = null;
const touchedKeys = new Set<string>();

function validIcon(icon: unknown): ManagedHostIcon {
  return typeof icon === "string" && VALID_ICONS.has(icon as ManagedHostIcon)
    ? (icon as ManagedHostIcon)
    : "cloud";
}

function validStatus(value: unknown): ManagedHostStatus {
  // Never resurrect a stale in-flight "installing" status after restart.
  if (value === "installing") return "uninstalled";
  return typeof value === "string" && VALID_STATUSES.has(value as ManagedHostStatus)
    ? (value as ManagedHostStatus)
    : "uninstalled";
}

function validRevision(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{1,128}$/i.test(value) ? value : null;
}

function defaultManagedRecord(host: string): ManagedSSHHost {
  return {
    host,
    label: "",
    icon: "cloud",
    status: "uninstalled",
    omgdRevision: null,
    lastError: null,
    addedAt: 0,
    lastCheckedAt: null,
  };
}

function sanitizeRecord(raw: unknown): ManagedSSHHost | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const host = typeof r.host === "string" ? r.host.trim() : "";
  if (!isSSHDestination(host)) return null;
  return {
    host,
    label: typeof r.label === "string" ? r.label.trim().slice(0, 64) : "",
    icon: validIcon(r.icon),
    status: validStatus(r.status),
    omgdRevision: validRevision(r.omgdRevision),
    lastError: typeof r.lastError === "string" && r.lastError.trim() ? r.lastError.trim().slice(0, 200) : null,
    addedAt: typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : 0,
    lastCheckedAt: typeof r.lastCheckedAt === "number" && Number.isFinite(r.lastCheckedAt) ? r.lastCheckedAt : null,
  };
}

function persistManagedRecords(records: Record<string, ManagedSSHHost>) {
  Storage.setItem(MANAGED_SSH_HOSTS_STORAGE_KEY, JSON.stringify(records)).catch(() => {});
}

/** Loads persisted managed SSH host metadata (status, omgd revision, icon, label).
 * Safe to call multiple times; never overwrites in-memory edits made before load finishes. */
export function loadManagedSSHHosts(): Promise<void> {
  if (recordsLoaded) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = Storage.getItem(MANAGED_SSH_HOSTS_STORAGE_KEY)
    .then((raw) => {
      recordsLoaded = true;
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      const incoming: Record<string, ManagedSSHHost> = {};
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        const clean = sanitizeRecord(value);
        if (clean) incoming[hostKey(clean.host)] = clean;
      }
      managedHostRecords.update((current) => {
        const merged: Record<string, ManagedSSHHost> = { ...incoming };
        for (const [k, v] of Object.entries(current)) {
          if (touchedKeys.has(k) || !merged[k]) merged[k] = v;
        }
        return merged;
      });
    })
    .catch(() => {
      recordsLoaded = true;
    })
    .finally(() => {
      loadPromise = null;
    });
  return loadPromise;
}

/** Reset module cache for isolated tests. */
export function resetManagedSSHHostsForTest() {
  recordsLoaded = false;
  loadPromise = null;
  touchedKeys.clear();
  managedHostRecords.set({});
  provisioningState.set({});
}

export async function readSSHHosts(): Promise<HostCatalog> {
  try {
    return await Nex.sshHostCatalog() as HostCatalog;
  } catch {
    return { aliases: [], entries: [], status: "unreadable", revision: null };
  }
}

/** Normalized list of discovered SSH config entries, falling back to `aliases`
 * when an older backend or test stub omits `entries`. */
export function hostCatalogEntries(catalog: HostCatalog | null | undefined): HostCatalogEntry[] {
  if (!catalog) return [];
  if (Array.isArray(catalog.entries) && (catalog.entries.length > 0 || catalog.aliases.length === 0)) {
    return catalog.entries;
  }
  return (catalog.aliases ?? []).map((alias) => ({ alias }));
}

/** Match the server's single-argv destination grammar: alias, user@host, or user@host:port. */
export function isSSHDestination(host: string): boolean {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) return false;
  let base = host;
  const colon = host.lastIndexOf(":");
  if (colon !== -1) {
    base = host.slice(0, colon);
    if (base.includes(":")) return false;
    const portText = host.slice(colon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) return false;
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return /^[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:@[A-Za-z0-9_.][A-Za-z0-9_.-]*)?$/.test(base);
}

// Login names are case sensitive, OpenSSH host patterns are not.
export function hostKey(host: string) {
  const at = host.indexOf("@") + 1;
  return host.slice(0, at) + host.slice(at).toLowerCase();
}

export function managedHostDisplayName(host: Pick<ManagedSSHHost, "host" | "label">): string {
  return host.label.trim() || host.host;
}

/** Row subtitle for Settings ▸ Remote Hosts: includes the raw destination only
 * when the user gave a distinct custom sidebar label (avoiding duplicate
 * `cloud · omgd not installed` when label matches host). */
export function managedHostRowSubtitle(
  host: Pick<ManagedSSHHost, "host" | "label">,
  statusText: string,
): string {
  const label = host.label.trim();
  const target = host.host.trim();
  if (!label || label.toLowerCase() === target.toLowerCase()) return statusText;
  return `${host.host} · ${statusText}`;
}

/** Ordered list of user-added Managed OMG SSH Hosts (always shown in the Left Sidebar).
 * Backed by `settings().sshFavorites` for instant sync with Command Palette & settings,
 * enriched with persisted omgd provisioning metadata from `MANAGED_SSH_HOSTS_STORAGE_KEY`. */
export const managedSSHHosts = computed<ManagedSSHHost[]>(() => {
  if (!recordsLoaded && !loadPromise) {
    void loadManagedSSHHosts();
  }
  const favorites = settings().sshFavorites;
  const records = managedHostRecords();
  const seen = new Set<string>();
  const out: ManagedSSHHost[] = [];
  for (const raw of favorites) {
    if (!isSSHDestination(raw)) continue;
    const key = hostKey(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = records[key];
    out.push(meta ? { ...meta, host: meta.host || raw } : defaultManagedRecord(raw));
  }
  return out;
});

export function isManagedSSHHost(host: string): boolean {
  if (!isSSHDestination(host)) return false;
  const key = hostKey(host);
  return untracked(() => settings().sshFavorites).some((h) => isSSHDestination(h) && hostKey(h) === key);
}

export function managedHostOf(host: string): ManagedSSHHost | null {
  if (!isSSHDestination(host)) return null;
  const key = hostKey(host);
  return managedSSHHosts().find((h) => hostKey(h.host) === key) ?? null;
}

/** Adds (or updates) a persistent Managed OMG Remote Host so it stays visible in
 * the Left Sidebar and tracks its omgd runtime provisioning state. */
export function addManagedSSHHost(draft: string | ManagedHostDraft): ManagedSSHHost | null {
  const input = typeof draft === "string" ? { host: draft } : draft;
  const host = input.host.trim();
  if (!isSSHDestination(host)) return null;
  const key = hostKey(host);
  const existing = untracked(() => managedHostRecords()[key]);
  const nextRecord: ManagedSSHHost = {
    host,
    label: input.label !== undefined ? input.label.trim().slice(0, 64) : (existing?.label ?? ""),
    icon: input.icon !== undefined ? validIcon(input.icon) : (existing?.icon ?? "cloud"),
    status: input.status !== undefined ? validStatus(input.status) : (existing?.status ?? "uninstalled"),
    omgdRevision: input.omgdRevision !== undefined ? validRevision(input.omgdRevision) : (existing?.omgdRevision ?? null),
    lastError: input.lastError !== undefined ? (input.lastError?.trim().slice(0, 200) || null) : (existing?.lastError ?? null),
    addedAt: existing?.addedAt || Date.now(),
    lastCheckedAt: existing?.lastCheckedAt ?? null,
  };
  touchedKeys.add(key);
  const nextRecords = { ...untracked(managedHostRecords), [key]: nextRecord };
  managedHostRecords.set(nextRecords);
  persistManagedRecords(nextRecords);

  const list = untracked(() => settings().sshFavorites).filter(isSSHDestination);
  const idx = list.findIndex((h) => hostKey(h) === key);
  if (idx === -1) {
    setSetting("sshFavorites", [host, ...list]);
  } else if (list[idx] !== host) {
    const updated = [...list];
    updated[idx] = host;
    setSetting("sshFavorites", updated);
  }
  return nextRecord;
}

/** Updates metadata for an already-managed SSH host. Never registers unmanaged hosts. */
export function updateManagedSSHHost(
  host: string,
  patch: Partial<Pick<ManagedSSHHost, "label" | "icon" | "status" | "omgdRevision" | "lastError" | "lastCheckedAt">>,
): ManagedSSHHost | null {
  if (!isManagedSSHHost(host)) return null;
  const key = hostKey(host);
  const prev = untracked(() => managedHostRecords()[key]) ?? defaultManagedRecord(host);
  const next: ManagedSSHHost = {
    ...prev,
    host: prev.host || host,
    label: patch.label !== undefined ? patch.label.trim().slice(0, 64) : prev.label,
    icon: patch.icon !== undefined ? validIcon(patch.icon) : prev.icon,
    status: patch.status !== undefined ? validStatus(patch.status) : prev.status,
    omgdRevision: patch.omgdRevision !== undefined ? validRevision(patch.omgdRevision) : prev.omgdRevision,
    lastError: patch.lastError !== undefined ? (patch.lastError?.trim().slice(0, 200) || null) : prev.lastError,
    lastCheckedAt: patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : prev.lastCheckedAt,
  };
  touchedKeys.add(key);
  const nextRecords = { ...untracked(managedHostRecords), [key]: next };
  managedHostRecords.set(nextRecords);
  persistManagedRecords(nextRecords);
  return next;
}

/** Removes a managed SSH host from both the Left Sidebar and saved metadata. */
export function removeManagedSSHHost(host: string) {
  if (!isSSHDestination(host)) return;
  const key = hostKey(host);
  touchedKeys.add(key);
  const nextRecords = { ...untracked(managedHostRecords) };
  delete nextRecords[key];
  managedHostRecords.set(nextRecords);
  persistManagedRecords(nextRecords);

  const list = untracked(() => settings().sshFavorites).filter(isSSHDestination);
  const next = list.filter((h) => hostKey(h) !== key);
  if (next.length !== list.length) setSetting("sshFavorites", next);
}

/** Records a verified live Ready state for a host ONLY if the user explicitly added it. */
export function syncManagedHostLiveStatus(host: string, revision?: string | null) {
  if (!isManagedSSHHost(host)) return;
  const key = hostKey(host);
  const prev = untracked(() => managedHostRecords()[key]);
  const nextRev = validRevision(revision) ?? prev?.omgdRevision ?? null;
  if (prev && prev.status === "ready" && prev.lastError === null && prev.omgdRevision === nextRev) return;
  updateManagedSSHHost(host, {
    status: "ready",
    omgdRevision: nextRev,
    lastError: null,
    lastCheckedAt: Date.now(),
  });
}

export function sshDestinations(favorites: string[], recent: string[], aliases: string[], query = "") {
  const names = new Map<string, { host: string; favorite: boolean; recent: boolean }>();
  const needle = query.toLowerCase();
  for (const group of [favorites, recent, aliases]) {
    for (const host of group) {
      if (!isSSHDestination(host) || !host.toLowerCase().includes(needle)) continue;
      const key = hostKey(host);
      const row = names.get(key) ?? { host, favorite: false, recent: false };
      if (group === favorites) row.favorite = true;
      if (group === recent) row.recent = true;
      names.set(key, row);
    }
  }
  return Array.from(names.values());
}

export function toggleSSHFavorite(host: string) {
  if (!isSSHDestination(host)) return;
  if (isManagedSSHHost(host)) removeManagedSSHHost(host);
  else addManagedSSHHost(host);
}

export function rememberSSHHost(host: string) {
  if (!isSSHDestination(host)) return;
  const list = untracked(() => settings().sshRecent);
  if (list[0] !== host) {
    const rest = list.filter((h) => isSSHDestination(h) && hostKey(h) !== hostKey(host));
    setSetting("sshRecent", [host, ...rest.slice(0, 9)]);
  }
  // If this verified managed SSH host is already pinned in the sidebar, mark it ready.
  syncManagedHostLiveStatus(host);
}

function decodeBytes(bytes: number[] | undefined): string {
  if (!bytes || bytes.length === 0) return "";
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function sanitizeErrorLine(text: string, fallback: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const picked = lines[lines.length - 1] ?? "";
  if (!picked) return fallback;
  return picked.length > 140 ? picked.slice(0, 139) + "…" : picked;
}

export function shortRevision(rev: string | null | undefined): string {
  if (!rev) return "";
  return rev.length > 8 ? rev.slice(0, 8) : rev;
}

/** Concise human-readable status summary for a managed host row. */
export function managedHostStatusSummary(
  host: ManagedSSHHost,
  inflight: "installing" | "checking" | null | undefined,
  liveState?: ConnectionState | null,
): string {
  if (inflight === "installing") return "Installing omgd…";
  if (inflight === "checking") return "Checking omgd…";
  const rev = host.omgdRevision ? ` · ${shortRevision(host.omgdRevision)}` : "";
  if (liveState === "Ready") return `Connected · omgd ready${rev}`;
  if (liveState === "Connecting") return "Connecting…";
  if (liveState === "Reconnecting") return "Reconnecting…";
  if (liveState === "Attention") return "SSH attention required";
  if (host.status === "ready") return `omgd ready${rev}`;
  if (host.status === "offline") return host.lastError ? `Offline · ${host.lastError}` : "Offline";
  return host.lastError ? `omgd not installed · ${host.lastError}` : "omgd not installed";
}

/** Explicitly probes or installs the bundled `omgd` runtime onto a user-managed SSH host.
 * Never called automatically for ad-hoc `ssh` commands inside terminals. */
export async function provisionManagedSSHHost(
  host: string,
  opts: {
    install?: boolean;
    quiet?: boolean;
    request?: (op: Record<string, unknown>) => Promise<unknown>;
  } = {},
): Promise<ManagedHostProvisionResult> {
  const target = host.trim();
  const install = opts.install ?? true;
  if (!isSSHDestination(target)) {
    return { ok: false, status: "uninstalled", revision: null, message: "Invalid SSH destination." };
  }
  const key = hostKey(target);
  if (untracked(() => provisioningState()[key])) {
    return { ok: false, status: "installing", revision: null, message: "Provisioning already in progress." };
  }
  if (!opts.request) {
    const s = untracked(status);
    if (s.state !== "connected" || (s.server?.protocol ?? 0) < 11) {
      const msg = "Connect to a compatible OMG session server first.";
      if (!opts.quiet) showToast({ kind: "error", title: `Couldn't check ${target}`, body: msg });
      return { ok: false, status: "offline", revision: null, message: msg };
    }
  }

  const label = managedHostDisplayName(untracked(() => managedHostOf(target)) ?? defaultManagedRecord(target));
  provisioningState.update((prev) => ({ ...prev, [key]: install ? "installing" : "checking" }));

  try {
    const send = opts.request ?? ((op: Record<string, unknown>) => Nex.request(op));
    const reply = (await send({ ProvisionSshHost: { host: target, install } })) as {
      Executed?: { code: number; stdout?: number[]; stderr?: number[] };
    } | null;

    const executed = reply?.Executed;
    if (!executed) {
      const msg = "Unexpected response from OMG session server.";
      updateManagedSSHHost(target, { status: "offline", lastError: msg, lastCheckedAt: Date.now() });
      if (!opts.quiet) showToast({ kind: "error", title: `${install ? "Install" : "Check"} failed on ${label}`, body: msg });
      return { ok: false, status: "offline", revision: null, message: msg };
    }

    const stdout = decodeBytes(executed.stdout);
    const stderr = decodeBytes(executed.stderr);
    const readyMatch = stdout.match(/OMG_PROVISION_READY\s+([a-f0-9]{1,128})/i);
    if (executed.code === 0) {
      const rev = readyMatch?.[1] ?? null;
      updateManagedSSHHost(target, {
        status: "ready",
        omgdRevision: rev,
        lastError: null,
        lastCheckedAt: Date.now(),
      });
      const msg = rev ? `omgd ${shortRevision(rev)} ready on ${label}` : `omgd ready on ${label}`;
      if (!opts.quiet) showToast({ kind: "success", title: msg }, 2800);
      return { ok: true, status: "ready", revision: rev, message: msg };
    }

    if (executed.code === 10 || stdout.includes("OMG_PROVISION_MISSING")) {
      const msg = "Matching omgd not found on host.";
      updateManagedSSHHost(target, {
        status: "uninstalled",
        omgdRevision: null,
        lastError: msg,
        lastCheckedAt: Date.now(),
      });
      if (!opts.quiet) showToast({ kind: "error", title: `${label}: omgd not installed`, body: "Choose Install omgd to deploy the runtime." });
      return { ok: false, status: "uninstalled", revision: null, message: msg };
    }

    const detail = sanitizeErrorLine(stderr || stdout, install ? "Could not install omgd over SSH." : "Could not reach host over SSH.");
    const nextStatus: ManagedHostStatus = /Build omgd|OMG_RUNTIME_DIR|not found/i.test(detail) ? "uninstalled" : "offline";
    updateManagedSSHHost(target, { status: nextStatus, lastError: detail, lastCheckedAt: Date.now() });
    if (!opts.quiet) showToast({ kind: "error", title: `${install ? "omgd install" : "Host check"} failed on ${label}`, body: detail });
    return { ok: false, status: nextStatus, revision: null, message: detail };
  } catch (err) {
    const raw = String((err as Error)?.message ?? err);
    const detail = sanitizeErrorLine(raw, "Could not run omgd provisioning.");
    const nextStatus: ManagedHostStatus = /Build omgd|OMG_RUNTIME_DIR|invalid OMG runtime/i.test(detail)
      ? "uninstalled"
      : "offline";
    updateManagedSSHHost(target, { status: nextStatus, lastError: detail, lastCheckedAt: Date.now() });
    if (!opts.quiet) showToast({ kind: "error", title: `${install ? "omgd install" : "Host check"} failed on ${label}`, body: detail });
    return { ok: false, status: nextStatus, revision: null, message: detail };
  } finally {
    provisioningState.update((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }
}

/** Finds the most relevant connection state among live managed panes targeting `host`. */
export function livePaneStateForHost(host: string, panes: readonly PaneInfo[]): ConnectionState | null {
  const key = hostKey(host);
  let best: ConnectionState | null = null;
  const rank: Record<ConnectionState, number> = {
    Ready: 5,
    Connecting: 4,
    Reconnecting: 3,
    Attention: 2,
    Disconnected: 1,
    SessionGone: 1,
    Unknown: 0,
  };
  for (const pane of panes) {
    if (pane.exited != null) continue;
    const ssh = sshTarget(pane);
    if (!ssh || hostKey(ssh.host) !== key) continue;
    const state = pane.context.state;
    if (!best || rank[state] > rank[best]) best = state;
  }
  return best;
}

/** Opens a new managed OMG SSH tab on `host`, reusing a session already holding tabs
 * for that host when available. Never falls back to a local shell on error. */
export async function openManagedSSHHostTab(
  host: string,
  opts: { sessionId?: number; quiet?: boolean } = {},
): Promise<boolean> {
  const target = host.trim();
  if (!isSSHDestination(target)) return false;
  const s = untracked(status);
  if (s.state !== "connected" || (s.server?.protocol ?? 0) < 9) {
    if (!opts.quiet) {
      showToast({ kind: "error", title: "Couldn't connect to " + target, body: "Waiting for a compatible OMG session server." });
    }
    return false;
  }

  // A host can remain pinned in the sidebar after it was added without
  // installing the matching runtime. Probe the exact revision before creating
  // a remote tab, and install it through the explicit managed-host path when
  // it is missing. Ad-hoc SSH destinations never enter this branch.
  if (managedHostOf(target) && (s.server?.protocol ?? 0) >= 11) {
    let runtime = await provisionManagedSSHHost(target, { install: false, quiet: true });
    if (!runtime.ok && runtime.status === "uninstalled") {
      runtime = await provisionManagedSSHHost(target, { install: true });
    }
    if (!runtime.ok) {
      if (!opts.quiet) {
        showToast({
          kind: "error",
          title: "Couldn't open tab on " + target,
          body: runtime.message || "Check SSH access and install the matching omgd runtime.",
        });
      }
      return false;
    }
  }

  const allSessions = untracked(sessions);
  const allPanes = untracked(() => model().panes);
  const paneById = new Map(allPanes.map((p) => [p.id, p]));
  const key = hostKey(target);

  let sessionId = opts.sessionId ?? null;
  if (sessionId == null || !allSessions.some((sess) => sess.id === sessionId)) {
    // Prefer a session that already holds managed tabs for this host.
    const hostSession = allSessions.find((sess) =>
      sess.tabs.some((tab) =>
        tabPanes(tab).some((pid) => {
          const ssh = sshTarget(paneById.get(pid));
          return ssh != null && hostKey(ssh.host) === key;
        }),
      ),
    );
    sessionId = hostSession?.id ?? untracked(currentSession)?.id ?? allSessions[0]?.id ?? null;
  }

  if (sessionId == null) {
    try {
      const created = (await Nex.request({
        CreateSession: { name: target, cwd: null, command: null },
      })) as { Session?: [number, number, number] } | null;
      sessionId = created?.Session?.[0] ?? null;
    } catch (err) {
      if (!opts.quiet) {
        showToast({ kind: "error", title: `Couldn't open tab on ${target}`, body: String((err as Error)?.message ?? err) });
      }
      return false;
    }
  }
  if (sessionId == null) return false;

  try {
    const reply = (await Nex.request({
      NewSshTab: { session: sessionId, after: null, host: target },
    })) as { Tab?: [number, number] } | null;
    if (!reply?.Tab) return false;
    currentSessionId.set(sessionId);
    await Nex.request({ SelectTab: { tab: reply.Tab[0] } }).catch(() => {});
    return true;
  } catch (err) {
    if (!opts.quiet) {
      showToast({
        kind: "error",
        title: `Couldn't open tab on ${target}`,
        body: sanitizeErrorLine(String((err as Error)?.message ?? err), "Check SSH connectivity and omgd installation."),
      });
    }
    return false;
  }
}
