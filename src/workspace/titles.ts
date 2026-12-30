// What tabs and panes are called: a name a person gave, else the title the
// program set, else its directory, as Rex generates titles.

import { signal } from "nsh";
import { homedir } from "os";
import { paneTabActivity, visibleView } from "../extensions/pane";
import { paneInfo, status } from "../nex/client";
import type { Activity, PaneInfo, SessionInfo, Status, TabInfo } from "../nex/types";
import { identifyProgram, programNames } from "../ui/program";
import { sshTarget, tabPanes } from "../nex/types";

/** A built-in can supply display-only names. A manual rename stays on the
 * server, independent of an extension's lifetime or a late async result. */
export const titleProvider = signal<((pane: PaneInfo) => string | null) | null>(null);

function displayName(p: PaneInfo): string | null {
  return p.name || visibleView(p.id)?.title() || titleProvider()?.(p) || null;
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

export function baseName(path: string): string {
  const s = shortPath(path);
  if (s === "~" || s === "/") return s;
  const parts = s.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? s;
}

/** Compact parent context for narrow sidebar rows: turns `~/code/test/`
 * into the immediate parent folder name (`test`) so narrow rows never
 * degrade into cryptic clipped fragments like `...st/`. Non-path details
 * (such as SSH connection states) stay intact. */
export function sidebarDetail(detail: string, main = ""): string {
  if (!detail) return "";
  if (!/[/\\]/.test(detail)) return detail;
  if (main.length >= 22) return "";
  const trimmed = detail.replace(/[/\\]+$/, "");
  if (!trimmed) return "/";
  if (trimmed === "~") return "~";
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

const SHELLS = /^-?(zsh|bash|fish|nu|sh|dash|ksh|tcsh|csh|pwsh|powershell|cmd)$/i;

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

function sshTitle(p: PaneInfo, serverState?: Status["state"]): TitleParts | null {
  const ssh = sshTarget(p);
  if (!ssh) return null;
  const name = displayName(p);
  const label = name ? `${name} · ${ssh.host}` : ssh.host;
  const connection = serverState ?? status().state;
  if (connection === "disconnected" || connection === "connecting") {
    return { main: label, detail: "Server disconnected" };
  }
  const state = p.context.state;
  // Do not shorten remote paths using the local home folder.
  if (state === "Ready") return { main: label, detail: p.cwd || "SSH" };
  const detail = state === "SessionGone" ? "Session ended" : state === "Attention" ? "Authentication required" : state;
  return { main: label, detail };
}

export function paneTitle(p: PaneInfo | undefined, serverState?: Status["state"]): string {
  if (!p) return "";
  const ssh = sshTitle(p, serverState);
  if (ssh) return [ssh.main, ssh.detail].join(" · ");
  const name = displayName(p);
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

export function paneTitleParts(p: PaneInfo | undefined, serverState?: Status["state"]): TitleParts {
  if (!p) return { main: "", detail: "" };
  const ssh = sshTitle(p, serverState);
  if (ssh) return ssh;
  const name = displayName(p);
  if (name) return { main: name, detail: p.name ? "" : shortPath(p.cwd) };
  if (meaningful(p)) {
    const t = p.title.trim();
    const hasPath = /[\\/~]/.test(t);
    return { main: t, detail: !hasPath && p.cwd ? shortPath(p.cwd) : "" };
  }
  return { main: p.program, detail: p.cwd ? shortPath(p.cwd) : "" };
}

/** A shell at its prompt, unnamed, in a known folder: its tab is named
 * after that folder rather than the shell's own title. */
function atPrompt(p: PaneInfo | undefined): p is PaneInfo {
  return !!p && !sshTarget(p) && !displayName(p) && !!p.cwd && isShell(p.program);
}

/** A folder as a tab names it: its name, then the folder it is in
 * ("nex" "~/work/"); the home folder and the root have no parent. */
function folderTitleParts(cwd: string): TitleParts {
  const path = shortPath(cwd) || cwd;
  const name = baseName(cwd) || path;
  return { main: name, detail: path.endsWith(name) ? path.slice(0, path.length - name.length) : "" };
}

/** What a pane names its tab: at a shell prompt its folder, else as the
 * pane names itself (a program's title, with its folder beside it). */
export function tabPaneTitleParts(p: PaneInfo | undefined): TitleParts {
  return atPrompt(p) ? folderTitleParts(p.cwd) : paneTitleParts(p);
}

export function tabTitleParts(tab: TabInfo): TitleParts {
  if (tab.name) return { main: tab.name, detail: "" };
  return tabPaneTitleParts(paneInfo(tab.focused));
}

/** A tab's name: the one a person gave it, its folder at a shell prompt,
 * else its pane's title. */
export function tabTitle(tab: TabInfo): string {
  if (tab.name) return tab.name;
  const p = paneInfo(tab.focused);
  return atPrompt(p) ? baseName(p.cwd) : paneTitle(p);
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

/** A tab's tooltip: the folder's whole path at a shell prompt, else its
 * name, so a title cut off at the tab's edge can still be read. */
export function tabTooltip(tab: TabInfo): string {
  const p = paneInfo(tab.focused);
  return !tab.name && atPrompt(p) ? shortPath(p.cwd) || p.cwd : tabTitle(tab);
}

/** The most urgent activity among a tab's panes. */
export function tabActivity(tab: TabInfo): Activity {
  const order: Activity[] = ["Blocked", "Error", "Working", "Done", "Idle"];
  const acts = tabPanes(tab).map((id) => paneTabActivity(id, paneInfo(id)?.activity));
  for (const a of order) if (acts.includes(a)) return a;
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
