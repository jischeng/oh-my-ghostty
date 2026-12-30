import { Nex } from "nex-native";
import { untracked } from "nsh";
import { setSetting, settings } from "./settings";

export interface HostCatalog {
  aliases: string[];
  revision: string | null;
  status: "ok" | "missing" | "limited" | "unreadable" | "unsupported";
}

export async function readSSHHosts(): Promise<HostCatalog> {
  try {
    return await Nex.sshHostCatalog() as HostCatalog;
  } catch {
    return { aliases: [], status: "unreadable", revision: null };
  }
}

/** Match the server's single-argv destination grammar. */
export function isSSHDestination(host: string): boolean {
  return typeof host === "string" && host.length <= 255 && /^[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:@[A-Za-z0-9_.][A-Za-z0-9_.-]*)?$/.test(host);
}

// Login names are case sensitive, OpenSSH host patterns are not.
export function hostKey(host: string) {
  const at = host.indexOf("@") + 1;
  return host.slice(0, at) + host.slice(at).toLowerCase();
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
  const list = untracked(() => settings().sshFavorites).filter(isSSHDestination);
  const next = list.filter((h) => hostKey(h) !== hostKey(host));
  setSetting("sshFavorites", next.length === list.length ? [host, ...next] : next);
}

export function rememberSSHHost(host: string) {
  if (!isSSHDestination(host)) return;
  const list = untracked(() => settings().sshRecent);
  if (list[0] === host) return;
  const rest = list.filter((h) => isSSHDestination(h) && hostKey(h) !== hostKey(host));
  setSetting("sshRecent", [host, ...rest.slice(0, 9)]);
}
