// What tabs and panes are called: a name a person gave, else the title the
// program set, else its directory, as Rex generates titles.

import { signal } from "nsh";
import { homedir } from "os";
import { paneActivityOrder, type PaneSource } from "../nex/paneState";
import { paneTabActivity, paneView, visibleView } from "../extensions/pane";
import { paneInfo, status } from "../nex/client";
import type { Activity, PaneInfo, SessionInfo, Status, TabInfo } from "../nex/types";
import { identifyProgram, isRemoteWrapper, isShellPromptTitle, programNames } from "../ui/program";
import { sshTarget, tabPanes } from "../nex/types";

/** A built-in can supply display-only names. A manual rename stays on the
 * server, independent of an extension's lifetime or a late async result. */
export const titleProvider = signal<((pane: PaneInfo) => string | null) | null>(null);

function displayName(p: PaneInfo, source?: PaneSource): string | null {
  const view = source === "terminal" ? undefined : source === "view" ? paneView(p.id) : visibleView(p.id);
  const cliTitle = source === "terminal" && p.activity !== "Idle" ? p.program_status?.title?.trim() : null;
  return p.name || view?.title() || titleProvider()?.(p) || cliTitle || null;
}

/** Never infer an automatic session name from its spelling. Older servers
 * cannot prove provenance, so their names stay as supplied. Use tab order
 * rather than switching the session label on every focus change. */
export function sessionTitle(session: SessionInfo | null | undefined): string {
  if (!session) return "";
  if (session.auto_name && titleProvider()) {
    for (const tab of session.tabs) {
      if (tab.name) continue;
      for (const id of tabPanes(tab)) {
        const pane = paneInfo(id);
        const title = pane && !pane.name && titleProvider()?.(pane);
        if (title) return title;
      }
    }
  }
  return session.name;
}

let home: string | null = null;
function homeDir(): string {
  if (home == null) {
    try {
      home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
    } catch {
      home = "";
    }
  }
  return home;
}

export function shortPath(path: string): string {
  if (!path) return "";
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const home = homeDir();
  if (home && (norm === home || norm.startsWith(home + "/"))) return "~" + norm.slice(home.length);
  return norm;
}

function pathBaseName(shortened: string): string {
  if (shortened === "~" || shortened === "/") return shortened;
  const parts = shortened.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? shortened;
}

export function baseName(path: string): string {
  return pathBaseName(shortPath(path));
}

function sshHostUser(host: string): string | null {
  const at = host.indexOf("@");
  if (at <= 0) return null;
  const user = host.slice(0, at).trim();
  return user || null;
}

function titlePromptUser(title: string): string | null {
  const m = /^([^\s@:]+)@[^\s:]+:\s*(?:~|\/|\.{2})/.exec(title.trim());
  return m?.[1] || null;
}

/** Presentation-only home abbreviation for remote Unix paths. Never reads the
 * local machine's home directory, so local and remote paths stay isolated. */
export function shortRemotePath(path: string, host?: string, title?: string): string {
  if (!path) return "";
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const explicitUser = (host ? sshHostUser(host) : null) ?? (title ? titlePromptUser(title) : null);
  if (explicitUser) {
    const homes = explicitUser === "root"
      ? ["/root"]
      : [`/home/${explicitUser}`, `/Users/${explicitUser}`];
    for (const h of homes) {
      if (norm === h || norm.startsWith(h + "/")) return "~" + norm.slice(h.length);
    }
    return norm;
  }
  if (norm === "/root" || norm.startsWith("/root/")) {
    return "~" + norm.slice("/root".length);
  }
  const m = /^\/(?:home|Users)\/([^/]+)(\/.*)?$/.exec(norm);
  if (m && m[1].toLowerCase() !== "shared") {
    return "~" + (m[2] ?? "");
  }
  return norm;
}

/** Compact parent context for narrow sidebar rows: turns `~/code/test/`
 * into the immediate parent folder name (`test`) so narrow rows never
 * degrade into cryptic clipped fragments like `...st/`. Non-path details
 * (such as SSH connection states) stay intact. */
