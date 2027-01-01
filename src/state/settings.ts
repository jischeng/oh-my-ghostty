// The app's settings: every preference Rex's Settings window shows, with
// Rex's defaults, kept in Storage as one JSON document. Reading a setting
// in JSX follows it; `setSetting` writes and persists.

import { platform, signal, Storage } from "nsh";
import { validIconId, type AppIconId } from "./appIconPolicy";
import type { Activity } from "../nex/types";
import type { RemoteHost } from "./remoteHosts";

export type ColorScheme = "auto" | "light" | "dark";
export type InterfaceStyle = "classic" | "glass";
export type Visibility = "alwaysShow" | "showOnHover" | "hidden";
export type PaneStyle = "comfortable" | "compact";
/** Where the tabs live (Rex's Toolbar layout): a bar above or below the
 * panes, or the sidebar on the left or the right. */
export type ToolbarLayout = "above" | "left" | "right" | "below";
export type AnimationStyle = "snappy" | "natural" | "off";
export type TabIconLayout = "panes" | "stacked";
export type TabIconColor = "always" | "forActivePanes" | "forActiveTabs" | "never";
export type ShellIconTheme = "default" | "useTheme" | "useThemeAccent";
export type ProgramFill = "off" | "automatic" | "always";
export type FadeInactive = "off" | "surface" | "content" | "surfaceAndContent";
export type CursorStyle = "block" | "bar" | "underline";
export type CursorBlink = "off" | "slow" | "normal" | "fast";
export type BoldBrightColors = "off" | "ansi" | "always";
export type OptionAsAlt = "auto" | "alt" | "special";
export type SelectionColor = "theme" | "cellForeground" | "cellBackground";
export type LinkHandling = "askFirst" | "alwaysOpen" | "neverOpen";
export type ToastPosition = "topLeft" | "topCenter" | "topRight" | "bottomLeft" | "bottomCenter" | "bottomRight";
export type StatusKind = "working" | "blocked" | "error" | "done";
export type Sound = "attention" | "warning" | "error" | "success" | "ready" | "loading" | "tap";
export type CloseConfirm = "always" | "ifRunning" | "never";
export type FontStyle = "regular" | "italic" | "bold" | "boldItalic";
export const inspectorModifiers = ["alt", "ctrl", "alt+shift", "ctrl+shift", "cmd+alt", "off"] as const;
export type InspectorModifier = typeof inspectorModifiers[number];
export type SuperKey = "super" | "alt" | "ctrl" | "shift" | "ctrl+shift";
export type RenderBoldItalic = "both" | "boldOnly" | "italicOnly" | "neither";
export const agentPermissionModes = ["sandbox", "ask", "auto", "yolo"] as const;
export type AgentPermissionMode = typeof agentPermissionModes[number];
export const agentPermissionMode = (value: unknown): AgentPermissionMode =>
  agentPermissionModes.find(mode => mode === value) ?? "sandbox";
export type AgentChatStyle = "reader" | "spine" | "console";
export type AgentDiffLayout = "inline" | "split";
export type McpTransportKind = "stdio" | "http" | "sse";

/** A user-defined ACP agent (Settings ▸ Agents ▸ Custom agents). */
export interface CustomAgentDef {
  /** Stable id: lowercase letters, digits, `.`, `_`, `-` (up to 64 chars), not a built-in id. */
  id: string;
  /** Display name shown in pickers and headers. */
  name: string;
  /** Executable name or absolute path (or full command line when `args` is empty). */
  command: string;
  /** Command arguments passed to `command`. */
  args: string[];
  /** Extra environment variables added when launching this agent. */
  env: Record<string, string>;
}

/** An MCP server passed to ACP `session/new` and `session/load`. */
export interface McpServerDef {
  /** Unique server name. */
  name: string;
  /** Whether enabled for matching agents. */
  enabled: boolean;
  /** Agent ids that receive this server; empty means every agent. */
  agents: string[];
  /** Transport kind: `stdio`, `http`, or `sse`. */
  transport: McpTransportKind;
  /** Stdio executable (when `transport === "stdio"`). */
  command?: string;
  /** Stdio arguments (when `transport === "stdio"`). */
  args?: string[];
  /** Stdio environment variables (when `transport === "stdio"`). */
  env?: Record<string, string>;
  /** HTTP/SSE endpoint URL (when `transport === "http" | "sse"`). */
  url?: string;
  /** HTTP/SSE request headers (when `transport === "http" | "sse"`). */
  headers?: Record<string, string>;
}

