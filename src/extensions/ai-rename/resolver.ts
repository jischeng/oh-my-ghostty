// Pure 4-slot title precedence resolver and subtitle formatter for OMG 1.x AI Rename.
//
// Precedence order:
//   Slot 1   : User manual title (`tabManualTitle` > focused `paneManualTitle`) — ALWAYS wins (`source: "manual"`, `isLocked: true`).
//   Slot 2/3 : Stored conversation title from `TitleStore` gated by `mode` (`native` / `generated` / `prompt`),
//              ONLY when the pane has a verified `AgentConversationKey` (`local` or confirmed `remote`, NEVER `unknown`).
//   Fallback 3b: Agent-decorated terminal title (`stripAgentDecoratedTerminalTitle`),
//                ONLY when store has no visible title AND `mode !== "off"` AND binding is verified.
//   Fallback 4 : Split-tab sibling fallback — walk focus-ordered sibling panes, skip panes with manual title,
//                adopt the first sibling's visible conversation title (pairing its location/subtitle).
//   Fallback 5 : Restored non-agent title fallback -> meaningful terminal program title ->
//                directory (`baseName(cwd)` or `host › ~/dir` for confirmed remote) -> process name -> `"Terminal"`.
//
// Strict slot isolation: NEVER treats `pane.name`, `tab.name`, auto-generated, native, or
// terminal titles as manual user titles unless explicitly supplied via Slot 1 (`tabManualTitle`/`paneManualTitle`).

import type { PaneInfo, TabInfo } from "../../nex/types";
import {
  NATIVE_TITLE_MAX_WIDTH,
  cleanTerminalTail,
  isGenericShell,
  isGenericTerminalTitle,
  isMeaningfulTerminalSignal,
  normalizeDisplayTitle,
  stripAgentDecoratedTerminalTitle,
} from "./sanitizer";
import type { TitleStore } from "./store";
import {
  isValidAgentKind,
  isValidConversationId,
  isVerifiedScope,
  makeConversationKey,
  normalizeScopeHost,
  type AgentConversationKey,
  type PaneAgentBinding,
  type ResolvedTitle,
  type SessionScope,
  type TitleNamingMode,
} from "./types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PaneTitleInput {
  readonly pane: PaneInfo;
  /** Slot 1: Explicit user-entered manual title override for this pane (never AI/native/terminal). */
  readonly manualTitle?: string | null;
  /** True when the pane is explicitly locked against background title changes. */
  readonly manualLocked?: boolean;
  /** Live agent session binding for this pane (if any). */
  readonly binding?: PaneAgentBinding | null;
  /** Optional explicit conversation key (validated; falls back to `binding`). */
  readonly conversationKey?: AgentConversationKey | null;
  /** Optional friendly agent display name (e.g. "Claude Code", "Codex"). */
  readonly agentDisplayName?: string | null;
}

export interface TabTitleInput {
  readonly tab: TabInfo;
  /** Slot 1: Explicit user-entered manual title override for this tab (wins over focused pane manual title). */
  readonly tabManualTitle?: string | null;
  /** True when the tab is explicitly locked against background title changes. */
  readonly tabManualLocked?: boolean;
  /** Focus-ordered pane inputs for this tab (focused pane first; reordered by `tab.focused` if needed). */
  readonly panes: readonly PaneTitleInput[];
}

export interface ResolveTitleOptions {
  readonly store?: Pick<TitleStore, "getVisibleRecord"> | null;
  readonly mode: TitleNamingMode;
  /** Local home directory for tilde abbreviation (defaults to `process.env.HOME` when available). */
  readonly homeDir?: string | null;
  /** Optional restored fallback title used ONLY for non-agent tabs when otherwise unnamed. */
  readonly restoredTitleFallback?: string | null;
}

/** Resolved title output extending `ResolvedTitle` with explicit manual-lock status. */
export interface ResolvedTitleResult extends ResolvedTitle {
  readonly isLocked: boolean;
}

// ---------------------------------------------------------------------------
// Agent Display Name & Path / Location Formatting Helpers
// ---------------------------------------------------------------------------

const AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  omp: "OMP",
  opencode: "OpenCode",
  hermes: "Hermes",
  antigravity: "Antigravity",
  gemini: "Gemini",
  cursor: "Cursor",
  amp: "Amp",
};

export function getAgentDisplayName(
  agent: string | null | undefined,
  override?: string | null,
): string | null {
  if (typeof override === "string" && override.trim().length > 0) {
    return override.trim();
  }
  if (typeof agent !== "string") return null;
  const trimmed = agent.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  return AGENT_DISPLAY_NAMES[lower] ?? trimmed;
}

function defaultLocalHomeDir(): string | null {
  try {
    if (typeof process !== "undefined" && process.env) {
      const candidate = process.env.HOME ?? process.env.USERPROFILE ?? null;
      if (candidate && candidate.trim()) {
        return candidate.trim().replace(/\\/g, "/").replace(/\/+$/, "");
      }
    }
  } catch {
    // Ignore restricted environment lookups.
  }
  return null;
}

function normalizePathSlashes(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const replaced = trimmed.replace(/\\/g, "/");
  if (replaced === "/") return "/";
  return replaced.replace(/\/+$/, "");
}

export function abbreviateLocalPath(path: string, homeDir?: string | null): string {
  const norm = normalizePathSlashes(path);
  if (!norm) return "";
  const resolvedHome =
    homeDir !== undefined
      ? homeDir
        ? normalizePathSlashes(homeDir)
        : null
      : defaultLocalHomeDir();
  if (resolvedHome && resolvedHome !== "/") {
    if (norm === resolvedHome) return "~";
    if (norm.startsWith(resolvedHome + "/")) return "~" + norm.slice(resolvedHome.length);
  }
  return norm;
}

export function abbreviateRemotePath(path: string): string {
  const norm = normalizePathSlashes(path);
  if (!norm) return "";
  if (norm === "/root") return "~";
  if (norm.startsWith("/root/")) return "~" + norm.slice("/root".length);
  for (const prefix of ["/home/", "/Users/"]) {
    if (norm.startsWith(prefix)) {
      const rest = norm.slice(prefix.length);
      if (!rest) return norm;
      const slash = rest.indexOf("/");
      if (slash === -1) return "~";
      if (slash === 0) return norm;
      return "~" + rest.slice(slash);
    }
  }
  return norm;
}

export function pathBaseName(path: string, homeDir?: string | null): string {
  const short = abbreviateLocalPath(path, homeDir);
  if (!short) return "";
  if (short === "~" || short === "/") return short;
  const parts = short.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? short;
}

/** Formats a pane's location for subtitles or remote directory titles:
 * - Local: tilde-abbreviated path (`~/dir`, `/tmp/foo`, `~`, `/`).
 * - Confirmed remote: `host › ~/dir` (or `host` if `cwd` is empty).
 * - Unknown scope: plain local-formatted path without claiming a remote host. */
export function formatScopeLocation(
  cwd: string | null | undefined,
  scope?: SessionScope | null,
  homeDir?: string | null,
): string {
  const rawCwd = typeof cwd === "string" ? cwd.trim() : "";
  if (scope?.kind === "remote") {
    const host = normalizeScopeHost(scope.host);
    if (host) {
      const remoteShort = rawCwd ? abbreviateRemotePath(rawCwd) : "";
      return remoteShort ? `${host} › ${remoteShort}` : host;
    }
  }
  return rawCwd ? abbreviateLocalPath(rawCwd, homeDir) : "";
}

// ---------------------------------------------------------------------------
// Internal Resolution Helpers
// ---------------------------------------------------------------------------

function normalizeManualTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeDisplayTitle(trimmed, NATIVE_TITLE_MAX_WIDTH) ?? trimmed;
}

function verifiedKeyForPane(input: PaneTitleInput): AgentConversationKey | null {
  if (input.conversationKey) {
    return makeConversationKey(
      input.conversationKey.scope,
      input.conversationKey.agent,
      input.conversationKey.conversationId,
    );
  }
  if (input.binding) {
    return makeConversationKey(
      input.binding.scope,
      input.binding.agent,
      input.binding.conversationId,
    );
  }
  return null;
}