export function sidebarDetail(detail: string, main = ""): string {
  if (!detail) return "";
  if (!/[/\\]/.test(detail)) return detail;
  if (main.length >= 16) return "";
  const trimmed = detail.replace(/[/\\]+$/, "");
  if (!trimmed) return "/";
  if (trimmed === "~") return "~";
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

const SHELLS = /^-?(zsh|bash|fish|nu|sh|dash|ksh|tcsh|csh|pwsh|powershell|cmd)$/i;
const SHELL_PATH_TITLE = /^-?(?:zsh|bash|fish|nu|sh|dash|ksh|tcsh|csh)\s*[:—-]\s*(?:~|\/|\.{2})/i;

/** Whether `program` (a pane's foreground process) is a shell. */
export function isShell(program: string): boolean {
  return SHELLS.test(program);
}

/** A program title that is only the shell's own executable path is not informative. */
function meaningful(p: PaneInfo): boolean {
  const t = p.title.trim();
  if (!t) return false;
  if (t === p.program) return false;
  if (/\\(pwsh|powershell|cmd)\.exe$/i.test(t) || /^(Windows PowerShell|Administrator: )/i.test(t)) return false;
  return true;
}

export function remoteOfflineDetail(p: PaneInfo, serverState?: Status["state"]): string | null {
  const connection = serverState ?? status().state;
  if (connection === "disconnected" || connection === "connecting") {
    return "Server disconnected";
  }
  const state = p.context.state;
  if (state === "Ready") return null;
  return state === "SessionGone" ? "Session ended" : state === "Attention" ? "Authentication required" : state;
}

export function isRemoteShellTitle(p: PaneInfo, shortCwd: string): boolean {
  const t = p.title.trim();
  if (!t) return true;
  if (t === p.program || isRemoteWrapper(t) || isShell(t)) return true;
  if (isShellPromptTitle(t, p.cwd) || SHELL_PATH_TITLE.test(t)) return true;
  if (shortCwd) {
    const normTitle = t.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    if (normTitle === shortCwd) return true;
    const base = pathBaseName(shortCwd);
    if (base && t === base && identifyProgram({ name: null, title: t, program: "" }) === "shell") return true;
    // Oh-my-zsh `%15<..<%~%<<` truncated idle directory titles (`..ghostty-nex`, `…ghostty-nex`).
    if (/^(?:\.{2,3}|…)/.test(t)) {
      const suffix = t.replace(/^(?:\.{2,3}|…)/, "");
      if (suffix && (shortCwd.endsWith(suffix) || p.cwd.endsWith(suffix))) return true;
    }
  }
  return false;
}

/** Active non-shell program title for a managed remote pane (OSC title,
 * OSC 7501 `program_status`, or non-wrapper foreground executable). */
function remoteProgramTitle(p: PaneInfo, shortCwd: string): string | null {
  const t = p.title.trim();
  if (meaningful(p) && !isRemoteShellTitle(p, shortCwd)) return t;
  const statusTitle = p.program_status?.title?.trim();
  if (statusTitle) return statusTitle;
  const statusApp = p.program_status?.app?.trim();
  if (statusApp) return programNames[identifyProgram(p)] ?? statusApp;
  if (p.program && !isRemoteWrapper(p.program) && !isShell(p.program)) return p.program;
  return null;
}

function folderTitlePartsFor(path: string, fallback: string): TitleParts {
  const display = path || fallback;
  const name = pathBaseName(display) || display;
  return { main: name, detail: display.endsWith(name) ? display.slice(0, display.length - name.length) : "" };
}

function remotePaneTitleParts(p: PaneInfo, serverState?: Status["state"]): TitleParts | null {
  const ssh = sshTarget(p);
  if (!ssh) return null;
  const name = displayName(p);
  const offline = remoteOfflineDetail(p, serverState);
  if (offline) {
    const prog = name ? null : remoteProgramTitle(p, "");
    const label = name ? `${name} · ${ssh.host}` : prog ? `${prog} · ${ssh.host}` : ssh.host;
    return { main: label, detail: offline };
  }
  const shortCwd = p.cwd ? shortRemotePath(p.cwd, ssh.host, p.title) : "";
  if (name) {
    return { main: `${name} · ${ssh.host}`, detail: p.name ? "" : shortCwd };
  }
  const prog = remoteProgramTitle(p, shortCwd);
  if (prog) {
    const hasPath = /[\\/~]/.test(prog);
    return { main: `${prog} · ${ssh.host}`, detail: !hasPath && shortCwd ? shortCwd : "" };
  }
  return { main: ssh.host, detail: shortCwd || "SSH" };
}

function remoteTabTitleParts(p: PaneInfo, serverState?: Status["state"]): TitleParts | null {
  const ssh = sshTarget(p);
  if (!ssh) return null;
  const name = displayName(p);
  const offline = remoteOfflineDetail(p, serverState);
  if (offline) {
    return { main: name || remoteProgramTitle(p, "") || ssh.host, detail: offline };
  }
  const shortCwd = p.cwd ? shortRemotePath(p.cwd, ssh.host, p.title) : "";
  if (name) {
    return { main: name, detail: p.name ? "" : shortCwd };
  }
  const prog = remoteProgramTitle(p, shortCwd);
  if (prog) {
    const hasPath = /[\\/~]/.test(prog);
    return { main: prog, detail: !hasPath && shortCwd ? shortCwd : "" };
  }
  if (shortCwd) return folderTitlePartsFor(shortCwd, p.cwd);
  return { main: !isRemoteWrapper(p.program) && p.program ? p.program : ssh.host, detail: "" };
}

export function paneTitle(p: PaneInfo | undefined, serverState?: Status["state"], source?: PaneSource): string {
  if (!p) return "";
  const ssh = remotePaneTitleParts(p, serverState);
  if (ssh) return [ssh.main, ssh.detail].filter(Boolean).join(" · ");
  const name = displayName(p, source);
  if (name) return name;
  if (meaningful(p)) return p.title;
  const dir = baseName(p.cwd);
  return dir ? `${p.program} — ${dir}` : p.program;
}

/** A title in two parts, as Rex shows it: the name (a given one, the
 * program's own title, else the program) and, after it in a muted tone,
 * where it is ("zsh" "~/work/nex"). */
export interface TitleParts {
  main: string;
  detail: string;
}

export function paneTitleParts(p: PaneInfo | undefined, serverState?: Status["state"], source?: PaneSource): TitleParts {
  if (!p) return { main: "", detail: "" };
  const ssh = remotePaneTitleParts(p, serverState);
  if (ssh) return ssh;
  const name = displayName(p, source);
  if (name) return { main: name, detail: p.name ? "" : shortPath(p.cwd) };
  if (meaningful(p)) {
    const t = p.title.trim();
    const hasPath = /[\\/~]/.test(t);
    return { main: t, detail: !hasPath && p.cwd ? shortPath(p.cwd) : "" };
  }
  return { main: p.program, detail: p.cwd ? shortPath(p.cwd) : "" };
}

/** Full pane header tooltip: keeps the full remote host and absolute path on
 * hover even when the pane header abbreviates remote `$HOME` to `~`. */
export function paneTooltip(p: PaneInfo | undefined, serverState?: Status["state"]): string {
  if (!p) return "";
  const ssh = sshTarget(p);
  if (ssh) {
    const offline = remoteOfflineDetail(p, serverState);
    if (offline) {
      const name = displayName(p) || remoteProgramTitle(p, "");
      return name && name !== ssh.host ? `${name} · ${ssh.host} · ${offline}` : `${ssh.host} · ${offline}`;
    }
    const shortCwd = p.cwd ? shortRemotePath(p.cwd, ssh.host, p.title) : "";
    const label = displayName(p) || remoteProgramTitle(p, shortCwd);
    return [label, ssh.host, p.cwd || "SSH"].filter(Boolean).join(" · ");
  }
  const parts = paneTitleParts(p, serverState);
  return [parts.main, parts.detail].filter(Boolean).join(" · ");
}

/** A shell at its prompt, unnamed, in a known folder: its tab is named
 * after that folder rather than the shell's own title. */
function atPrompt(p: PaneInfo | undefined, source?: PaneSource): p is PaneInfo {
  return !!p && !sshTarget(p) && !displayName(p, source) && !!p.cwd && isShell(p.program);
}

/** A folder as a tab names it: its name, then the folder it is in
 * ("nex" "~/work/"); the home folder and the root have no parent. */
function folderTitleParts(cwd: string): TitleParts {
  return folderTitlePartsFor(shortPath(cwd), cwd);
}

/** What a pane names its tab: at a shell prompt its folder, else as the
 * pane names itself (a program's title, with its folder beside it). Managed
 * remote panes follow the same local presentation since the sidebar already
 * groups them under their host section. */
export function tabPaneTitleParts(p: PaneInfo | undefined, serverState?: Status["state"], source?: PaneSource): TitleParts {
  if (!p) return { main: "", detail: "" };
  const remote = remoteTabTitleParts(p, serverState);
  if (remote) return remote;
  return atPrompt(p, source) ? folderTitleParts(p.cwd) : paneTitleParts(p, serverState, source);
}

export function tabTitleParts(tab: TabInfo): TitleParts {
  if (tab.name) return { main: tab.name, detail: "" };
  return tabPaneTitleParts(paneInfo(tab.focused));
}

/** A tab's name: the one a person gave it, its folder at a shell prompt,
 * else its pane's title. */
export function tabTitle(tab: TabInfo, lookup = paneInfo, serverState?: Status["state"]): string {
  if (tab.name) return tab.name;
  const p = lookup(tab.focused);
  if (p && sshTarget(p)) {
    const parts = remoteTabTitleParts(p, serverState)!;
    return remoteOfflineDetail(p, serverState)
      ? [parts.main, parts.detail].filter(Boolean).join(" · ")
      : parts.main;
  }
  return atPrompt(p) ? baseName(p.cwd) : paneTitle(p, serverState);
}

/** Keep every program discoverable, including those too small for the map.
 * Only the existing focused title appears verbatim, never other pane titles. */
export function tabPaneSummary(tab: TabInfo, lookup = paneInfo): string | undefined {
  const ids = tabPanes(tab);
  if (ids.length < 2) return undefined;
  const rows = ids.map(id => {
    const pane = lookup(id);
    const name = pane ? programNames[visibleView(id)?.program() ?? identifyProgram(pane)] : "Pane";
    const status = paneTabActivity(id, pane?.activity);
    return name + (id === tab.focused ? " (focused)" : "") + (status === "Idle" ? "" : " · " + status);
  });
  return [ids.length + " panes", ...rows].join("\n");
}

/** A tab's tooltip: full remote host + path for managed remote tabs, the
 * folder's whole path at a local shell prompt, else its name, so a title cut
 * off at the tab's edge can still be read. */
export function tabTooltip(tab: TabInfo, lookup = paneInfo, serverState?: Status["state"]): string {
  const p = lookup(tab.focused);
  const ssh = sshTarget(p);
  if (p && ssh) {
    const offline = remoteOfflineDetail(p, serverState);
    if (offline) {
      const label = tab.name || displayName(p) || remoteProgramTitle(p, "");
      return label && label !== ssh.host ? `${label} · ${ssh.host} · ${offline}` : `${ssh.host} · ${offline}`;
    }
    const shortCwd = p.cwd ? shortRemotePath(p.cwd, ssh.host, p.title) : "";
    const label = tab.name || displayName(p) || remoteProgramTitle(p, shortCwd);
    return [label, ssh.host, p.cwd || "SSH"].filter(Boolean).join(" · ");
  }
  return !tab.name && atPrompt(p) ? shortPath(p.cwd) || p.cwd : tabTitle(tab, lookup, serverState);
}

/** The most urgent activity among a tab's panes. */
export function tabActivity(tab: TabInfo): Activity {
  const acts = tabPanes(tab).map((id) => paneTabActivity(id, paneInfo(id)?.activity));
  for (const a of paneActivityOrder) if (acts.includes(a)) return a;
  return "Idle";
}

export function tabProgress(tab: TabInfo): number | null {
  for (const id of tabPanes(tab)) {
    const p = paneInfo(id)?.progress;
    if (p != null) return p;
  }
  return null;
}

export const activityTone = {
  Working: "status-working",
  Blocked: "status-blocked",
  Error: "status-error",
  Done: "status-done",
  Idle: "fg-muted",
} as const;

export function age(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