/** A shell added by hand (Settings ▸ Terminal ▸ Custom shells): its name
 * and the command line that starts it, split as Windows splits one. */
export interface CustomShell {
  /** Stable while it exists: `custom:` and a random suffix. */
  id: string;
  name: string;
  command: string;
}

export interface StatusSettings {
  enabled: boolean;
  showInTabs: boolean;
  systemNotification: boolean;
  playSound: boolean;
  sound: Sound;
}

export interface Settings {
  // General
  /** Display language: `"auto"` (follow system) or a built-in locale tag (`"en"`, `"zh-CN"`). */
  language: string;
  // Interface ▸ Appearance
  colorScheme: ColorScheme;
  interfaceStyle: InterfaceStyle;
  tintWithTheme: boolean;
  // Interface ▸ Toolbar
  toolbarBehavior: Visibility;
  // Interface ▸ Panes
  paneStyle: PaneStyle;
  paneHeaderBehavior: Visibility;
  gestures: boolean;
  animationStyle: AnimationStyle;
  showWindowOnLaunch: boolean;
  // Interface ▸ Tabs
  tabsFill: boolean;
  tabIconLayout: TabIconLayout;
  tabIconCount: number;
  agentIconTheme: string;
  tabIconColor: TabIconColor;
  shellIconTheme: ShellIconTheme;
  /** The shell new panes start: "auto" or a shell's id ("nu", "pwsh",
   * "wsl:Ubuntu", "custom:…"). */
  shell: string;
  /** Shells added by hand, offered beside those found (Windows). */
  customShells: CustomShell[];
  showTabNumbers: boolean;
  // Interface ▸ Panes (customize)
  paddingX: number;
  paddingY: number;
  programFill: ProgramFill;
  includeHeaderInFill: boolean;
  highlightActiveEdges: boolean;
  fadeInactive: FadeInactive;
  fadeForInactiveWindows: boolean;
  autobalance: boolean;
  focusFollowsMouse: boolean;
  closeConfirm: CloseConfirm;
  // Themes
  lightTheme: string;
  darkTheme: string;
  // Terminal ▸ Font
  fontFamily: string;
  fontStyle: FontStyle;
  fontSize: number;
  lineHeight: number; // percent added to the font's natural line (0 = Nex's 14/12)
  characterSpacing: number;
  ligatures: boolean;
  renderBoldItalic: RenderBoldItalic;
  fallbackFonts: string[];
  // Terminal ▸ Colors
  improveContrast: boolean;
  forceThemePalette: boolean;
  boldBrightColors: BoldBrightColors;
  // Terminal ▸ Cursor
  cursorStyle: CursorStyle;
  cursorBlink: CursorBlink;
  cursorThickness: number;
  cursorRounded: boolean;
  cursorSmoothMovement: boolean;
  forceCursorStyle: boolean;
  // Terminal ▸ Keyboard
  showKeySequenceHints: boolean;
  optionAsAlt: OptionAsAlt;
  // Terminal ▸ Scrolling / selection / links
  smoothScrolling: boolean;
  copyOnSelect: boolean;
  animateCopy: boolean;
  selectionForeground: SelectionColor;
  selectionBackground: SelectionColor;
  linkHandling: LinkHandling;
  showRecentPaths: boolean;
  preferGeneratedTitles: boolean;
  startupCommand: string;
  // Integrations
  agentIntegration: boolean;
  agentNamesSessions: boolean;
  // Notifications
  toastPosition: ToastPosition;
  activityInTabs: boolean;
  systemNotifications: boolean;
  playSounds: boolean;
  soundVolume: number;
  includeIdle: boolean;
  showEachProcess: boolean;
  status: Record<StatusKind, StatusSettings>;
  terminalNotifications: boolean;
  /** Notify when a shell command that ran at least `commandMinSeconds`
   * finishes in a pane out of view (OSC 133 shell integration). */
  commandNotifications: boolean;
  commandMinSeconds: number;
  commandSound: Sound;
  // Developer
  developerMode: boolean;
  showFps: boolean;
  terminalAnchoring: "top" | "bottom";
  /** Servers configured under Settings ▸ Remote Hosts. */
  remoteHosts: RemoteHost[];
  /** Managed OpenSSH destinations, independent of HTTP server records. */
  sshFavorites: string[];
  sshRecent: string[];
  // Shortcuts: overrides by command id (null unbinds).
  shortcuts: Record<string, string | null>;
  // Onboarding
  onboarded: boolean;
  /** macOS: ask at launch for Full Disk Access while the app or its server
   * lacks it. "Don't Ask Again" turns it off. */
  askFullDiskAccess: boolean;
  // Sidebar
  sidebarVisible: boolean;
  /** Where the tabs live: a bar above or below the panes, or the sidebar on
   * the left or right (shown and hidden with Toggle Sidebar; hidden, the
   * tabs move to the bar above). */
  toolbarLayout: ToolbarLayout;
  /** The sidebar's width, in points (its edge drags it). */
  sidebarWidth: number;
  tabGroupsEnabled: boolean;
  gitInspectorEnabled: boolean;
  forgeEnabled: boolean;
  forgeGithubHosts: string;
  forgeGitlabHosts: string;
  filesInspectorEnabled: boolean;
  quickInputEnabled: boolean;
  quickInputAutoSend: boolean;
  quickInputEnterSends: boolean;
  agentStatusEnabled: boolean;
  agentQuotaEnabled: boolean;
  classicAgentIconsEnabled: boolean;
  antigravityManualQuota: boolean;
  aiRenameEnabled: boolean;
  /** User order includes disabled panels so enabling one restores its place. */
  inspectorOrder: string[];
  inspectorModifier: InspectorModifier;
  agentSessionsEnabled: boolean;
  agentDefault: string;
  agentCustomCommand: string;
  agentExpandTools: boolean;
  agentPermissionMode: AgentPermissionMode;
  agentChatStyle: AgentChatStyle;
  agentFoldWork: boolean;
  agentFoldFinished: boolean;
  agentFoldThinking: boolean;
  agentThoughtLines: number;
  agentContextBar: boolean;
  agentDiffLayout: AgentDiffLayout;
  agentCustomAgents: CustomAgentDef[];
  agentMcpServers: McpServerDef[];
  inspectorTab: string;
  inspectorVisible: boolean;
  inspectorWidth: number;
  /** The keymap: "default" (Rex's keys) or "omarchy" (Omarchy's Super keys
   * for panes and tabs, Default's for the rest). */
  keymap: "default" | "omarchy";
  /** What Omarchy's Super means: the Windows / Command key ("super"), or a
   * stand-in for it (Alt, Ctrl, Shift or Ctrl+Shift) where the system keeps
   * Super. */
  superKey: SuperKey;
  /** The app's icon (Settings ▸ General ▸ App Icon): one of
   * src/state/appIcon.ts's. */
  appIcon: AppIconId;
  activityAppIcon: boolean;
  // Updates (Settings ▸ General)
  /** Download a new version in the background as soon as it is found. */
  autoDownloadUpdates: boolean;
  /** Install a downloaded version when the app quits, without asking. */
  autoInstallUpdates: boolean;
  /** When updates were last checked (ms since the epoch), or null. */
  lastUpdateCheck: number | null;
  /** The shape of saved settings, for migrations. */
  revision: number;
}