function hasVerifiedAgentBinding(
  binding: PaneAgentBinding | null | undefined,
): binding is PaneAgentBinding & { scope: { kind: "local" } | { kind: "remote"; host: string }; agent: string } {
  if (!binding) return false;
  if (!isVerifiedScope(binding.scope)) return false;
  if (typeof binding.agent !== "string") return false;
  const normalizedAgent = binding.agent.trim().toLowerCase();
  if (!isValidAgentKind(normalizedAgent)) return false;
  if (binding.conversationId !== null && binding.conversationId !== undefined) {
    if (!isValidConversationId(binding.conversationId)) return false;
  }
  return true;
}

function computeFallbackSubtitle(input: PaneTitleInput): string {
  const agentName = getAgentDisplayName(input.binding?.agent, input.agentDisplayName);
  if (agentName) return agentName;
  const program = input.pane.program.trim();
  if (program) return program;
  return "Terminal";
}

function computeNonPathSubtitle(input: PaneTitleInput, homeDir?: string | null): string {
  const scope = input.conversationKey?.scope ?? input.binding?.scope ?? null;
  const location = formatScopeLocation(input.pane.cwd, scope, homeDir);
  if (location) return location;
  return computeFallbackSubtitle(input);
}

function extractMeaningfulTerminalProgramTitle(pane: PaneInfo): string | null {
  const normalized = normalizeDisplayTitle(pane.title, NATIVE_TITLE_MAX_WIDTH);
  if (!normalized) return null;
  if (normalized === pane.program.trim()) return null;
  if (
    /\\(pwsh|powershell|cmd)\.exe$/i.test(normalized) ||
    /^(Windows PowerShell|Administrator: )/i.test(normalized)
  ) {
    return null;
  }
  if (isGenericTerminalTitle(normalized, pane.program)) return null;
  // Reject shell banners, Starship/Powerline prompts, and separator lines.
  if (!cleanTerminalTail(normalized)) return null;

  // Match `src/workspace/titles.ts`: an interactive shell sitting at its prompt in a known
  // folder names the tab after the folder rather than the shell's own OSC title.
  if (isGenericShell(pane.program)) {
    if (pane.at_prompt && pane.cwd.trim().length > 0) return null;
    // Outside shell prompt (command running or no cwd), require non-noise signal or clear command title.
    if (!isMeaningfulTerminalSignal(normalized, pane.program) && normalized.length < 2) {
      return null;
    }
  } else if (!isMeaningfulTerminalSignal(normalized, pane.program)) {
    return null;
  }

  return normalized;
}

/** Attempts Slot 2/3 (TitleStore) and Fallback 3b (agent-decorated terminal title) for one pane. */
function resolveConversationOrAgentTitle(
  input: PaneTitleInput,
  options: ResolveTitleOptions,
): ResolvedTitleResult | null {
  const verifiedKey = verifiedKeyForPane(input);

  // Slot 2 & 3: Stored conversation title gated by mode (ONLY when verified key exists).
  if (verifiedKey && options.store) {
    const record = options.store.getVisibleRecord(verifiedKey, options.mode);
    if (record) {
      return {
        title: record.title,
        subtitle: computeNonPathSubtitle(input, options.homeDir),
        source: record.source,
        isNamed: true,
        isLocked: false,
        sourcePaneId: input.pane.id,
        scope: verifiedKey.scope,
        conversationKey: record.key,
      };
    }
  }

  // Fallback 3b: Agent-decorated terminal title (ONLY when store has no visible title,
  // mode !== "off", and binding is verified — NEVER for unknown scope).
  if (options.mode !== "off" && hasVerifiedAgentBinding(input.binding)) {
    const scope = input.binding.scope;
    const shortDir =
      scope.kind === "remote"
        ? abbreviateRemotePath(input.pane.cwd)
        : abbreviateLocalPath(input.pane.cwd, options.homeDir);
    const extracted = stripAgentDecoratedTerminalTitle(input.pane.title, {
      agent: input.binding.agent,
      agentDisplayName: getAgentDisplayName(input.binding.agent, input.agentDisplayName) ?? undefined,
      directory: shortDir || null,
      rawDirectory: input.pane.cwd || null,
      homeDirectory: scope.kind === "local" ? (options.homeDir ?? defaultLocalHomeDir()) : null,
    });
    if (extracted) {
      return {
        title: extracted,
        subtitle: computeNonPathSubtitle(input, options.homeDir),
        source: "terminal",
        isNamed: true,
        isLocked: false,
        sourcePaneId: input.pane.id,
        scope,
        conversationKey: null,
      };
    }
  }

  return null;
}

