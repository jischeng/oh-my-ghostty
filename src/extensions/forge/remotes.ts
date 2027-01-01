// Read-only remote repository discovery and canonical forge item URLs.
// Parses `git remote -v` text; never runs git, resolves DNS or keeps credentials.
import { ForgeError, itemNumber } from "./model";
import type { Item, Repository } from "./model";

type Provider = Repository["provider"];

const OFFICIAL = new Map<string, { provider: Provider; host: string }>([
  ["github.com", { provider: "github", host: "github.com" }],
  ["ssh.github.com", { provider: "github", host: "github.com" }],
  ["gitlab.com", { provider: "gitlab", host: "gitlab.com" }],
  ["altssh.gitlab.com", { provider: "gitlab", host: "gitlab.com" }],
]);
const SSH_OVER_443 = new Set(["ssh.github.com", "altssh.gitlab.com"]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^(?:[a-z]{1,63}|xn--[a-z0-9]+)$/;
const USER = /^[A-Za-z0-9._-]+$/;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;
const HOST_PORT = /^([^:]+)(?::([0-9]{1,5}))?$/;
const UNSAFE = /[\s\u0000-\u001f\u007f-\u009f]/;

export function validHost(host: string): boolean {
  if (typeof host !== "string" || host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
  const tld = labels[labels.length - 1] ?? "";
  return TLD.test(tld);
}

function providerOf(value: unknown): Provider | undefined {
  return value === "github" || value === "gitlab" ? value : undefined;
}

function resolveHost(host: string, hosts: ReadonlyMap<string, Provider>) {
  const official = OFFICIAL.get(host);
  if (official) return official;
  const provider = providerOf(hosts.get(host));
  return provider ? { provider, host } : undefined;
}

// Canonical project path. GitHub takes exactly owner/repo; GitLab may nest
// subgroups. Remote parsing tolerates clone syntax (outer slashes, `.git`);
// canonical validation rejects it because Repository.path must already be clean.
function projectPath(raw: string, provider: Provider, allowCloneSyntax: boolean): string | undefined {
  if (raw.length === 0 || raw.includes("\\") || UNSAFE.test(raw)) return undefined;
  let path = raw;
  if (allowCloneSyntax) {
    path = path.replace(/^\/+/, "").replace(/\/+$/, "");
    if (path.length === 0) return undefined;
  } else if (path.startsWith("/") || path.endsWith("/")) {
    return undefined;
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0)) return undefined;
  const lastIndex = segments.length - 1;
  let last = segments[lastIndex] ?? "";
  if (last.toLowerCase().endsWith(".git")) {
    if (!allowCloneSyntax) return undefined;
    last = last.slice(0, -4);
    if (last.length === 0 || last.toLowerCase().endsWith(".git")) return undefined;
    segments[lastIndex] = last;
  }
  if (segments.length < 2) return undefined;
  if (provider === "github" && segments.length !== 2) return undefined;
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (!SEGMENT.test(segment) || lower === "." || lower === ".." || lower === ".git") {
      return undefined;
    }
  }
  return segments.join("/");
}

// Only https:// and ssh:// are accepted. Hand-parsed so backslashes, ports,
// userinfo, query and fragment cannot disguise another target. Userinfo before
// the last @ is dropped and never reaches the repository record.
function parseScheme(remote: string, hosts: ReadonlyMap<string, Provider>) {
  if (remote.includes("\\") || UNSAFE.test(remote)) return undefined;
  const match = SCHEME.exec(remote);
  if (!match) return undefined;
  if (match[4] !== undefined || match[5] !== undefined) return undefined;
  const scheme = (match[1] ?? "").toLowerCase();
  if (scheme !== "https" && scheme !== "ssh") return undefined;
  const authority = match[2] ?? "";
  const hostPort = HOST_PORT.exec(authority.slice(authority.lastIndexOf("@") + 1).toLowerCase());
  if (!hostPort) return undefined;
  const host = hostPort[1] ?? "";
  const port = hostPort[2];
  if (!validHost(host)) return undefined;
  const target = resolveHost(host, hosts);
  if (!target) return undefined;
  if (port !== undefined) {
    if (OFFICIAL.has(host)) {
      const defaultPort = scheme === "https" ? "443" : "22";
      const alias443 = scheme === "ssh" && SSH_OVER_443.has(host) && port === "443";
      if (port !== defaultPort && !alias443) return undefined;
    } else {
      // A mapped self-hosted SSH endpoint may use a custom port; HTTPS item
      // addresses always use the scheme default, so custom HTTPS ports are unsafe.
      const numeric = Number(port);
      if (scheme !== "ssh" || numeric < 1 || numeric > 65535) return undefined;
    }
  }
  const path = projectPath(match[3] ?? "", target.provider, true);
  if (path === undefined) return undefined;
  return { provider: target.provider, host: target.host, path };
}