/** The terminal's font size when nothing is chosen: 13 pt on macOS (its
 * points are larger), 14 elsewhere. */
export const DEFAULT_FONT_SIZE = platform.os === "macos" ? 13 : 14;

/** The terminal's line at 100 % line height, as a multiple of the font size:
 * room enough between rows for descenders and underlines. */
export const BASE_LINE = 1.25;

export const defaultSettings: Settings = {
  language: "auto",
  colorScheme: "auto",
  // Liquid Glass where the system draws it (macOS); Classic elsewhere.
  interfaceStyle: platform.os === "macos" ? "glass" : "classic",
  tintWithTheme: true,
  toolbarBehavior: "alwaysShow",
  paneStyle: "comfortable",
  paneHeaderBehavior: "alwaysShow",
  gestures: true,
  animationStyle: "snappy",
  showWindowOnLaunch: true,
  tabsFill: false,
  tabIconLayout: "stacked",
  tabIconCount: 3,
  agentIconTheme: "omg-classic",
  tabIconColor: "always",
  shellIconTheme: "default",
  shell: "auto",
  customShells: [],
  showTabNumbers: false,
  paddingX: 10,
  paddingY: 6,
  programFill: "automatic",
  includeHeaderInFill: true,
  highlightActiveEdges: false,
  fadeInactive: "surfaceAndContent",
  fadeForInactiveWindows: true,
  autobalance: true,
  focusFollowsMouse: false,
  closeConfirm: "ifRunning",
  lightTheme: "merino-light",
  darkTheme: "merino-dark",
  fontFamily: platform.os === "macos" ? "SF Mono" : "",
  fontStyle: "regular",
  fontSize: DEFAULT_FONT_SIZE,
  lineHeight: 0,
  characterSpacing: 0,
  ligatures: true,
  renderBoldItalic: "both",
  fallbackFonts: [],
  improveContrast: true,
  forceThemePalette: false,
  boldBrightColors: "off",
  cursorStyle: "block",
  cursorBlink: "normal",
  cursorThickness: 2,
  cursorRounded: false,
  cursorSmoothMovement: true,
  forceCursorStyle: false,
  showKeySequenceHints: true,
  optionAsAlt: "auto",
  smoothScrolling: true,
  copyOnSelect: false,
  animateCopy: true,
  selectionForeground: "theme",
  selectionBackground: "theme",
  linkHandling: "askFirst",
  showRecentPaths: true,
  preferGeneratedTitles: true,
  startupCommand: "",
  agentIntegration: false,
  agentNamesSessions: true,
  toastPosition: "bottomRight",
  activityInTabs: true,
  systemNotifications: true,
  playSounds: true,
  soundVolume: 0.75,
  includeIdle: true,
  showEachProcess: true,
  status: {
    working: { enabled: true, showInTabs: true, systemNotification: false, playSound: false, sound: "loading" },
    blocked: { enabled: true, showInTabs: true, systemNotification: true, playSound: true, sound: "attention" },
    error: { enabled: true, showInTabs: true, systemNotification: true, playSound: true, sound: "error" },
    done: { enabled: true, showInTabs: true, systemNotification: true, playSound: true, sound: "success" },
  },
  terminalNotifications: true,
  commandNotifications: true,
  commandMinSeconds: 10,
  commandSound: "success",
  developerMode: false,
  showFps: false,
  terminalAnchoring: "top",
  remoteHosts: [],
  sshFavorites: [],
  sshRecent: [],
  shortcuts: {},
  onboarded: false,
  askFullDiskAccess: true,
  sidebarVisible: true,
  toolbarLayout: "left",
  sidebarWidth: 260,
  tabGroupsEnabled: true,
  gitInspectorEnabled: true,
  forgeEnabled: true,
  forgeGithubHosts: "",
  forgeGitlabHosts: "",
  filesInspectorEnabled: true,
  quickInputEnabled: true,
  quickInputAutoSend: false,
  quickInputEnterSends: false,
  agentStatusEnabled: false,
  agentQuotaEnabled: true,
  classicAgentIconsEnabled: true,
  antigravityManualQuota: false,
  aiRenameEnabled: false,
  inspectorOrder: [],
  inspectorModifier: "alt",
  agentSessionsEnabled: true,
  agentDefault: "codex",
  agentCustomCommand: "",
  agentExpandTools: false,
  agentPermissionMode: "sandbox",
  agentChatStyle: "reader",
  agentFoldWork: true,
  agentFoldFinished: true,
  agentFoldThinking: true,
  agentThoughtLines: 1,
  agentContextBar: true,
  agentDiffLayout: "inline",
  agentCustomAgents: [],
  agentMcpServers: [],
  inspectorTab: "git",
  inspectorVisible: false,
  inspectorWidth: 348,
  // Linux (where Omarchy's Hyprland lives) starts on Omarchy's keys; macOS
  // and Windows on Rex's (Windows keeps Win+arrows, Win+1…9, Win+Space and
  // Win+Tab for itself, so Super keys rarely reach an app there).
  keymap: platform.os === "linux" ? "omarchy" : "default",
  superKey: "super",
  appIcon: "omg",
  activityAppIcon: true,
  autoDownloadUpdates: true,
  autoInstallUpdates: true,
  lastUpdateCheck: null,
  revision: 11,
};