function resolveFallbackChain(
  input: PaneTitleInput,
  options: ResolveTitleOptions,
): ResolvedTitleResult {
  const scope = input.conversationKey?.scope ?? input.binding?.scope;
  const fallbackSub = computeFallbackSubtitle(input);

  // Optional restored fallback title (non-agent tabs only).
  if (!input.binding?.agent && options.restoredTitleFallback) {
    const restored = normalizeDisplayTitle(options.restoredTitleFallback, NATIVE_TITLE_MAX_WIDTH);
    if (restored) {
      return {
        title: restored,
        subtitle: computeNonPathSubtitle(input, options.homeDir),
        source: "fallback",
        isNamed: false,
        isLocked: false,
        sourcePaneId: input.pane.id,
        scope,
        conversationKey: null,
      };
    }
  }

  // Fallback 5a: Meaningful terminal program title.
  const termTitle = extractMeaningfulTerminalProgramTitle(input.pane);
  if (termTitle) {
    const hasPath = /[\\/~]/.test(termTitle);
    const location = formatScopeLocation(input.pane.cwd, scope, options.homeDir);
    return {
      title: termTitle,
      subtitle: !hasPath && location ? location : fallbackSub,
      source: "terminal",
      isNamed: false,
      isLocked: false,
      sourcePaneId: input.pane.id,
      scope,
      conversationKey: null,
    };
  }

  // Fallback 5b: Directory (`host › ~/dir` for confirmed remote, else `baseName(cwd)` / `shortPath(cwd)`).
  if (scope?.kind === "remote" && normalizeScopeHost(scope.host)) {
    const remoteLocation = formatScopeLocation(input.pane.cwd, scope, options.homeDir);
    if (remoteLocation) {
      return {
        title: remoteLocation,
        subtitle: fallbackSub,
        source: "fallback",
        isNamed: false,
        isLocked: false,
        sourcePaneId: input.pane.id,
        scope,
        conversationKey: null,
      };
    }
  } else if (input.pane.cwd.trim().length > 0) {
    const dirName = pathBaseName(input.pane.cwd, options.homeDir) || abbreviateLocalPath(input.pane.cwd, options.homeDir);
    if (dirName) {
      return {
        title: dirName,
        subtitle: fallbackSub,
        source: "fallback",
        isNamed: false,
        isLocked: false,
        sourcePaneId: input.pane.id,
        scope,
        conversationKey: null,
      };
    }
  }

  // Fallback 5c: Foreground process name.
  const program = input.pane.program.trim();
  if (program) {
    return {
      title: program,
      subtitle: fallbackSub,
      source: "fallback",
      isNamed: false,
      isLocked: false,
      sourcePaneId: input.pane.id,
      scope,
      conversationKey: null,
    };
  }

  // Fallback 5d: Generic terminal fallback.
  return {
    title: "Terminal",
    subtitle: "Terminal",
    source: "fallback",
    isNamed: false,
    isLocked: false,
    sourcePaneId: input.pane.id,
    scope,
    conversationKey: null,
  };
}

// ---------------------------------------------------------------------------
// Public Resolvers
// ---------------------------------------------------------------------------

/** Resolves the effective display title and subtitle for a single pane using strict
 * 4-slot isolation and verified-scope gating. */