// Accepts [user@]host:path only, never a browser URL, port or server absolute
// path: the latter two usually address a bare repository instead of a project.
function parseScp(remote: string, hosts: ReadonlyMap<string, Provider>) {
  if (remote.includes("\\") || UNSAFE.test(remote)) return undefined;
  const at = remote.indexOf("@");
  if (at !== remote.lastIndexOf("@")) return undefined;
  if (at >= 0 && !USER.test(remote.slice(0, at))) return undefined;
  const rest = at >= 0 ? remote.slice(at + 1) : remote;
  const colon = rest.indexOf(":");
  if (colon <= 0 || rest.indexOf(":", colon + 1) >= 0) return undefined;
  const host = rest.slice(0, colon).toLowerCase();
  if (!validHost(host)) return undefined;
  const target = resolveHost(host, hosts);
  if (!target) return undefined;
  const pathPart = rest.slice(colon + 1);
  if (pathPart.startsWith("/")) return undefined;
  const path = projectPath(pathPart, target.provider, true);
  if (path === undefined) return undefined;
  return { provider: target.provider, host: target.host, path };
}

function parseRemote(remote: string, hosts: ReadonlyMap<string, Provider>) {
  if (remote.length === 0 || UNSAFE.test(remote)) return undefined;
  return remote.includes("://") ? parseScheme(remote, hosts) : parseScp(remote, hosts);
}

function rank(remote: string): number {
  return remote === "origin" ? 0 : remote === "upstream" ? 1 : 2;
}

export function repositories(
  raw: string,
  hosts: ReadonlyMap<string, Repository["provider"]> = new Map(),
): Repository[] {
  if (typeof raw !== "string") return [];
  const entries: { repo: Repository; index: number }[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    const name = match?.[1];
    const url = match?.[2];
    if (!match || match[3] !== "fetch" || name === undefined || url === undefined) continue;
    const parsed = parseRemote(url, hosts);
    if (!parsed) continue;
    entries.push({ repo: { remote: name, ...parsed }, index: entries.length });
  }
  entries.sort((a, b) => rank(a.repo.remote) - rank(b.repo.remote) || a.index - b.index);
  const seenRemotes = new Set<string>();
  const seenRepos = new Set<string>();
  const result: Repository[] = [];
  for (const { repo } of entries) {
    const key = `${repo.host}/${repo.path}`.toLowerCase();
    if (seenRemotes.has(repo.remote) || seenRepos.has(key)) continue;
    seenRemotes.add(repo.remote);
    seenRepos.add(key);
    result.push(repo);
  }
  return result;
}

export function itemUrl(repo: Repository, item: Pick<Item, "kind" | "number">): string {
  if (!repo || typeof repo !== "object" || !item || typeof item !== "object") {
    throw new ForgeError("invalid");
  }
  const provider = providerOf(repo.provider);
  if (!provider || typeof repo.host !== "string" || !validHost(repo.host)) {
    throw new ForgeError("invalid");
  }
  const official = OFFICIAL.get(repo.host);
  if (official && official.provider !== provider) throw new ForgeError("invalid");
  const host = official ? official.host : repo.host;
  const path =
    typeof repo.path === "string" ? projectPath(repo.path, provider, false) : undefined;
  if (path === undefined) throw new ForgeError("invalid");
  const number = itemNumber(item.number);
  const root = `https://${host}/${path}`;
  if (item.kind === "issue") {
    return provider === "github" ? `${root}/issues/${number}` : `${root}/-/issues/${number}`;
  }
  if (item.kind === "pr") {
    return provider === "github" ? `${root}/pull/${number}` : `${root}/-/merge_requests/${number}`;
  }
  throw new ForgeError("invalid");
}