const KEY = "nex.settings.v1";

/** The settings; read inside JSX or a computed to follow them. */
export const settings = signal<Settings>(defaultSettings);

let loaded = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const kindOf = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

/** `over` on `base`, value by value. A value of another kind than the
 * default's (a list for an object, a number for a name) is damage: the
 * default stays. Where there is no default (a shortcut's override, a time
 * not known yet) any value is taken. */
function merge(base: any, over: any): any {
  if (base === undefined || base === null) return over;
  if (kindOf(over) !== kindOf(base)) return base;
  if (kindOf(base) !== "object") return over;
  const out: any = { ...base };
  for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
  return out;
}

function sanitizeStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (key && typeof v === "string") out[key] = v;
  }
  return out;
}

export function sanitizeCustomAgents(raw: unknown): CustomAgentDef[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomAgentDef[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const command = typeof item.command === "string" ? item.command.trim() : "";
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const args = Array.isArray(item.args) ? item.args.filter((a): a is string => typeof a === "string") : [];
    const env = sanitizeStringMap(item.env);
    out.push({ id, name: name || id, command, args, env });
  }
  return out;
}

export function sanitizeMcpServers(raw: unknown): McpServerDef[] {
  if (!Array.isArray(raw)) return [];
  const out: McpServerDef[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (name && seen.has(name)) continue;
    if (name) seen.add(name);
    const enabled = typeof item.enabled === "boolean" ? item.enabled : true;
    const agents = Array.isArray(item.agents)
      ? [...new Set(item.agents.filter((a): a is string => typeof a === "string").map(a => a.trim().toLowerCase()).filter(Boolean))]
      : [];
    const command = typeof item.command === "string" ? item.command.trim() : "";
    const url = typeof item.url === "string" ? item.url.trim() : "";
    const transport: McpTransportKind =
      item.transport === "stdio" || item.transport === "http" || item.transport === "sse"
        ? item.transport
        : !command && url ? "http" : "stdio";
    if (transport === "stdio") {
      const args = Array.isArray(item.args) ? item.args.filter((a): a is string => typeof a === "string") : [];
      const env = sanitizeStringMap(item.env);
      out.push({ name, enabled, agents, transport, command, args, env });
    } else {
      const headers = sanitizeStringMap(item.headers);
      out.push({ name, enabled, agents, transport, url, headers });
    }
  }
  return out;
}