export function resolvePaneTitle(
  input: PaneTitleInput,
  options: ResolveTitleOptions,
): ResolvedTitleResult {
  const scope = input.conversationKey?.scope ?? input.binding?.scope;

  // Slot 1: User manual title always wins.
  const manual = normalizeManualTitle(input.manualTitle);
  if (manual) {
    return {
      title: manual,
      subtitle: computeNonPathSubtitle(input, options.homeDir),
      source: "manual",
      isNamed: true,
      isLocked: true,
      sourcePaneId: input.pane.id,
      scope,
      conversationKey: null,
    };
  }

  // Slot 2/3 (TitleStore) & Fallback 3b (agent-decorated terminal title).
  const convOrAgent = resolveConversationOrAgentTitle(input, options);
  if (convOrAgent) {
    return input.manualLocked ? { ...convOrAgent, isLocked: true } : convOrAgent;
  }

  // Fallback 5: Terminal program title -> directory -> process name -> "Terminal".
  const fallback = resolveFallbackChain(input, options);
  return input.manualLocked ? { ...fallback, isLocked: true } : fallback;
}

function orderPanesForTab(tab: TabInfo, panes: readonly PaneTitleInput[]): PaneTitleInput[] {
  if (panes.length <= 1) return [...panes];
  const focusedIdx = panes.findIndex((p) => p.pane.id === tab.focused);
  if (focusedIdx <= 0) return [...panes];
  const ordered = [panes[focusedIdx]!];
  for (let i = 0; i < panes.length; i += 1) {
    if (i !== focusedIdx) ordered.push(panes[i]!);
  }
  return ordered;
}

/** Resolves the effective display title and subtitle for a tab (including split-tab
 * sibling fallback), obeying strict 4-slot isolation (`tabManualTitle` > focused
 * `paneManualTitle` > stored conversation > agent terminal title > sibling conversation >
 * terminal/directory/process fallback). */
export function resolveTabTitle(
  input: TabTitleInput,
  options: ResolveTitleOptions,
): ResolvedTitleResult {
  const ordered = orderPanesForTab(input.tab, input.panes);
  const focused = ordered[0] ?? null;

  // Slot 1a: Tab manual title ALWAYS wins over everything else.
  const tabManual = normalizeManualTitle(input.tabManualTitle);
  if (tabManual) {
    return {
      title: tabManual,
      subtitle: focused ? computeNonPathSubtitle(focused, options.homeDir) : "Terminal",
      source: "manual",
      isNamed: true,
      isLocked: true,
      sourcePaneId: focused?.pane.id ?? null,
      scope: focused?.conversationKey?.scope ?? focused?.binding?.scope,
      conversationKey: null,
    };
  }

  if (!focused) {
    return {
      title: "Terminal",
      subtitle: "Terminal",
      source: "fallback",
      isNamed: false,
      isLocked: Boolean(input.tabManualLocked),
      sourcePaneId: null,
      conversationKey: null,
    };
  }

  // Slot 1b: Focused pane manual title wins over automatic titles.
  const focusedManual = normalizeManualTitle(focused.manualTitle);
  if (focusedManual) {
    return {
      title: focusedManual,
      subtitle: computeNonPathSubtitle(focused, options.homeDir),
      source: "manual",
      isNamed: true,
      isLocked: true,
      sourcePaneId: focused.pane.id,
      scope: focused.conversationKey?.scope ?? focused.binding?.scope,
      conversationKey: null,
    };
  }

  const tabLocked = Boolean(input.tabManualLocked || focused.manualLocked);

  // Slot 2/3 & Fallback 3b on focused pane.
  const focusedConv = resolveConversationOrAgentTitle(focused, options);
  if (focusedConv) {
    return tabLocked ? { ...focusedConv, isLocked: true } : focusedConv;
  }

  // Fallback 4: Split-tab sibling fallback (walk focus-ordered siblings, skip manually named panes,
  // adopt first sibling's visible conversation title paired with its location/subtitle).
  for (let i = 1; i < ordered.length; i += 1) {
    const sibling = ordered[i]!;
    if (normalizeManualTitle(sibling.manualTitle)) continue;
    const siblingConv = resolveConversationOrAgentTitle(sibling, options);
    if (siblingConv) {
      return tabLocked ? { ...siblingConv, isLocked: true } : siblingConv;
    }
  }

  // Fallback 5: Focused pane terminal title -> directory -> process -> "Terminal".
  const fallback = resolveFallbackChain(focused, options);
  return tabLocked ? { ...fallback, isLocked: true } : fallback;
}