/** Loads saved settings over the defaults (once). */
export async function loadSettings(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const text = await Storage.getItem(KEY);
    if (text) {
      const stored = JSON.parse(text);
      // Earlier versions had an on/off Omarchy switch.
      if (stored.keymap == null && stored.omarchyShortcuts === false) stored.keymap = "default";
      delete stored.omarchyShortcuts;
      // Super could once be Ctrl+Alt as well: Alt is the stand-in left.
      if (stored.superKey === "ctrl+alt") stored.superKey = "alt";
      // Before revision 2 the interface style was not offered: the saved
      // value is the old default, not a choice, so the new default wins.
      if ((stored.revision ?? 1) < 2) delete stored.interfaceStyle;
      // Before revision 3 every setting was saved, chosen or not: the old
      // defaults (12 pt text; Omarchy's keys on Windows, which Windows
      // keeps for itself) give way to the new ones.
      if ((stored.revision ?? 1) < 3) {
        if (stored.fontSize === 12) delete stored.fontSize;
        if (platform.os === "windows" && stored.keymap === "omarchy") delete stored.keymap;
      }
      // Before revision 4 the session sidebar did not exist: the saved
      // `sidebarVisible: false` was the old default, so it opens now.
      if ((stored.revision ?? 1) < 4) delete stored.sidebarVisible;
      // Before revision 5 closing always asked by default; every setting is
      // saved, so a saved "always" is that default.
      if ((stored.revision ?? 1) < 5 && stored.closeConfirm === "always") delete stored.closeConfirm;
      // Before revision 6 a hidden sidebar was how the tabs went above: that
      // is the Above layout now.
      // (Its earlier values, "leftSide" and "rightSide", laid nothing out.)
      if ((stored.revision ?? 1) < 6) {
        delete stored.toolbarLayout;
        if (stored.sidebarVisible === false) {
          stored.toolbarLayout = "above";
          delete stored.sidebarVisible;
        }
      }
      // Retired Nex colours and unrecognised IDs use the original OMG mark.
      stored.appIcon = validIconId(stored.appIcon);
      // Before revision 9 nothing used the agent integration setting and it
      // was on by default, saved with every other setting: a saved value is
      // no one's choice, and turning it on in Nex now is.
      if ((stored.revision ?? 1) < 9) delete stored.agentIntegration;
      // Before revision 10 macOS defaulted to an empty fontFamily (Meslo LG S);
      // untouched defaults migrate to macOS system SF Mono (matching Rex).
      if ((stored.revision ?? 1) < 10 && platform.os === "macos" && stored.fontFamily === "") {
        delete stored.fontFamily;
      }
      if (!inspectorModifiers.includes(stored.inspectorModifier) ||
          (platform.os !== "macos" && stored.inspectorModifier === "cmd+alt")) {
        delete stored.inspectorModifier;
      }
      // A non-default stack limit was an explicit choice before pane maps.
      if (stored.tabIconLayout == null && (stored.tabIconCount === 1 || stored.tabIconCount === 2)) {
        stored.tabIconLayout = "stacked";
      }
      if (stored.tabIconLayout !== "stacked" && stored.tabIconLayout !== "panes") delete stored.tabIconLayout;
      delete stored.agentReviewMode;
      stored.agentPermissionMode = agentPermissionMode(stored.agentPermissionMode);
      if (stored.agentChatStyle !== "reader" && stored.agentChatStyle !== "spine" && stored.agentChatStyle !== "console") {
        delete stored.agentChatStyle;
      }
      if (stored.agentDiffLayout !== "inline" && stored.agentDiffLayout !== "split") {
        delete stored.agentDiffLayout;
      }
      if (typeof stored.agentThoughtLines === "number" && Number.isFinite(stored.agentThoughtLines)) {
        stored.agentThoughtLines = Math.min(5, Math.max(1, Math.round(stored.agentThoughtLines)));
      } else {
        delete stored.agentThoughtLines;
      }
      if (stored.agentCustomAgents !== undefined) {
        stored.agentCustomAgents = sanitizeCustomAgents(stored.agentCustomAgents);
      }
      // Migrate legacy single custom command into `agentCustomAgents` once, while
      // keeping `agentCustomCommand` intact for backward compatibility.
      if (
        (stored.revision ?? 1) < 11 &&
        (!Array.isArray(stored.agentCustomAgents) || stored.agentCustomAgents.length === 0) &&
        typeof stored.agentCustomCommand === "string" &&
        stored.agentCustomCommand.trim().length > 0
      ) {
        stored.agentCustomAgents = [
          { id: "custom", name: "Custom", command: stored.agentCustomCommand.trim(), args: [], env: {} },
        ];
      }
      if (typeof stored.language !== "string" || !stored.language.trim()) {
        delete stored.language;
      }
      if (stored.agentMcpServers !== undefined) {
        stored.agentMcpServers = sanitizeMcpServers(stored.agentMcpServers);
      }
      stored.revision = 11;
      settings.set(merge(defaultSettings, stored));
    }
  } catch {
    // A damaged file keeps the defaults.
  }
}

function persist() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    Storage.setItem(KEY, JSON.stringify(settings())).catch(() => {});
  }, 150);
}

/** Sets one setting. */
export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  settings.update((s) => ({ ...s, [key]: value }));
  persist();
}

/** Sets one status kind's notification settings. */
export function setStatusSetting<K extends keyof StatusSettings>(kind: StatusKind, key: K, value: StatusSettings[K]) {
  settings.update((s) => ({ ...s, status: { ...s.status, [kind]: { ...s.status[kind], [key]: value } } }));
  persist();
}

/** Everything back to Rex's defaults, keeping the onboarding state. */
export function resetSettings(keys?: (keyof Settings)[]) {
  settings.update((s) => {
    if (!keys) return { ...defaultSettings, onboarded: s.onboarded };
    const next: any = { ...s };
    for (const k of keys) next[k] = (defaultSettings as any)[k];
    return next;
  });
  persist();
}

/** Filter presentation settings without changing the underlying activity. */
export function visibleTabActivity(activity: Activity): Activity {
  if (activity === "Idle" || !settings().activityInTabs) return "Idle";
  const status = settings().status[activity.toLowerCase() as StatusKind];
  return status.enabled && status.showInTabs ? activity : "Idle";
}

/** Cursor blink period in ms, 0 for none. */
export function blinkPeriod(b: CursorBlink): number {
  return b === "off" ? 0 : b === "slow" ? 900 : b === "fast" ? 350 : 600;
}
