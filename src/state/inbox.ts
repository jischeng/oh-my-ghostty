// Persistent reactive Agent Inbox engine for OMG 1.0.
//
// Ports legacy OMG 0.x TabInboxModel / TerminalController+TabInbox semantics
// onto OMG 1.0's live `nexd` signals (`PaneInfo.activity`, `program_status`,
// `progress`, `bell`, `context.state`, and `PaneEvent` notifications):
// - Represents EVERY open tab across all sessions, hosts, and Tab Groups as
//   exactly 1 Tab item (aggregated by highest-urgency pane across splits:
//   `Blocked > Error > Bell > Working > Done > Idle`), so opening Inbox never
//   shows an empty state while live tabs exist.
// - Tracks per-tab `createdAt` (preserving deterministic startup creation order)
//   and `updatedAt` (most recent meaningful status/activity/focus update),
//   persisted in bounded `nex.inbox.v1` storage without ever leaking ephemeral
//   message bodies to disk.
// - Persists combinations of Status, Group and Host along with the time
//   sort (`updated` | `created`) in `nex.inbox.prefs.v1`.
// - Keeps `attentionCount()` strictly scoped to `Needs Attention` + unread
//   `Done` on unmuted tabs so the `[👁]` attention dot stays quiet and meaningful.
// - Dismissing / clearing `Done` resets completed status back to `Idle` while
//   keeping live open tabs accessible; closed tabs are pruned cleanly.

import { batch, cleanup, computed, effect, signal, Storage, untracked, type Accessor } from "nsh";
import { foregroundSource, paneIsShown, resolvePaneState, type PaneSource, type ViewReport } from "../nex/paneState";
import { acknowledgeSource, showActivityPane } from "../nex/activity";
import { focusedPaneId, model, modelReceived, onPaneEvent, status } from "../nex/client";
import { sshTarget, tabPanes, type Activity, type Model, type PaneEvent, type PaneInfo, type SessionInfo, type Status, type TabInfo } from "../nex/types";
import { viewReport } from "../extensions/pane";
import { state as tabGroupsState } from "../extensions/tab-groups/controller";
import { groupIcon, initialGroups, type Group, type Groups, type TabGroupIconName } from "../extensions/tab-groups/model";
import { fuzzy } from "./fuzzy";
import { t } from "./i18n";
import { settings, type Settings, type StatusKind } from "./settings";
import { setSidebarVisible, sidebarOpen, sidebarRoom } from "./sidebar";
import { hostKey, managedHostDisplayName, managedSSHHosts, type ManagedSSHHost } from "./sshHosts";
import { cancelOverlay, closeOverlay, editorOpen, overlay, windowFocused } from "./ui";
import type { IconName } from "../ui";
import { isRemoteWrapper, isShellPromptTitle } from "../ui/program";
import { localHostName } from "../workspace/SidebarHosts";
import {
  baseName,
  isRemoteShellTitle,
  isShell,
  remoteOfflineDetail,
  sessionTitle,
  shortPath,
  shortRemotePath,
  tabPaneTitleParts,
  titleProvider,
} from "../workspace/titles";

export const INBOX_STORAGE_KEY = "nex.inbox.v1";
export const INBOX_PREFS_STORAGE_KEY = "nex.inbox.prefs.v1";
export const MAX_INBOX_RECORDS = 50;
export const MAX_INBOX_TABS = 200;
export const INBOX_TICK_MS = 30_000;
const PERSIST_DEBOUNCE_MS = 150;

export type InboxBucket = "attention" | "working" | "done" | "idle";
export type InboxEffectiveState = "Blocked" | "Error" | "Bell" | "Working" | "Done" | "Idle";
export type InboxActiveState = Exclude<InboxEffectiveState, "Idle">;
/** Fixed outer-to-inner order, independent of the order the controls were pressed. */
const GROUP_ORDER = ["status", "group", "host"] as const;
export type InboxGroupBy = typeof GROUP_ORDER[number];
export type InboxGrouping = readonly InboxGroupBy[];
export type InboxSortBy = "updated" | "created";

export interface InboxPrefs {
  groupBy: InboxGrouping;
  sortBy: InboxSortBy;
}

export interface InboxTabMeta {
  tabId: number;
  createdAt: number;
  updatedAt: number;
}

export interface InboxRecord {
  paneId: number;
  bucket: Exclude<InboxBucket, "idle">;
  state: InboxActiveState;
  lastActivity: InboxEffectiveState;
  titleSnapshot: string;
  messageSnapshot: string;
  programHint: string | null;
  startedAt: number;
  lastActivityAt: number;
  acknowledgedAt: number | null;
  completedAt: number | null;
  unread: boolean;
  dismissed: boolean;
  reportSignature: string;
  /** View reports are scoped to this UI process. A prompt may be the title. */
  fromView?: boolean;
  /** In-memory mount identity. A replacement must never inherit a completion. */
  viewKey?: number;
}

export interface InboxItem {
  source?: PaneSource;
  /** Representative (most urgent, or focused for idle) pane ID inside this tab; clicking jumps here. */
  paneId: number;
  tabId: number;
  sessionId: number;
  pane: PaneInfo;
  tab: TabInfo;
  /** Total number of panes inside this tab (1 for single-pane, >1 for split). */
  paneCount: number;
  /** Number of panes in this tab with non-dismissed active/attention/done records. */
  activePaneCount: number;
  bucket: InboxBucket;
  state: InboxEffectiveState;
  /** Primary row line: concise tab title or urgent pane task title. */
  title: string;
  /** Display-only context for two otherwise identical rows. */
  titleHint?: string;
  /** Session or path before the sidebar adds any inline grouping labels. */
  subtitle: string;
  /** Activity detail or notification message, if any. */
  message: string;
  /** Optional 0..100 progress for Working items (OSC 9;4). */
  progress: number | null;
  remote: boolean;
  remoteHost: string | null;
  /** Human-readable machine/host label (`This Mac`, custom host label, or SSH host). */
  hostLabel: string;
  /** Tab Group ID owning this tab (`0` = default `Main` group). */
  groupId: number;
  /** Tab Group display name (e.g. `Main`, `Ship`). */
  groupName: string;
  /** Tab Group icon identifier. */
  groupIcon: TabGroupIconName;
  sessionName: string;
  unread: boolean;
  active: boolean;
  muted: boolean;
  /** When the tab was created / first observed. */
  createdAt: number;
  /** Most recent meaningful status/activity/focus update (falls back to `createdAt`). */
  updatedAt: number;
  /** Display timestamp matching active `sortBy` (`createdAt` or `updatedAt`). */
  timestamp: number;
  /** OMG 0.x recency: latest of start and meaningful activity transition. */
  recencyAt: number;
  /** OMG 0.x Continue anchor: latest of recency and user acknowledgment. */
  continueAnchorAt: number;
  /** Whether the row offers a quiet hover dismiss button (`×`) to clear Done/Bell back to Idle. */
  dismissible: boolean;
}

export type InboxSectionIcon =
  | { kind: "group"; name: TabGroupIconName }
  | { kind: "ui"; name: IconName };

export interface InboxSection {
  /** Stable section ID (`flat`, `attention`/`working`/`done`/`idle`, `group-<id>`, `host-local`, `host-<key>`). */
  id: string;
  kind: InboxGroupBy | "flat";
  bucket?: InboxBucket;
  title: string;
  icon?: InboxSectionIcon;
  items: InboxItem[];
}

export interface InboxOrderGroup {
  id: string;
  tabIds: number[];
}

interface PersistedInbox {
  version: 1;
  serverStartedAt: number | null;
  records: InboxRecord[];
  tabs?: InboxTabMeta[];
}

export interface InboxStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface InboxStoreOptions {
  model: Accessor<Model>;
  modelReceived?: Accessor<boolean>;
  status?: Accessor<Pick<Status, "state" | "generation" | "server">>;
  focusedPaneId: Accessor<number | null>;
  windowFocused?: Accessor<boolean>;
  settings?: Accessor<Pick<Settings, "includeIdle" | "status" | "terminalNotifications" | "commandNotifications" | "commandMinSeconds">>;
  tabGroups?: Accessor<Pick<Groups, "groups" | "membership" | "active">>;
  managedHosts?: Accessor<readonly ManagedSSHHost[]>;
  onPaneEvent?: (listener: (event: PaneEvent) => void) => () => void;
  viewReport?: (paneId: number) => ViewReport | undefined;
  titleProvider?: () => ((pane: PaneInfo) => string | null) | null;
  onMarkSeen?: (paneId: number, source: PaneSource) => void;
  onJumpToPane?: (paneId: number, where: { session: SessionInfo; tab: TabInfo }, source?: PaneSource) => void;
  storage?: InboxStorageAdapter | null;
  storageKey?: string;
  prefsStorageKey?: string;
  initialGroupBy?: InboxGroupBy | InboxGrouping;
  initialSortBy?: InboxSortBy;
  now?: () => number;
  maxRecords?: number;
  maxTabs?: number;
  persistDebounceMs?: number;
}

const SECTION_TITLES: Record<InboxBucket, () => string> = {
  attention: () => t("inbox.needsAttention"),
  working: () => t("activity.working"),
  done: () => t("activity.done"),
  idle: () => t("activity.idle"),
};

const SECTION_ORDER: readonly InboxBucket[] = ["attention", "working", "done", "idle"];

// ---------------------------------------------------------------------------
// Pure OMG 0.x Inbox semantics
// ---------------------------------------------------------------------------

/** Sanitize terminal-supplied display text (control chars & bidi overrides). */
function cleanText(value: string | null | undefined): string {
  return (value ?? "").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 256);
}

/** OMG 0.x `TabInboxModel.waitsForUser`: true when the pane awaits the user.
 * A working agent is not waiting for anyone. */
export function waitsForUser(state: InboxEffectiveState | null | undefined): boolean {
  return state === "Blocked" || state === "Error" || state === "Bell" || state === "Done";
}

/** OMG 0.x `TabInboxModel.continueRank`: urgency ordering across tabs within attention/inbox. */
export function inboxUrgencyRank(state: InboxEffectiveState | null | undefined): number {
  switch (state) {
    case "Blocked": return 0;
    case "Error": return 1;
    case "Bell": return 2;
    case "Done": return 3;
    case "Working": return 4;
    default: return 5;
  }
}

/** Within-tab aggregation urgency when a tab has multiple split panes:
 * `Blocked > Error > Bell > Working > Done > Idle` so a tab with an active
 * working pane stays in `Working` (not `Done`), while any blocked/error/bell
 * sibling escalates the tab straight to `Needs Attention`. */
export function tabAggregateUrgencyRank(state: InboxEffectiveState | null | undefined): number {
  switch (state) {
    case "Blocked": return 0;
    case "Error": return 1;
    case "Bell": return 2;
    case "Working": return 3;
    case "Done": return 4;
    default: return 5;
  }
}

/** Maps an effective inbox state to its Rex-style sidebar section bucket. */
export function bucketForState(state: InboxEffectiveState): InboxBucket {
  if (state === "Blocked" || state === "Error" || state === "Bell") return "attention";
  if (state === "Working") return "working";
  if (state === "Done") return "done";
  return "idle";
}

/** OMG 0.x `TabInboxModel.shouldRecordAgentActivityTransition`: entering an
 * active or attention/completion state stamps recency; passive acknowledgment
 * back to `Idle` or repeating the same state never bumps recency. */
export function shouldRecordActivityTransition(
  from: InboxEffectiveState | null | undefined,
  to: InboxEffectiveState | null | undefined,
): boolean {
  const prev = from ?? "Idle";
  const next = to ?? "Idle";
  if (prev === next) return false;
  return next !== "Idle";
}

/** OMG 0.x `TabInboxModel.shouldRecordAgentAcknowledgment`: leaving a waiting
 * state back to `Idle` records user handling without bumping activity recency. */
export function shouldRecordAcknowledgment(
  from: InboxEffectiveState | null | undefined,
  to: InboxEffectiveState | null | undefined,
): boolean {
  return waitsForUser(from) && (to === "Idle" || to == null);
}

/** Compact Rex-style relative age: `now`, `8m`, `2h`, `1d`. */
export function formatInboxAge(timestampMs: number, nowMs = Date.now()): string {
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 60_000) return t("inbox.ageNow");
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return t("inbox.ageMinutes", { value: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("inbox.ageHours", { value: hours });
  return t("inbox.ageDays", { value: Math.floor(hours / 24) });
}

/** OMG 0.x `TabInboxModel.holding`: preserves tab row positions while the pointer
 * rests over the list. Surviving tabs stay put, removed/dismissed tabs leave
 * immediately, and new tabs enter above the next already-displayed sibling in
 * their fresh section. */
export function holdInboxOrder(
  fresh: readonly InboxOrderGroup[],
  displayed: readonly InboxOrderGroup[],
): InboxOrderGroup[] {
  const live = new Set<number>();
  for (const g of fresh) for (const id of g.tabIds) live.add(id);

  const result: InboxOrderGroup[] = displayed.map((g) => ({
    id: g.id,
    tabIds: g.tabIds.filter((id) => live.has(id)),
  }));
  const placed = new Set<number>();
  for (const g of result) for (const id of g.tabIds) placed.add(id);

  for (let pos = 0; pos < fresh.length; pos++) {
    const group = fresh[pos]!;
    for (let offset = 0; offset < group.tabIds.length; offset++) {
      const id = group.tabIds[offset]!;
      if (placed.has(id)) continue;

      let groupIndex = result.findIndex((g) => g.id === group.id);
      if (groupIndex === -1) {
        let insertAt = result.length;
        for (let nextPos = pos + 1; nextPos < fresh.length; nextPos++) {
          const found = result.findIndex((g) => g.id === fresh[nextPos]!.id);
          if (found !== -1) {
            insertAt = found;
            break;
          }
        }
        result.splice(insertAt, 0, { id: group.id, tabIds: [] });
        groupIndex = insertAt;
      }

      const target = result[groupIndex]!.tabIds;
      let anchor = target.length;
      for (let nextOffset = offset + 1; nextOffset < group.tabIds.length; nextOffset++) {
        const idx = target.indexOf(group.tabIds[nextOffset]!);
        if (idx !== -1) {
          anchor = idx;
          break;
        }
      }
      target.splice(anchor, 0, id);
      placed.add(id);
    }
  }

  return result.filter((g) => g.tabIds.length > 0);
}

/** Resolve only collisions, in model order before grouping, filtering or
 * sorting. Hints belong to this render, never to a persisted Done snapshot. */
function distinguishInboxTabs(items: InboxItem[], sessions: readonly SessionInfo[]) {
  const groups = new Map<string, InboxItem[]>();
  for (const item of items) {
    const key = item.title + "\0" + item.subtitle;
    const others = groups.get(key);
    if (others) others.push(item);
    else groups.set(key, [item]);
  }
  let positions: Map<number, number> | undefined;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    const hints = group.map(({ pane, remote, remoteHost, title }) => {
      if (!pane.cwd || pane.context?.state !== "Ready") return [];
      const path = remote ? shortRemotePath(pane.cwd, remoteHost ?? undefined, pane.title) : shortPath(pane.cwd);
      const parts = path.split(/[\\/]+/).filter(Boolean);
      if (parts[parts.length - 1] === title) parts.pop();
      // Long shared prefixes are available in the tooltip. Prefer a short
      // suffix or an unambiguous tab number over another truncated path.
      const options: string[] = [];
      for (let depth = 1; depth <= Math.min(3, parts.length); depth++) {
        const hint = cleanText(parts.slice(-depth).join("/"));
        if (!hint || hint.length > 26) break;
        options.push(hint);
        counts.set(hint, (counts.get(hint) ?? 0) + 1);
      }
      return options;
    });
    const sameSession = group.every(i => i.sessionId === group[0]!.sessionId);
    group.forEach((item, index) => {
      const path = hints[index]!.find(h => counts.get(h) === 1);
      if (path) item.titleHint = path;
      else {
        if (!positions) {
          positions = new Map();
          for (const session of sessions) session.tabs.forEach((tab, n) => positions!.set(tab.id, n + 1));
        }
        item.titleHint = sameSession ? `Tab ${positions.get(item.tabId)}` : `Tab #${item.tabId}`;
      }
    });
  }
}

/** Fuzzy-filters inbox sections across tab title, message, subtitle, group, host, and cwd. */
export function filterInboxSections(sections: readonly InboxSection[], query: string): InboxSection[] {
  const q = query.trim();
  if (!q) return sections.slice();
  const filtered: InboxSection[] = [];
  for (const section of sections) {
    // A filter narrows the current view without splitting its clusters or
    // overriding the selected time order with a fuzzy relevance score.
    const matches = section.items.filter(item => fuzzy(
      q,
      `${item.title} ${item.titleHint ?? ""} ${item.tab.name ?? ""} ${item.message} ${item.subtitle} ${item.sessionName} ${item.groupName} ${item.hostLabel} ${item.remoteHost ?? ""} ${item.pane.cwd}`,
    ));
    if (matches.length > 0) {
      filtered.push({ ...section, items: matches });
    }
  }
  return filtered;
}

/** Computes a pane's effective live inbox state from OMG 1.0 `PaneInfo`,
 * optional in-pane native view activity, and notification preferences. */
export function effectivePaneState(
  pane: PaneInfo,
  opts: {
    includeIdle?: boolean;
    nativeActivity?: Activity | null;
    statusEnabled?: (kind: StatusKind) => boolean;
  } = {},
): InboxEffectiveState {
  return inboxReport(pane, opts).state;
}

function inboxReport(pane: PaneInfo, opts: {
  includeIdle?: boolean;
  nativeActivity?: Activity | null;
  statusEnabled?: (kind: StatusKind) => boolean;
}): { state: InboxEffectiveState; source: PaneSource } {
  const enabled = opts.statusEnabled ?? (() => true);
  if (pane.exited != null) {
    return { state: pane.exited !== 0 && enabled("error") ? "Error" : "Idle", source: "terminal" };
  }
  if (pane.context?.state === "Attention") {
    return { state: "Blocked", source: "terminal" };
  }
  const filterActivity = (a: Activity | null | undefined): Activity => {
    if (!a || a === "Idle") return "Idle";
    const kind = a.toLowerCase() as StatusKind;
    return enabled(kind) ? a : "Idle";
  };
  const termAct = filterActivity(pane.activity);
  const viewAct = filterActivity(opts.nativeActivity);
  const { report, source } = resolvePaneState({ activity: termAct }, { activity: viewAct });
  if (report.activity !== "Idle") return { state: report.activity, source };
  if (pane.progress != null && Number.isFinite(pane.progress) && enabled("working")) {
    return { state: "Working", source: "terminal" };
  }
  return { state: (opts.includeIdle ?? true) && pane.bell ? "Bell" : "Idle", source: "terminal" };
}

function isShellOrPromptTitle(pane: PaneInfo): boolean {
  const raw = cleanText(pane.title);
  if (!raw) return true;
  if (raw === pane.program || isRemoteWrapper(raw) || isShell(raw)) return true;
  if (isShellPromptTitle(raw, pane.cwd)) return true;
  if (/\\(pwsh|powershell|cmd)\.exe$/i.test(raw) || /^(Windows PowerShell|Administrator: )/i.test(raw)) return true;

  const ssh = sshTarget(pane);
  const shortCwd = pane.cwd
    ? ssh
      ? shortRemotePath(pane.cwd, ssh.host, raw)
      : shortPath(pane.cwd)
    : "";

  return isRemoteShellTitle(pane, shortCwd);
}

/** True when a pane is sitting at an idle shell — either a local shell process
 * or a managed remote transport wrapper (`omgd`/`ssh`) whose OSC title is a
 * shell prompt/path title rather than an active foreground program. */
function isAtShell(pane: PaneInfo): boolean {
  if (isShell(pane.program)) return true;
  if (isRemoteWrapper(pane.program) && isShellOrPromptTitle(pane)) return true;
  return false;
}

function resolveBestLiveTitle(
  pane: PaneInfo,
  tab: TabInfo | undefined,
  opts: {
    viewTitle?: string | null;
    providedTitle?: string | null;
    snapshot?: string;
    preferSnapshotOnShell?: boolean;
    serverState?: Status["state"];
  },
): string {
  const manual = cleanText(pane.name);
  if (manual) return manual;

  const viewTitle = cleanText(opts.viewTitle);
  if (viewTitle) return viewTitle;

  const provided = cleanText(opts.providedTitle);
  if (provided) return provided;

  const statusTitle = cleanText(pane.program_status?.title);
  if (statusTitle) return statusTitle;

  if (!isShellOrPromptTitle(pane)) {
    return cleanText(pane.title);
  }

  if (opts.preferSnapshotOnShell && opts.snapshot) {
    return opts.snapshot;
  }

  const tabName = cleanText(tab?.name);
  if (tabName) return tabName;

  if (opts.snapshot) return opts.snapshot;

  const ssh = sshTarget(pane);
  const parts = tabPaneTitleParts(pane, opts.serverState, "terminal");
  const tabFallback =
    ssh && remoteOfflineDetail(pane, opts.serverState)
      ? cleanText([parts.main, parts.detail].filter(Boolean).join(" · "))
      : cleanText(parts.main);
  if (tabFallback) return tabFallback;

  const dir = ssh ? shortRemotePath(pane.cwd, ssh.host, pane.title) : baseName(pane.cwd);
  return cleanText(dir) || cleanText(pane.program) || `Pane ${pane.id}`;
}

/** Compact deterministic non-reversible digest so deduplication signatures
 * never leak terminal/OSC message text into persisted storage. */
function hashSignature(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function makeReportSignature(state: InboxEffectiveState, pane: PaneInfo): string {
  const raw = [
    state,
    cleanText(pane.activity_message),
    "", // Preserve the terminal signature format.
    cleanText(pane.program_status?.title),
    pane.bell ? "1" : "0",
    pane.context?.state === "Attention" ? "auth" : "",
  ].join("\0");
  return `report\0${hashSignature(raw)}`;
}

function clampProgress(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatCommandDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Keep v1 single-field preferences. An explicit empty list means a flat timeline. */
function parseGrouping(value: unknown): InboxGrouping | undefined {
  const fields = Array.isArray(value) ? value : [value];
  if (!fields.every(field => GROUP_ORDER.some(key => key === field))) return undefined;
  return GROUP_ORDER.filter(key => fields.includes(key));
}

function isValidSortBy(value: unknown): value is InboxSortBy {
  return value === "updated" || value === "created";
}

function parsePersistedPrefs(text: string | null): Partial<InboxPrefs> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const out: Partial<InboxPrefs> = {};
    out.groupBy = parseGrouping(parsed.groupBy);
    if (isValidSortBy(parsed.sortBy)) out.sortBy = parsed.sortBy;
    return out;
  } catch {
    return null;
  }
}

function isValidTabMeta(raw: unknown): raw is InboxTabMeta {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.tabId === "number" &&
    Number.isFinite(r.tabId) &&
    typeof r.createdAt === "number" &&
    Number.isFinite(r.createdAt) &&
    r.createdAt >= 0 &&
    typeof r.updatedAt === "number" &&
    Number.isFinite(r.updatedAt) &&
    r.updatedAt >= 0
  );
}

function isValidRecord(raw: unknown): raw is InboxRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  const validBucket = r.bucket === "attention" || r.bucket === "working" || r.bucket === "done";
  const validState = r.state === "Blocked" || r.state === "Error" || r.state === "Bell" || r.state === "Working" || r.state === "Done";
  const validLast =
    r.lastActivity === "Blocked" ||
    r.lastActivity === "Error" ||
    r.lastActivity === "Bell" ||
    r.lastActivity === "Working" ||
    r.lastActivity === "Done" ||
    r.lastActivity === "Idle";
  return (
    typeof r.paneId === "number" &&
    Number.isFinite(r.paneId) &&
    validBucket &&
    validState &&
    validLast &&
    typeof r.titleSnapshot === "string" &&
    typeof r.messageSnapshot === "string" &&
    (r.programHint === null || typeof r.programHint === "string") &&
    typeof r.startedAt === "number" &&
    Number.isFinite(r.startedAt) &&
    typeof r.lastActivityAt === "number" &&
    Number.isFinite(r.lastActivityAt) &&
    (r.acknowledgedAt === null || (typeof r.acknowledgedAt === "number" && Number.isFinite(r.acknowledgedAt))) &&
    (r.completedAt === null || (typeof r.completedAt === "number" && Number.isFinite(r.completedAt))) &&
    typeof r.unread === "boolean" &&
    typeof r.dismissed === "boolean" &&
    typeof r.reportSignature === "string"
  );
}

function parsePersistedInbox(text: string | null): PersistedInbox | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      return null;
    }
    const serverStartedAt =
      typeof parsed.serverStartedAt === "number" && Number.isFinite(parsed.serverStartedAt)
        ? parsed.serverStartedAt
        : null;
    const records: InboxRecord[] = [];
    const seen = new Set<number>();
    for (const item of parsed.records) {
      if (!isValidRecord(item) || seen.has(item.paneId)) continue;
      seen.add(item.paneId);
      records.push({
        ...item,
        titleSnapshot: cleanText(item.titleSnapshot),
        messageSnapshot: cleanText(item.messageSnapshot),
        programHint: item.programHint ? cleanText(item.programHint) : null,
      });
    }
    const tabs: InboxTabMeta[] = [];
    const seenTabs = new Set<number>();
    if (Array.isArray(parsed.tabs)) {
      for (const item of parsed.tabs) {
        if (!isValidTabMeta(item) || seenTabs.has(item.tabId)) continue;
        seenTabs.add(item.tabId);
        tabs.push({
          tabId: item.tabId,
          createdAt: item.createdAt,
          updatedAt: Math.max(item.createdAt, item.updatedAt),
        });
      }
    }
    return { version: 1, serverStartedAt, records, tabs };
  } catch {
    return null;
  }
}

function pruneBounded(map: Map<number, InboxRecord>, maxRecords: number): Map<number, InboxRecord> {
  if (map.size <= maxRecords) return map;
  const entries = [...map.values()];
  // Evict dismissed records first, then oldest read Done items, then oldest Done items.
  // Never evict live attention/working panes before done history.
  const evictionPriority = (r: InboxRecord): number => {
    if (r.dismissed) return 0;
    if (r.bucket === "done" && !r.unread) return 1;
    if (r.bucket === "done") return 2;
    if (r.bucket === "working") return 3;
    return 4;
  };
  entries.sort((a, b) => {
    const p = evictionPriority(a) - evictionPriority(b);
    if (p !== 0) return p;
    const ta = a.completedAt ?? a.lastActivityAt;
    const tb = b.completedAt ?? b.lastActivityAt;
    if (ta !== tb) return ta - tb;
    return a.paneId - b.paneId;
  });
  const toDrop = map.size - maxRecords;
  const next = new Map(map);
  for (let i = 0; i < toDrop; i++) {
    next.delete(entries[i]!.paneId);
  }
  return next;
}

function pruneBoundedTabs(map: Map<number, InboxTabMeta>, maxTabs: number): Map<number, InboxTabMeta> {
  if (map.size <= maxTabs) return map;
  const entries = [...map.values()].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.tabId - b.tabId;
  });
  const toDrop = map.size - maxTabs;
  const next = new Map(map);
  for (let i = 0; i < toDrop; i++) {
    next.delete(entries[i]!.tabId);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Reactive Inbox Store Factory (injectable for deterministic tests + app singleton)
// ---------------------------------------------------------------------------

export interface InboxStore {
  readonly open: Accessor<boolean>;
  readonly focusRequest: Accessor<number>;
  readonly filter: Accessor<string>;
  readonly groupBy: Accessor<InboxGrouping>;
  readonly sortBy: Accessor<InboxSortBy>;
  readonly sections: Accessor<InboxSection[]>;
  readonly allSections: Accessor<InboxSection[]>;
  readonly items: Accessor<InboxItem[]>;
  readonly attentionCount: Accessor<number>;
  readonly unreadCount: Accessor<number>;
  readonly doneCount: Accessor<number>;
  readonly records: Accessor<Map<number, InboxRecord>>;
  readonly tabMeta: Accessor<Map<number, InboxTabMeta>>;

  setOpen(open: boolean): void;
  openInbox(): void;
  closeInbox(): void;
  toggle(): void;
  setFilter(query: string): void;
  setGroupBy(groupBy: InboxGroupBy | InboxGrouping): void;
  setSortBy(sortBy: InboxSortBy): void;
  toggleSortBy(): void;
  requestFocus(): void;

  /** Hydrate persisted inbox records, tab timestamps, and view prefs from storage. */
  load(): Promise<void>;
  /** Synchronously sync records & tab timestamps against the current model. */
  sync(): void;
  /** Process a real-time `PaneEvent` (`notify`, `commandFinished`, `bell`, `activity`, `exited`). */
  handleEvent(event: PaneEvent): void;
  /** Start reactive model/focus/event tracking (idempotent within a reactive root). */
  start(): () => void;

  /** Mark a pane's tab inbox entry read without removing Done history or bumping recency. */
  markRead(paneId: number): void;
  /** Mark every tracked pane in a tab read. */
  markTabRead(tabId: number): void;
  /** Dismiss a pane's tab Done/Bell record (resets live tab back to Idle until new activity). */
  dismiss(paneId: number): void;
  /** Dismiss every tracked pane in a tab (resets live tab back to Idle). */
  dismissTab(tabId: number): void;
  /** Reset Done to Idle, optionally restricted to the visible tabs. */
  clearDone(scope?: ReadonlySet<number>): void;
  /** Jump to a pane (across sessions and Tab Groups) without closing Inbox mode. */
  jumpTo(paneId: number): void;
  /** Jump straight to the most urgent (or focused) pane inside a tab without closing Inbox mode. */
  jumpToTab(tabId: number): void;
  /** Flush any pending debounced persistence writes immediately. */
  flush(): Promise<void>;
  /** Reset in-memory state (useful for tests). */
  reset(): void;
}

export function createInboxStore(options: InboxStoreOptions): InboxStore {
  const now = options.now ?? (() => Date.now());
  const maxRecords = Math.max(1, options.maxRecords ?? MAX_INBOX_RECORDS);
  const maxTabs = Math.max(maxRecords, options.maxTabs ?? MAX_INBOX_TABS);
  const storageKey = options.storageKey ?? INBOX_STORAGE_KEY;
  const prefsStorageKey = options.prefsStorageKey ?? INBOX_PREFS_STORAGE_KEY;
  const persistDebounceMs = options.persistDebounceMs ?? PERSIST_DEBOUNCE_MS;
  const defaultGroupBy: InboxGrouping = parseGrouping(options.initialGroupBy) ?? ["status"];
  const defaultSortBy: InboxSortBy = options.initialSortBy ?? "updated";
  const isModelReceived = options.modelReceived ?? (() => true);
  const isWindowFocused = options.windowFocused ?? (() => true);
  const getSettings = options.settings ?? (() => settings());
  const getStatus = options.status ?? (() => ({ state: "connected" as const, generation: 1, server: null }));
  const getTabGroups = options.tabGroups ?? (() => initialGroups());
  const getManagedHosts = options.managedHosts ?? (() => [] as readonly ManagedSSHHost[]);
  const getView = options.viewReport ?? viewReport;
  const getTitleProvider = options.titleProvider ?? (() => titleProvider());

  const openSig = signal(false);
  const focusReqSig = signal(0);
  const filterSig = signal("");
  const groupBySig = signal<InboxGrouping>(defaultGroupBy);
  const sortBySig = signal<InboxSortBy>(defaultSortBy);
  const recordsSig = signal<Map<number, InboxRecord>>(new Map());
  const tabMetaSig = signal<Map<number, InboxTabMeta>>(new Map());

  const knownPaneIds = new Set<number>();
  const knownTabIds = new Set<number>();
  let prevFocusedTabId: number | null = null;
  let hasObservedFocus = false;
  let persistedServerStartedAt: number | null | undefined = undefined;
  let hydrated = false;
  let prefsTouched = false;
  let loadPromise: Promise<void> | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingWrite: Promise<void> = Promise.resolve();
  let lastServerStartedAt: number | null = null;

  function locatePane(m: Model, paneId: number): { session: SessionInfo; tab: TabInfo } | undefined {
    for (const s of m.sessions) {
      for (const t of s.tabs) {
        if (tabPanes(t).includes(paneId)) return { session: s, tab: t };
      }
    }
    return undefined;
  }

  function serializeRecords(map: Map<number, InboxRecord>): InboxRecord[] {
    // ACP rows have no surviving adapter after a UI restart. Their titles
    // can be the opening prompt, so keep the whole activity record in memory.
    return [...map.values()].filter(r => !r.fromView).slice(0, maxRecords)
      .map(r => ({ ...r, messageSnapshot: "" }));
  }

  function serializeTabs(map: Map<number, InboxTabMeta>): InboxTabMeta[] {
    return [...map.values()].slice(0, maxTabs).map((t) => ({
      tabId: t.tabId,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }));
  }

  function writeInboxPayload(records: Map<number, InboxRecord>, tabs: Map<number, InboxTabMeta>): void {
    if (!options.storage) return;
    const payload: PersistedInbox = {
      version: 1,
      serverStartedAt: getStatus().server?.started_at ?? lastServerStartedAt,
      records: serializeRecords(records),
      tabs: serializeTabs(tabs),
    };
    pendingWrite = pendingWrite
      .then(() => options.storage!.setItem(storageKey, JSON.stringify(payload)))
      .catch(() => {});
  }

  function schedulePersist(records: Map<number, InboxRecord>, tabs: Map<number, InboxTabMeta>): void {
    if (!options.storage) return;
    if (saveTimer) clearTimeout(saveTimer);
    const writeNow = () => {
      saveTimer = null;
      writeInboxPayload(records, tabs);
    };
    if (persistDebounceMs <= 0) {
      writeNow();
    } else {
      saveTimer = setTimeout(writeNow, persistDebounceMs);
    }
  }

  function persistPrefs(): void {
    if (!options.storage) return;
    const fields = untracked(groupBySig);
    const prefs = {
      groupBy: fields.length === 1 ? fields[0] : fields,
      sortBy: untracked(sortBySig),
    };
    pendingWrite = pendingWrite
      .then(() => options.storage!.setItem(prefsStorageKey, JSON.stringify(prefs)))
      .catch(() => {});
  }

  function commitState(
    nextRecords: Map<number, InboxRecord>,
    nextTabs: Map<number, InboxTabMeta>,
    persist = true,
  ): void {
    const boundedRecords = pruneBounded(nextRecords, maxRecords);
    const boundedTabs = pruneBoundedTabs(nextTabs, maxTabs);
    batch(() => {
      recordsSig.set(boundedRecords);
      tabMetaSig.set(boundedTabs);
    });
    if (persist) schedulePersist(boundedRecords, boundedTabs);
  }

  function commitRecords(next: Map<number, InboxRecord>, persist = true): void {
    commitState(next, untracked(tabMetaSig), persist);
  }

  function sync(): void {
    const m = untracked(options.model);
    const received = untracked(isModelReceived);
    const st = untracked(getStatus);
    const focusedId = untracked(options.focusedPaneId);
    const winFocused = untracked(isWindowFocused);
    const cfg = untracked(getSettings);
    const provider = untracked(getTitleProvider);
    const ts = now();

    const serverStarted = st.server?.started_at ?? null;
    if (serverStarted != null) lastServerStartedAt = serverStarted;

    const panesById = new Map<number, PaneInfo>(m.panes.map((p) => [p.id, p]));

    // Index all panes and tabs attached to an open session in natural order.
    const liveLocations = new Map<number, { session: SessionInfo; tab: TabInfo }>();
    const liveTabs: Array<{ session: SessionInfo; tab: TabInfo; panes: PaneInfo[] }> = [];
    const liveTabIds = new Set<number>();
    const livePanes = new Map<number, PaneInfo>();

    for (const session of m.sessions) {
      for (const tab of session.tabs) {
        const ids = tabPanes(tab);
        const tabLivePanes: PaneInfo[] = [];
        for (const id of ids) {
          liveLocations.set(id, { session, tab });
          const p = panesById.get(id);
          if (p) {
            livePanes.set(id, p);
            tabLivePanes.push(p);
          }
        }
        if (tabLivePanes.length > 0) {
          liveTabIds.add(tab.id);
          liveTabs.push({ session, tab, panes: tabLivePanes });
        }
      }
    }

    const prevMap = untracked(recordsSig);
    const nextMap = new Map(prevMap);
    const prevTabs = untracked(tabMetaSig);
    const nextTabs = new Map(prevTabs);
    let recordsChanged = false;
    let tabsChanged = false;

    // If hydrated records/tabs belonged to a previous nexd instance, drop stale
    // entries once the current server identity is known.
    if (
      received &&
      st.state === "connected" &&
      persistedServerStartedAt !== undefined
    ) {
      if (
        persistedServerStartedAt != null &&
        serverStarted != null &&
        persistedServerStartedAt !== serverStarted
      ) {
        for (const paneId of [...nextMap.keys()]) {
          if (!knownPaneIds.has(paneId)) {
            nextMap.delete(paneId);
            recordsChanged = true;
          }
        }
        for (const tabId of [...nextTabs.keys()]) {
          if (!knownTabIds.has(tabId)) {
            nextTabs.delete(tabId);
            tabsChanged = true;
          }
        }
      }
      persistedServerStartedAt = undefined;
    }

    // Prune records and tab metadata for closed panes/tabs once the server model has arrived.
    if (received && st.state === "connected") {
      for (const paneId of [...nextMap.keys()]) {
        if (!livePanes.has(paneId)) {
          nextMap.delete(paneId);
          recordsChanged = true;
        }
      }
      for (const paneId of [...knownPaneIds]) {
        if (!livePanes.has(paneId)) knownPaneIds.delete(paneId);
      }
      for (const tabId of [...nextTabs.keys()]) {
        if (!liveTabIds.has(tabId)) {
          nextTabs.delete(tabId);
          tabsChanged = true;
        }
      }
      for (const tabId of [...knownTabIds]) {
        if (!liveTabIds.has(tabId)) knownTabIds.delete(tabId);
      }
    }

    // Record deterministic `createdAt` / `updatedAt` for newly observed open tabs,
    // preserving natural session/tab creation order when multiple tabs exist at startup.
    const unseenTabs = liveTabs.filter((entry) => !nextTabs.has(entry.tab.id));
    if (unseenTabs.length > 0) {
      for (let i = 0; i < unseenTabs.length; i++) {
        const entry = unseenTabs[i]!;
        const orderOffset = unseenTabs.length - 1 - i;
        let maxOutputMs = 0;
        let minPositiveOutputMs = Infinity;
        for (const p of entry.panes) {
          if (p.last_output_ms > 0) {
            if (p.last_output_ms > maxOutputMs) maxOutputMs = p.last_output_ms;
            if (p.last_output_ms < minPositiveOutputMs) minPositiveOutputMs = p.last_output_ms;
          }
        }
        const createdAt =
          maxOutputMs > 0
            ? Math.max(0, ts - maxOutputMs - orderOffset)
            : Math.max(0, ts - orderOffset);
        const updatedAt =
          minPositiveOutputMs < Infinity
            ? Math.max(createdAt, ts - minPositiveOutputMs)
            : createdAt;
        nextTabs.set(entry.tab.id, {
          tabId: entry.tab.id,
          createdAt,
          updatedAt,
        });
        tabsChanged = true;
      }
    }
    for (const entry of liveTabs) knownTabIds.add(entry.tab.id);

    const statusEnabled = (kind: StatusKind) => cfg.status[kind]?.enabled ?? true;
    // Tab-level read semantics (OMG 0.x): focusing ANY pane in a tab acknowledges the tab.
    const focusedTabId = winFocused && focusedId != null ? (liveLocations.get(focusedId)?.tab.id ?? null) : null;

    const bumpTabUpdated = (tabId: number, stamp: number) => {
      const meta = nextTabs.get(tabId);
      if (!meta) return;
      const nextCreated = Math.min(meta.createdAt, stamp);
      const nextUpdated = Math.max(meta.updatedAt, stamp);
      if (nextCreated !== meta.createdAt || nextUpdated !== meta.updatedAt) {
        nextTabs.set(tabId, { tabId, createdAt: nextCreated, updatedAt: nextUpdated });
        tabsChanged = true;
      }
    };

    for (const [paneId, pane] of livePanes) {
      const loc = liveLocations.get(paneId)!;
      const view = getView(paneId);
      const prior = nextMap.get(paneId);
      const prev = prior?.fromView && (!view || view.key !== prior.viewKey) ? undefined : prior;
      if (prev !== prior) {
        nextMap.delete(paneId);
        recordsChanged = true;
      }
      const firstSight = !knownPaneIds.has(paneId);
      const viewAct = view?.activity;
      const { state: live, source } = inboxReport(pane, {
        includeIdle: cfg.includeIdle,
        nativeActivity: viewAct,
        statusEnabled,
      });
      const viewWins = source === "view";
      const fromView = live === "Idle" ? prev?.fromView : viewWins;
      const focused = focusedTabId === loc.tab.id && paneIsShown(loc.tab, paneId) &&
        foregroundSource(view) === (fromView ? "view" : "terminal");
      const viewMessage = viewWins ? cleanText(view?.message) : "";
      const sig = viewWins ? `view\0${hashSignature(JSON.stringify([live, view?.activityId, viewMessage]))}` : makeReportSignature(live, pane);
      const viewTitle = viewWins || (live === "Idle" && prev?.fromView) ? view?.title : null;
      const providedTitle = provider?.(pane) ?? null;
      const reuseSnapshot =
        prev != null && !prev.dismissed && (live === "Idle" || !!prev.fromView === viewWins) &&
        !(live === "Working" && prev.lastActivity === "Idle");
      const bestTitle = resolveBestLiveTitle(pane, loc.tab, {
        viewTitle,
        providedTitle,
        snapshot: reuseSnapshot ? prev.titleSnapshot : undefined,
        preferSnapshotOnShell: live === "Idle" || live === "Done",
        serverState: st.state,
      });
      const liveMessage = viewWins ? viewMessage : cleanText(pane.activity_message);
      const programHint = viewWins ? null : cleanText(pane.program_status?.app) || cleanText(pane.program) || prev?.programHint || null;

      // A newly observed plugin can share a pane with a long-running shell.
      const ageMs = viewWins ? view?.ageMs : pane.last_output_ms;
      const discoveredAt = firstSight && ageMs != null && ageMs > 0 ? Math.max(0, ts - ageMs) : ts;

      if (live === "Working") {
        if (!prev) {
          nextMap.set(paneId, {
            paneId,
            bucket: "working",
            state: "Working",
            lastActivity: "Working",
            titleSnapshot: bestTitle,
            messageSnapshot: liveMessage,
            programHint,
            startedAt: discoveredAt,
            lastActivityAt: discoveredAt,
            acknowledgedAt: null,
            completedAt: null,
            unread: false,
            dismissed: false,
            reportSignature: sig,
            fromView: viewWins, viewKey: viewWins ? view?.key : undefined,
          });
          bumpTabUpdated(loc.tab.id, discoveredAt);
          recordsChanged = true;
        } else if (shouldRecordActivityTransition(prev.lastActivity, "Working")) {
          nextMap.set(paneId, {
            ...prev,
            bucket: "working",
            state: "Working",
            lastActivity: "Working",
            titleSnapshot: bestTitle,
            messageSnapshot: liveMessage,
            programHint,
            startedAt: ts,
            lastActivityAt: ts,
            unread: false,
            dismissed: false,
            reportSignature: sig,
            fromView: viewWins, viewKey: viewWins ? view?.key : undefined,
          });
          bumpTabUpdated(loc.tab.id, ts);
          recordsChanged = true;
        } else if (
          prev.bucket !== "working" ||
          prev.dismissed ||
          prev.titleSnapshot !== bestTitle ||
          prev.messageSnapshot !== liveMessage ||
          prev.programHint !== programHint ||
          prev.reportSignature !== sig
        ) {
          nextMap.set(paneId, {
            ...prev,
            bucket: "working",
            state: "Working",
            lastActivity: "Working",
            titleSnapshot: bestTitle,
            messageSnapshot: liveMessage,
            programHint,
            dismissed: false,
            reportSignature: sig,
            fromView: viewWins, viewKey: viewWins ? view?.key : undefined,
          });
          recordsChanged = true;
        }
      } else if (live === "Blocked" || live === "Error" || live === "Bell") {
        const isTransition = !prev || shouldRecordActivityTransition(prev.lastActivity, live);
        const isNewReport = !!prev && prev.lastActivity === live && prev.reportSignature !== sig;
        if (isTransition || isNewReport) {
          const stamp = !prev ? discoveredAt : ts;
          nextMap.set(paneId, {
            paneId,
            bucket: "attention",
            state: live,
            lastActivity: live,
            titleSnapshot: bestTitle,
            messageSnapshot: liveMessage || (reuseSnapshot ? prev.messageSnapshot : ""),
            programHint,
            startedAt: prev?.startedAt ?? stamp,
            lastActivityAt: stamp,
            acknowledgedAt: focused ? ts : (prev?.acknowledgedAt ?? null),
            completedAt: prev?.completedAt ?? null,
            unread: !focused,
            dismissed: false,
            reportSignature: sig,
            fromView: viewWins, viewKey: viewWins ? view?.key : undefined,
          });
          bumpTabUpdated(loc.tab.id, stamp);
          recordsChanged = true;
        } else if (prev) {
          const nextUnread = focused ? false : prev.unread;
          const nextAck = focused && prev.unread ? ts : prev.acknowledgedAt;
          const nextMsg = liveMessage || prev.messageSnapshot;
          if (
            prev.unread !== nextUnread ||
            prev.acknowledgedAt !== nextAck ||
            prev.titleSnapshot !== bestTitle ||
            prev.messageSnapshot !== nextMsg ||
            prev.programHint !== programHint
          ) {
            nextMap.set(paneId, {
              ...prev,
              titleSnapshot: bestTitle,
              messageSnapshot: nextMsg,
              programHint,
              unread: nextUnread,
              acknowledgedAt: nextAck,
            });
            recordsChanged = true;
          }
        }
      } else if (live === "Done") {
        const isTransition = !prev || shouldRecordActivityTransition(prev.lastActivity, "Done");
        const isNewReport = !!prev && prev.lastActivity === "Done" && prev.reportSignature !== sig;
        if (isTransition || isNewReport) {
          const stamp = !prev ? discoveredAt : ts;
          nextMap.set(paneId, {
            paneId,
            bucket: "done",
            state: "Done",
            lastActivity: "Done",
            titleSnapshot: bestTitle,
            messageSnapshot: liveMessage || (reuseSnapshot ? prev.messageSnapshot : ""),
            programHint,
            startedAt: prev?.startedAt ?? stamp,
            lastActivityAt: stamp,
            acknowledgedAt: focused ? ts : (prev?.acknowledgedAt ?? null),
            completedAt: stamp,
            unread: !focused,
            dismissed: false,
            reportSignature: sig,
            fromView: viewWins, viewKey: viewWins ? view?.key : undefined,
          });
          bumpTabUpdated(loc.tab.id, stamp);
          recordsChanged = true;
        } else if (prev) {
          const nextUnread = focused ? false : prev.unread;
          const nextAck = focused && prev.unread ? ts : prev.acknowledgedAt;
          const nextMsg = liveMessage || prev.messageSnapshot;
          if (
            prev.unread !== nextUnread ||
            prev.acknowledgedAt !== nextAck ||
            prev.titleSnapshot !== bestTitle ||
            prev.messageSnapshot !== nextMsg ||
            prev.programHint !== programHint
          ) {
            nextMap.set(paneId, {
              ...prev,
              titleSnapshot: bestTitle,
              messageSnapshot: nextMsg,
              programHint,
              unread: nextUnread,
              acknowledgedAt: nextAck,
            });
            recordsChanged = true;
          }
        }
      } else if (prev) {
        // Unlike shell prompts, a view has explicit success and failure.
        // Going directly idle after stopping/closing or acknowledging an
        // error must not manufacture a successful turn.
        if (prev.fromView && (prev.state !== "Done" || viewAct == null)) {
          nextMap.delete(paneId);
          recordsChanged = true;
        } else if (prev.lastActivity === "Working") {
          // Working -> Idle completion: capture into Done bucket with timestamp + preserved title.
          nextMap.set(paneId, {
            ...prev,
            bucket: "done",
            state: "Done",
            lastActivity: "Idle",
            titleSnapshot: bestTitle,
            programHint,
            lastActivityAt: ts,
            completedAt: ts,
            acknowledgedAt: focused ? ts : prev.acknowledgedAt,
            unread: !focused,
            dismissed: false,
            reportSignature: sig,
          });
          bumpTabUpdated(loc.tab.id, ts);
          recordsChanged = true;
        } else if (shouldRecordAcknowledgment(prev.lastActivity, "Idle")) {
          // Done / Blocked / Error / Bell -> Idle (e.g. `markSeen` on focus or prompt resolved).
          // Keep entry visible in Done history; never bump `lastActivityAt` (OMG 0.x rule).
          const wasWaiting = prev.bucket === "attention";
          const markAcknowledged = focused || prev.lastActivity === "Done" || wasWaiting;
          nextMap.set(paneId, {
            ...prev,
            bucket: "done",
            state: "Done",
            lastActivity: "Idle",
            titleSnapshot: bestTitle,
            programHint,
            completedAt: prev.completedAt ?? prev.lastActivityAt,
            acknowledgedAt: markAcknowledged ? ts : prev.acknowledgedAt,
            unread: focused ? false : prev.lastActivity === "Done" ? prev.unread : false,
            reportSignature: sig,
          });
          recordsChanged = true;
        } else if (focused && prev.unread) {
          // User focused an already-Idle Done/Bell item: auto-clear unread without bumping recency.
          nextMap.set(paneId, {
            ...prev,
            bucket: prev.bucket === "attention" ? "done" : prev.bucket,
            state: prev.bucket === "attention" ? "Done" : prev.state,
            unread: false,
            acknowledgedAt: ts,
            titleSnapshot: bestTitle,
            programHint,
          });
          recordsChanged = true;
        } else if (!prev.dismissed && prev.titleSnapshot !== bestTitle && (!isAtShell(pane) || !!cleanText(viewTitle))) {
          nextMap.set(paneId, {
            ...prev,
            titleSnapshot: bestTitle,
            programHint,
          });
          recordsChanged = true;
        }
      }

      knownPaneIds.add(paneId);
    }

    // Track meaningful user focus switches on Idle tabs so recently visited
    // idle tabs rise cleanly under `sortBy === "updated"` without ever bumping
    // passive acknowledgment recency on Done/Attention/Working records.
    if (hasObservedFocus && focusedTabId !== null && focusedTabId !== prevFocusedTabId) {
      const focusedEntry = liveTabs.find((entry) => entry.tab.id === focusedTabId);
      if (focusedEntry) {
        const hasActiveRecord = focusedEntry.panes.some((p) => {
          const rec = nextMap.get(p.id);
          return rec != null && !rec.dismissed;
        });
        if (!hasActiveRecord) {
          bumpTabUpdated(focusedTabId, ts);
        }
      }
    }
    prevFocusedTabId = focusedTabId;
    hasObservedFocus = true;

    if (recordsChanged || tabsChanged) {
      commitState(nextMap, nextTabs, true);
    }
  }

  function handleEvent(event: PaneEvent): void {
    const m = untracked(options.model);
    const pane = m.panes.find((p) => p.id === event.pane);
    const loc = locatePane(m, event.pane);
    if (!pane || !loc) return;

    const cfg = untracked(getSettings);
    const focusedId = untracked(options.focusedPaneId);
    const focusedTabId = untracked(isWindowFocused) && focusedId != null ? (locatePane(m, focusedId)?.tab.id ?? null) : null;
    const view = getView(event.pane);
    const focused = focusedTabId === loc.tab.id && foregroundSource(view) === "terminal" && paneIsShown(loc.tab, event.pane);
    const prevMap = untracked(recordsSig);
    const prev = prevMap.get(event.pane);
    const ts = now();
    const provider = untracked(getTitleProvider);
    const liveTitle = resolveBestLiveTitle(pane, loc.tab, {
      // This is a terminal event. Never use a hidden conversation prompt as its title.
      viewTitle: null,
      providedTitle: provider?.(pane) ?? null,
      snapshot: prev && !prev.fromView && !prev.dismissed ? prev.titleSnapshot : undefined,
      preferSnapshotOnShell: false,
      serverState: untracked(getStatus).state,
    });
    const programHint = cleanText(pane.program_status?.app) || cleanText(pane.program) || prev?.programHint || null;
    // A shell bell or command completion must not replace a pending Agent decision.
    if ((event.type === "bell" || event.type === "commandFinished" || event.type === "notify") &&
        prev?.fromView && (prev.state === "Blocked" || prev.state === "Error") &&
        view?.activity === prev.state) return;

    const updateTabMetaTimestamp = (stamp: number): Map<number, InboxTabMeta> => {
      const nextTabs = new Map(untracked(tabMetaSig));
      const existing = nextTabs.get(loc.tab.id);
      nextTabs.set(loc.tab.id, {
        tabId: loc.tab.id,
        createdAt: existing ? Math.min(existing.createdAt, stamp) : stamp,
        updatedAt: existing ? Math.max(existing.updatedAt, stamp) : stamp,
      });
      knownTabIds.add(loc.tab.id);
      return nextTabs;
    };

    if (event.type === "notify") {
      if (!cfg.terminalNotifications || loc.tab.muted) return;
      const notifyTitle = cleanText(event.title) || liveTitle;
      const notifyBody = cleanText(event.body);
      const keepHigherState = prev?.bucket === "attention" && (prev.state === "Blocked" || prev.state === "Error");
      const nextState: InboxActiveState = keepHigherState ? prev.state : "Bell";
      const nextMap = new Map(prevMap);
      nextMap.set(event.pane, {
        paneId: event.pane,
        bucket: "attention",
        state: nextState,
        lastActivity: prev?.lastActivity ?? "Idle",
        titleSnapshot: notifyTitle,
        messageSnapshot: notifyBody,
        programHint,
        startedAt: prev?.startedAt ?? ts,
        lastActivityAt: ts,
        acknowledgedAt: focused ? ts : (prev?.acknowledgedAt ?? null),
        completedAt: prev?.completedAt ?? null,
        unread: !focused,
        dismissed: false,
        reportSignature: `notify\0${hashSignature(`${notifyTitle}\0${notifyBody}`)}`,
      });
      commitState(nextMap, updateTabMetaTimestamp(ts), true);
      return;
    }

    if (event.type === "commandFinished") {
      if (!cfg.commandNotifications || loc.tab.muted) return;
      if (event.millis < cfg.commandMinSeconds * 1000) return;
      const failed = event.code != null && event.code !== 0;
      const summary = failed
        ? `Failed (exit ${event.code}) after ${formatCommandDuration(event.millis)}`
        : `Finished in ${formatCommandDuration(event.millis)}`;
      const nextMap = new Map(prevMap);
      nextMap.set(event.pane, {
        paneId: event.pane,
        bucket: failed ? "attention" : "done",
        state: failed ? "Error" : "Done",
        lastActivity: prev?.lastActivity ?? "Idle",
        titleSnapshot: liveTitle,
        messageSnapshot: summary,
        programHint,
        startedAt: prev?.startedAt ?? Math.max(0, ts - event.millis),
        lastActivityAt: ts,
        acknowledgedAt: focused ? ts : (prev?.acknowledgedAt ?? null),
        completedAt: failed ? (prev?.completedAt ?? null) : ts,
        unread: !focused,
        dismissed: false,
        reportSignature: `cmd\0${event.code ?? 0}\0${event.millis}\0${ts}`,
      });
      commitState(nextMap, updateTabMetaTimestamp(ts), true);
      return;
    }

    if (event.type === "bell") {
      if (!cfg.includeIdle || loc.tab.muted) return;
      if (prev && (prev.bucket === "working" || prev.bucket === "attention")) return;
      const nextMap = new Map(prevMap);
      nextMap.set(event.pane, {
        paneId: event.pane,
        bucket: "attention",
        state: "Bell",
        lastActivity: "Bell",
        titleSnapshot: liveTitle,
        messageSnapshot: !prev?.fromView && prev?.messageSnapshot || "",
        programHint,
        startedAt: prev?.startedAt ?? ts,
        lastActivityAt: ts,
        acknowledgedAt: focused ? ts : (prev?.acknowledgedAt ?? null),
        completedAt: prev?.completedAt ?? null,
        unread: !focused,
        dismissed: false,
        reportSignature: `bell\0${ts}`,
      });
      commitState(nextMap, updateTabMetaTimestamp(ts), true);
      return;
    }

    if (event.type === "activity" || event.type === "exited") {
      sync();
    }
  }

  function locateTab(m: Model, tabId: number): { session: SessionInfo; tab: TabInfo } | undefined {
    for (const s of m.sessions) {
      for (const t of s.tabs) {
        if (t.id === tabId) return { session: s, tab: t };
      }
    }
    return undefined;
  }

  function markPaneIdsRead(paneIds: readonly number[]): void {
    const m = untracked(options.model);
    const panesById = new Map<number, PaneInfo>(m.panes.map((p) => [p.id, p]));
    const prevMap = untracked(recordsSig);
    const nextMap = new Map(prevMap);
    const ts = now();
    let changed = false;

    for (const id of paneIds) {
      const pane = panesById.get(id);
      const prev = prevMap.get(id);
      const view = getView(id);
      if (prev?.fromView && (!view || view.key !== prev.viewKey)) continue;
      const viewAct = view?.activity;
      if (prev?.fromView ? viewAct === "Done" || viewAct === "Error" : pane && (pane.bell || pane.activity === "Done")) {
        options.onMarkSeen?.(id, prev?.fromView ? "view" : "terminal");
      }
      if (!prev) continue;

      const isIdleAttention =
        prev.bucket === "attention" &&
        prev.state === "Bell" &&
        (!pane || (pane.activity === "Idle" && (!viewAct || viewAct === "Idle") && !pane.bell));

      if (!prev.unread && !isIdleAttention) continue;

      nextMap.set(id, {
        ...prev,
        bucket: isIdleAttention ? "done" : prev.bucket,
        state: isIdleAttention ? "Done" : prev.state,
        completedAt: isIdleAttention ? (prev.completedAt ?? prev.lastActivityAt) : prev.completedAt,
        unread: false,
        acknowledgedAt: ts,
      });
      changed = true;
    }

    if (changed) commitRecords(nextMap, true);
  }

  function markTabRead(tabId: number): void {
    const where = locateTab(untracked(options.model), tabId);
    if (!where) return;
    markPaneIdsRead(tabPanes(where.tab));
  }

  function markRead(paneId: number): void {
    const where = locatePane(untracked(options.model), paneId);
    const paneIds = where ? tabPanes(where.tab) : [paneId];
    markPaneIdsRead(paneIds);
  }

  function dismissPaneIds(paneIds: readonly number[]): void {
    const m = untracked(options.model);
    const panesById = new Map<number, PaneInfo>(m.panes.map((p) => [p.id, p]));
    const prevMap = untracked(recordsSig);
    const nextMap = new Map(prevMap);
    const ts = now();
    let changed = false;
    for (const id of paneIds) {
      const pane = panesById.get(id);
      const prev = prevMap.get(id);
      const view = getView(id);
      if (prev?.fromView && (!view || view.key !== prev.viewKey)) continue;
      const viewAct = view?.activity;
      if (prev?.fromView ? viewAct === "Done" || viewAct === "Error" : pane && (pane.bell || pane.activity === "Done")) {
        options.onMarkSeen?.(id, prev?.fromView ? "view" : "terminal");
      }
      if (!prev || prev.dismissed) continue;
      nextMap.set(id, {
        ...prev,
        dismissed: true,
        unread: false,
        acknowledgedAt: ts,
      });
      changed = true;
    }
    if (changed) commitRecords(nextMap, true);
  }

  function dismissTab(tabId: number): void {
    const where = locateTab(untracked(options.model), tabId);
    if (!where) return;
    dismissPaneIds(tabPanes(where.tab));
  }

  function dismiss(paneId: number): void {
    const where = locatePane(untracked(options.model), paneId);
    const paneIds = where ? tabPanes(where.tab) : [paneId];
    dismissPaneIds(paneIds);
  }

  function clearDone(scope?: ReadonlySet<number>): void {
    const ids: number[] = [];
    for (const section of untracked(allSections)) {
      for (const item of section.items) {
        if (item.bucket !== "done" || (scope && !scope.has(item.tabId))) continue;
        for (const paneId of tabPanes(item.tab)) ids.push(paneId);
      }
    }
    if (ids.length === 0) return;
    dismissPaneIds(ids);
  }

  function jumpTo(paneId: number): void {
    const where = locatePane(untracked(options.model), paneId);
    if (!where) return;
    const record = untracked(recordsSig).get(paneId);
    const view = getView(paneId);
    if (record?.fromView && (!view || view.key !== record.viewKey)) return;
    const source = record && !record.dismissed ? (record.fromView ? "view" : "terminal") : foregroundSource(view);
    // Navigation acknowledges the selected source. Other visible splits
    // are observed by sync(); a hidden view or minimized float stays unread.
    markPaneIdsRead([paneId]);
    options.onJumpToPane?.(paneId, where, source);
  }

  function jumpToTab(tabId: number): void {
    const item = untracked(items).find((i) => i.tabId === tabId)
      ?? untracked(allSections).flatMap((s) => s.items).find((i) => i.tabId === tabId);
    if (item) {
      jumpTo(item.paneId);
      return;
    }
    const where = locateTab(untracked(options.model), tabId);
    if (!where) return;
    const targetPane = where.tab.focused || tabPanes(where.tab)[0];
    if (targetPane != null) jumpTo(targetPane);
  }

  async function load(): Promise<void> {
    if (hydrated || !options.storage) return;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        const [text, prefsText] = await Promise.all([
          options.storage!.getItem(storageKey).catch(() => null),
          options.storage!.getItem(prefsStorageKey).catch(() => null),
        ]);
        const parsed = parsePersistedInbox(text);
        const parsedPrefs = parsePersistedPrefs(prefsText);
        hydrated = true;

        if (parsedPrefs && !prefsTouched) {
          batch(() => {
            if (parsedPrefs.groupBy) groupBySig.set(parsedPrefs.groupBy);
            if (parsedPrefs.sortBy) sortBySig.set(parsedPrefs.sortBy);
          });
        }

        if (!parsed || (parsed.records.length === 0 && (parsed.tabs?.length ?? 0) === 0)) return;
        persistedServerStartedAt = parsed.serverStartedAt;

        const currentRecords = untracked(recordsSig);
        const mergedRecords = new Map<number, InboxRecord>();
        for (const rec of parsed.records) {
          mergedRecords.set(rec.paneId, rec);
        }
        // Live records already captured during startup take precedence.
        for (const [id, rec] of currentRecords) {
          mergedRecords.set(id, rec);
        }

        const currentTabs = untracked(tabMetaSig);
        const mergedTabs = new Map<number, InboxTabMeta>();
        for (const t of parsed.tabs ?? []) {
          mergedTabs.set(t.tabId, t);
        }
        for (const [id, liveMeta] of currentTabs) {
          const savedMeta = mergedTabs.get(id);
          if (savedMeta) {
            mergedTabs.set(id, {
              tabId: id,
              createdAt: Math.min(savedMeta.createdAt, liveMeta.createdAt),
              updatedAt: Math.max(savedMeta.updatedAt, liveMeta.updatedAt),
            });
          } else {
            mergedTabs.set(id, liveMeta);
          }
        }

        commitState(mergedRecords, mergedTabs, false);
        sync();
      } catch {
        hydrated = true;
      } finally {
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  function start(): () => void {
    void load();
    const disposers: Array<() => void> = [];
    if (options.onPaneEvent) {
      disposers.push(options.onPaneEvent(handleEvent));
    }
    // Reconcile whenever model, status, settings, or focus changes.
    effect(() => {
      options.model();
      isModelReceived();
      getStatus();
      getSettings();
      options.focusedPaneId();
      isWindowFocused();
      getTitleProvider();
      // Also subscribe to in-pane view activity, title, and message changes for tracked panes.
      const m = options.model();
      for (const p of m.panes) getView(p.id);
      untracked(sync);
    });
    const stop = () => {
      for (const off of disposers.splice(0)) off();
    };
    cleanup(stop);
    return stop;
  }

  const allSections = computed<InboxSection[]>(() => {
    const m = options.model();
    const recs = recordsSig();
    const tabsMeta = tabMetaSig();
    const grouping = groupBySig();
    const activeGroupBy = grouping[0];
    const inlineGroup = grouping.indexOf("group") > 0;
    const inlineHost = grouping.indexOf("host") > 0;
    const activeSortBy = sortBySig();
    const focusedId = options.focusedPaneId();
    const provider = getTitleProvider();
    const serverState = getStatus().state;

    if (m.sessions.length === 0 || m.panes.length === 0) return [];

    const tg = getTabGroups();
    const managedList = getManagedHosts();

    const panesById = new Map<number, PaneInfo>(m.panes.map((p) => [p.id, p]));

    const groupsById = new Map<number, { group: Group; index: number }>();
    for (let i = 0; i < tg.groups.length; i++) {
      const g = tg.groups[i]!;
      groupsById.set(g.id, { group: g, index: i });
    }
    const defaultGroup: Group = tg.groups[0] ?? { id: 0, name: "Main", icon: "home" };

    const managedByKey = new Map<string, ManagedSSHHost>();
    for (const h of managedList) {
      const k = hostKey(h.host);
      if (!managedByKey.has(k)) managedByKey.set(k, h);
    }

    interface PaneCandidate {
      record: InboxRecord;
      pane: PaneInfo;
      remoteHost: string | null;
    }

    interface TabAggregate {
      session: SessionInfo;
      tab: TabInfo;
      allTabPaneIds: number[];
      liveTabPanes: PaneInfo[];
      candidates: PaneCandidate[];
      rep: PaneCandidate | null;
      pane: PaneInfo;
      remoteHost: string | null;
      hostLabel: string;
      groupId: number;
      groupName: string;
      groupIcon: TabGroupIconName;
      orderIndex: number;
    }

    const tabAggregates: TabAggregate[] = [];
    const remoteHosts = new Map<string, string>();
    let hasLocal = false;

    const candidateRecency = (c: PaneCandidate): number =>
      c.record.bucket === "done"
        ? (c.record.completedAt ?? c.record.lastActivityAt)
        : Math.max(c.record.startedAt, c.record.lastActivityAt);

    let orderIndex = 0;
    for (const session of m.sessions) {
      for (const tab of session.tabs) {
        const allTabPaneIds = tabPanes(tab);
        const liveTabPanes: PaneInfo[] = [];
        const candidates: PaneCandidate[] = [];

        for (const id of allTabPaneIds) {
          const pane = panesById.get(id);
          if (!pane) continue;
          liveTabPanes.push(pane);
          const rec = recs.get(id);
          if (rec && !rec.dismissed) {
            const ssh = sshTarget(pane);
            const remoteHost = ssh ? cleanText(ssh.host) || null : null;
            candidates.push({ record: rec, pane, remoteHost });
          }
        }

        if (liveTabPanes.length === 0) continue;

        let rep: PaneCandidate | null = null;
        let pane: PaneInfo;
        let remoteHost: string | null = null;

        if (candidates.length > 0) {
          // Pick highest-urgency pane inside the tab:
          // Blocked > Error > Bell > Working > Done; tie-break by unread,
          // most recent transition, focused pane in tab, then paneId.
          candidates.sort((a, b) => {
            const rank = tabAggregateUrgencyRank(a.record.state) - tabAggregateUrgencyRank(b.record.state);
            if (rank !== 0) return rank;
            if (a.record.unread !== b.record.unread) return a.record.unread ? -1 : 1;
            const tsDiff = candidateRecency(b) - candidateRecency(a);
            if (tsDiff !== 0) return tsDiff;
            const aFocused = a.pane.id === tab.focused;
            const bFocused = b.pane.id === tab.focused;
            if (aFocused !== bFocused) return aFocused ? -1 : 1;
            return a.pane.id - b.pane.id;
          });
          rep = candidates[0]!;
          pane = rep.pane;
          remoteHost = rep.remoteHost ?? candidates.find((c) => c.remoteHost != null)?.remoteHost ?? null;
        } else {
          // Plain Idle open tab: represent via focused pane (or first live pane).
          pane = panesById.get(tab.focused) ?? liveTabPanes[0]!;
          const focusedSsh = sshTarget(pane);
          remoteHost = focusedSsh ? cleanText(focusedSsh.host) || null : null;
          if (!remoteHost) {
            for (const p of liveTabPanes) {
              const ssh = sshTarget(p);
              if (ssh?.host) {
                remoteHost = cleanText(ssh.host) || null;
                if (remoteHost) break;
              }
            }
          }
        }

        let hostLabel: string;
        if (remoteHost) {
          const key = hostKey(remoteHost);
          const managed = managedByKey.get(key);
          hostLabel = managed ? managedHostDisplayName(managed) : remoteHost;
          remoteHosts.set(key, hostLabel);
        } else {
          hostLabel = localHostName();
          hasLocal = true;
        }

        const assignedGroupId = tg.membership[tab.id];
        const resolvedGroup = assignedGroupId != null ? groupsById.get(assignedGroupId) : undefined;
        const groupObj = resolvedGroup?.group ?? defaultGroup;
        const groupIdx = resolvedGroup?.index ?? 0;

        tabAggregates.push({
          session,
          tab,
          allTabPaneIds,
          liveTabPanes,
          candidates,
          rep,
          pane,
          remoteHost,
          hostLabel,
          groupId: groupObj.id,
          groupName: groupObj.name,
          groupIcon: groupIcon(groupObj, groupIdx),
          orderIndex: orderIndex++,
        });
      }
    }

    if (tabAggregates.length === 0) return [];

    // OMG 0.x commit `5014d4857`: omit redundant SSH host prefix when every
    // visible inbox row belongs to a single remote host (or when grouped by host).
    const includeRemoteHost = !grouping.includes("host") && (remoteHosts.size > 1 || hasLocal);
    const fallbackNow = now();
    const totalTabs = tabAggregates.length;

    const allItems: InboxItem[] = [];

    for (const agg of tabAggregates) {
      const { session, tab, allTabPaneIds, candidates, rep, pane, remoteHost, hostLabel } = agg;
      const sName = cleanText(sessionTitle(session));
      const manualTabName = cleanText(tab.name);
      const meta = tabsMeta.get(tab.id);
      const fallbackCreated = Math.max(0, fallbackNow - (totalTabs - 1 - agg.orderIndex));

      let subtitle: string;
      if (remoteHost) {
        if (includeRemoteHost) {
          subtitle = sName && sName.toLowerCase() !== hostLabel.toLowerCase()
            ? `${hostLabel} · ${sName}`
            : hostLabel;
        } else {
          subtitle = sName || cleanText(shortRemotePath(pane.cwd, remoteHost, pane.title)) || hostLabel;
        }
      } else {
        subtitle = sName || cleanText(baseName(pane.cwd)) || t("common.local");
      }

      if (rep) {
        const { record } = rep;
        const view = getView(pane.id);
        const viewWins = !!record.fromView && view?.key === record.viewKey;
        const isExplicitNotification =
          record.bucket === "attention" &&
          record.state === "Bell" &&
          record.reportSignature.startsWith("notify\0") &&
          !!record.titleSnapshot;
        const title =
          manualTabName ||
          cleanText(pane.name) ||
          (isExplicitNotification ? record.titleSnapshot : "") ||
          resolveBestLiveTitle(pane, tab, {
            viewTitle: viewWins ? view?.title : null,
            providedTitle: provider?.(pane) ?? null,
            snapshot: record.titleSnapshot,
            preferSnapshotOnShell: record.bucket === "done" || record.lastActivity === "Idle",
            serverState,
          });

        const recencyAt = Math.max(...candidates.map((c) => Math.max(c.record.startedAt, c.record.lastActivityAt)));
        const continueAnchorAt = Math.max(
          recencyAt,
          ...candidates.map((c) => c.record.acknowledgedAt ?? 0),
        );
        const updatedAt =
          record.bucket === "done"
            ? Math.max(...candidates.map((c) => c.record.completedAt ?? c.record.lastActivityAt))
            : record.bucket === "working"
              ? record.startedAt
              : record.lastActivityAt;
        const createdAt = meta ? meta.createdAt : Math.min(fallbackCreated, updatedAt);

        const liveMsg = viewWins ? cleanText(view?.message) : cleanText(pane.activity_message);
        const message =
          record.bucket === "done"
            ? record.messageSnapshot
            : liveMsg || record.messageSnapshot;

        let progress: number | null = null;
        if (record.bucket === "working" && !viewWins) {
          progress = clampProgress(pane.progress);
          if (progress == null) {
            for (const c of candidates) {
              if (c.record.bucket === "working" && !c.record.fromView) {
                const p = clampProgress(c.pane.progress);
                if (p != null) {
                  progress = p;
                  break;
                }
              }
            }
          }
        }

        const unread = candidates.some((c) => c.record.unread && c.record.bucket === record.bucket);
        const dismissible =
          record.bucket === "done" ||
          (record.bucket === "attention" &&
            record.state === "Bell" &&
            candidates.every((c) =>
              c.record.bucket === "done" ||
              (c.record.state === "Bell" && c.pane.activity === "Idle" && (getView(c.pane.id)?.activity ?? "Idle") === "Idle"),
            ));

        allItems.push({
          paneId: pane.id,
          tabId: tab.id,
          sessionId: session.id,
          pane,
          tab,
          paneCount: allTabPaneIds.length,
          activePaneCount: candidates.length,
          source: record.fromView ? "view" : "terminal",
          bucket: record.bucket,
          state: record.state,
          title,
          subtitle,
          message,
          progress,
          remote: remoteHost != null,
          remoteHost,
          hostLabel,
          groupId: agg.groupId,
          groupName: agg.groupName,
          groupIcon: agg.groupIcon,
          sessionName: sName,
          unread,
          active: focusedId != null && allTabPaneIds.includes(focusedId),
          muted: tab.muted,
          createdAt,
          updatedAt,
          timestamp: activeSortBy === "created" ? createdAt : updatedAt,
          recencyAt,
          continueAnchorAt,
          dismissible,
        });
      } else {
        const view = getView(pane.id);
        const title =
          manualTabName ||
          cleanText(pane.name) ||
          resolveBestLiveTitle(pane, tab, {
            viewTitle: foregroundSource(view) === "view" ? view?.title : null,
            providedTitle: provider?.(pane) ?? null,
            serverState,
          });
        const createdAt = meta?.createdAt ?? fallbackCreated;
        const updatedAt = meta?.updatedAt ?? createdAt;

        allItems.push({
          paneId: pane.id,
          tabId: tab.id,
          sessionId: session.id,
          pane,
          tab,
          paneCount: allTabPaneIds.length,
          activePaneCount: 0,
          bucket: "idle",
          state: "Idle",
          title,
          subtitle,
          message: "",
          progress: null,
          remote: remoteHost != null,
          remoteHost,
          hostLabel,
          groupId: agg.groupId,
          groupName: agg.groupName,
          groupIcon: agg.groupIcon,
          sessionName: sName,
          unread: false,
          active: focusedId != null && allTabPaneIds.includes(focusedId),
          muted: tab.muted,
          createdAt,
          updatedAt,
          timestamp: activeSortBy === "created" ? createdAt : updatedAt,
          recencyAt: updatedAt,
          continueAnchorAt: updatedAt,
          dismissible: false,
        });
      }
    }

    distinguishInboxTabs(allItems, m.sessions);

    const sortByCreated = (a: InboxItem, b: InboxItem): number => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return b.tabId - a.tabId;
    };

    const sortGroupOrHostByUpdated = (a: InboxItem, b: InboxItem): number => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      const rank = tabAggregateUrgencyRank(a.state) - tabAggregateUrgencyRank(b.state);
      if (rank !== 0) return rank;
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.tabId - b.tabId;
    };

    const byTime = activeSortBy === "created" ? sortByCreated : sortGroupOrHostByUpdated;
    if (!activeGroupBy) {
      return [{ id: "flat", kind: "flat", title: "", items: allItems.sort(byTime) }];
    }

    // The same host order applies to headings and inline groups. Keep the
    // exact SSH identity (including user case), independent of its label.
    const hostOrder = new Map<string, number>();
    if (grouping.includes("host")) {
      if (hasLocal) hostOrder.set("", 0);
      for (const key of managedByKey.keys()) {
        if (remoteHosts.has(key)) hostOrder.set(key, hostOrder.size);
      }
      const other = [...remoteHosts].filter(([key]) => !hostOrder.has(key))
        .sort(([a, labelA], [b, labelB]) => labelA.localeCompare(labelB) || a.localeCompare(b));
      for (const [key] of other) hostOrder.set(key, hostOrder.size);
    }
    const hostOf = (item: InboxItem) => item.remoteHost ? hostKey(item.remoteHost) : "";
    const byContext = (a: InboxItem, b: InboxItem) => {
      if (inlineGroup && a.groupId !== b.groupId) {
        return (groupsById.get(a.groupId)?.index ?? 0) - (groupsById.get(b.groupId)?.index ?? 0);
      }
      return inlineHost ? hostOrder.get(hostOf(a))! - hostOrder.get(hostOf(b))! : 0;
    };

    if (activeGroupBy === "status") {
      const buckets: Record<InboxBucket, InboxItem[]> = {
        attention: [],
        working: [],
        done: [],
        idle: [],
      };
      for (const item of allItems) buckets[item.bucket].push(item);

      if (activeSortBy === "created") {
        buckets.attention.sort(sortByCreated);
        buckets.working.sort(sortByCreated);
        buckets.done.sort(sortByCreated);
        buckets.idle.sort(sortByCreated);
      } else {
        // OMG 0.x urgency-first sorting inside Needs Attention; newest-first inside Working, Done & Idle.
        buckets.attention.sort((a, b) => {
          const rank = inboxUrgencyRank(a.state) - inboxUrgencyRank(b.state);
          if (rank !== 0) return rank;
          if (a.unread !== b.unread) return a.unread ? -1 : 1;
          if (b.recencyAt !== a.recencyAt) return b.recencyAt - a.recencyAt;
          return a.tabId - b.tabId;
        });

        buckets.working.sort((a, b) => {
          if (b.recencyAt !== a.recencyAt) return b.recencyAt - a.recencyAt;
          return a.tabId - b.tabId;
        });

        buckets.done.sort((a, b) => {
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          if (a.unread !== b.unread) return a.unread ? -1 : 1;
          return a.tabId - b.tabId;
        });

        buckets.idle.sort((a, b) => {
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
          return a.tabId - b.tabId;
        });
      }

      const sections: InboxSection[] = [];
      for (const id of SECTION_ORDER) {
        if (buckets[id].length > 0) {
          sections.push({
            id,
            kind: "status",
            bucket: id,
            title: SECTION_TITLES[id](),
            // Stable sort preserves the bucket's urgency/time rules within each cluster.
            items: grouping.length > 1 ? buckets[id].sort(byContext) : buckets[id],
          });
        }
      }
      return sections;
    }

    if (activeGroupBy === "group") {
      const byGroup = new Map<number, InboxItem[]>();
      for (const item of allItems) {
        const list = byGroup.get(item.groupId) ?? [];
        list.push(item);
        byGroup.set(item.groupId, list);
      }

      const orderedGroups = tg.groups.length > 0 ? tg.groups : [defaultGroup];
      const sections: InboxSection[] = [];
      for (let i = 0; i < orderedGroups.length; i++) {
        const g = orderedGroups[i]!;
        const list = byGroup.get(g.id);
        if (!list || list.length === 0) continue;
        list.sort((a, b) => byContext(a, b) || byTime(a, b));
        sections.push({
          id: `group-${g.id}`,
          kind: "group",
          title: g.name,
          icon: { kind: "group", name: groupIcon(g, i) },
          items: list,
        });
      }
      return sections;
    }

    const byHost = new Map<string, InboxItem[]>();
    for (const item of allItems) {
      const key = hostOf(item);
      const list = byHost.get(key) ?? [];
      list.push(item);
      byHost.set(key, list);
    }
    const sections: InboxSection[] = [];
    for (const key of hostOrder.keys()) {
      const items = byHost.get(key)!;
      // Reserve host-local for the device even with an SSH alias named "local".
      const id = !key ? "host-local" : key === "local" ? "host-remote:local" : `host-${encodeURIComponent(key)}`;
      sections.push({
        id,
        kind: "host",
        title: items[0]!.hostLabel,
        icon: { kind: "ui", name: key ? managedByKey.get(key)?.icon ?? "cloud" : "laptop" },
        items: items.sort(byTime),
      });
    }
    return sections;
  });

  const sections = computed<InboxSection[]>(() => filterInboxSections(allSections(), filterSig()));
  const items = computed<InboxItem[]>(() => sections().flatMap((s) => s.items));

  /** Unread items on unmuted tabs (cleared when the user focuses the pane). */
  const unreadCount = computed<number>(() => {
    let count = 0;
    for (const section of allSections()) {
      for (const item of section.items) {
        if (!item.muted && item.unread) count++;
      }
    }
    return count;
  });

  /** OMG 0.x `attentionCount`: items waiting for the user on unmuted tabs
   * (`Needs Attention` items + unread `Done` items; `Working` and `Idle` do not count). */
  const attentionCount = computed<number>(() => {
    let count = 0;
    for (const section of allSections()) {
      for (const item of section.items) {
        if (item.muted) continue;
        if (item.bucket === "attention" || (item.bucket === "done" && item.unread)) {
          count++;
        }
      }
    }
    return count;
  });

  const doneCount = computed<number>(() => {
    let count = 0;
    for (const section of allSections()) {
      for (const item of section.items) {
        if (item.bucket === "done") count++;
      }
    }
    return count;
  });

  function setOpen(next: boolean): void {
    batch(() => {
      openSig.set(next);
      if (next) focusReqSig.update((n) => n + 1);
      else filterSig.set("");
    });
  }

  function openInbox(): void {
    setOpen(true);
  }

  function closeInbox(): void {
    setOpen(false);
  }

  function toggle(): void {
    setOpen(!untracked(openSig));
  }

  function setFilter(query: string): void {
    filterSig.set(query);
  }

  function setGroupBy(value: InboxGroupBy | InboxGrouping): void {
    const next = parseGrouping(value);
    if (!next) return;
    prefsTouched = true;
    const prev = untracked(groupBySig);
    if (prev.length === next.length && prev.every((key, i) => key === next[i])) return;
    groupBySig.set(next);
    persistPrefs();
  }

  function setSortBy(next: InboxSortBy): void {
    if (!isValidSortBy(next)) return;
    prefsTouched = true;
    if (untracked(sortBySig) === next) return;
    sortBySig.set(next);
    persistPrefs();
  }

  function toggleSortBy(): void {
    setSortBy(untracked(sortBySig) === "updated" ? "created" : "updated");
  }

  function requestFocus(): void {
    focusReqSig.update((n) => n + 1);
  }

  async function flush(): Promise<void> {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      writeInboxPayload(untracked(recordsSig), untracked(tabMetaSig));
    }
    await pendingWrite;
  }

  function reset(): void {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    knownPaneIds.clear();
    knownTabIds.clear();
    prevFocusedTabId = null;
    hasObservedFocus = false;
    persistedServerStartedAt = undefined;
    hydrated = false;
    prefsTouched = false;
    loadPromise = null;
    batch(() => {
      openSig.set(false);
      filterSig.set("");
      groupBySig.set(defaultGroupBy);
      sortBySig.set(defaultSortBy);
      recordsSig.set(new Map());
      tabMetaSig.set(new Map());
    });
  }

  return {
    open: openSig,
    focusRequest: focusReqSig,
    filter: filterSig,
    groupBy: groupBySig,
    sortBy: sortBySig,
    sections,
    allSections,
    items,
    attentionCount,
    unreadCount,
    doneCount,
    records: recordsSig,
    tabMeta: tabMetaSig,
    setOpen,
    openInbox,
    closeInbox,
    toggle,
    setFilter,
    setGroupBy,
    setSortBy,
    toggleSortBy,
    requestFocus,
    load,
    sync,
    handleEvent,
    start,
    markRead,
    markTabRead,
    dismiss,
    dismissTab,
    clearDone,
    jumpTo,
    jumpToTab,
    flush,
    reset,
  };
}

// ---------------------------------------------------------------------------
// Default Application Singleton
// ---------------------------------------------------------------------------

function readDefaultTabGroups(): Pick<Groups, "groups" | "membership" | "active"> {
  try {
    return tabGroupsState();
  } catch {
    return initialGroups();
  }
}

export const defaultInboxStore: InboxStore = createInboxStore({
  model,
  modelReceived,
  status,
  focusedPaneId,
  windowFocused: () => windowFocused() && !editorOpen(),
  settings,
  tabGroups: readDefaultTabGroups,
  managedHosts: () => managedSSHHosts(),
  onPaneEvent,
  titleProvider: () => titleProvider(),
  onMarkSeen: acknowledgeSource,
  onJumpToPane: (id, _where, source) => showActivityPane(id, source),
  storage: Storage,
});

let appInboxStarted = false;

/** Starts the app-wide inbox lifecycle tracker (idempotent). Call once inside
 * the app root (`App.tsx`); `InboxSidebar` also safely ensures it is started. */
export function startInbox(): void {
  if (appInboxStarted) return;
  appInboxStarted = true;
  const stop = defaultInboxStore.start();
  cleanup(() => {
    stop();
    appInboxStarted = false;
  });
}

export const inboxOpen: Accessor<boolean> = defaultInboxStore.open;
export const inboxFocusRequest: Accessor<number> = defaultInboxStore.focusRequest;
export const inboxFilter: Accessor<string> = defaultInboxStore.filter;
export const inboxGroupBy: Accessor<InboxGrouping> = defaultInboxStore.groupBy;
export const inboxSortBy: Accessor<InboxSortBy> = defaultInboxStore.sortBy;
export const inboxSections: Accessor<InboxSection[]> = defaultInboxStore.sections;
export const inboxAllSections: Accessor<InboxSection[]> = defaultInboxStore.allSections;
export const inboxItems: Accessor<InboxItem[]> = defaultInboxStore.items;
export const inboxAttentionCount: Accessor<number> = defaultInboxStore.attentionCount;
export const inboxUnreadCount: Accessor<number> = defaultInboxStore.unreadCount;
export const inboxDoneCount: Accessor<number> = defaultInboxStore.doneCount;

export function setInboxOpen(open: boolean): void {
  defaultInboxStore.setOpen(open);
}

export function openInbox(): void {
  defaultInboxStore.openInbox();
}

export function closeInbox(): void {
  defaultInboxStore.closeInbox();
}

export function toggleInbox(): void {
  defaultInboxStore.toggle();
}

export function setInboxFilter(query: string): void {
  defaultInboxStore.setFilter(query);
}

export function setInboxGroupBy(groupBy: InboxGroupBy | InboxGrouping): void {
  defaultInboxStore.setGroupBy(groupBy);
}

export function setInboxSortBy(sortBy: InboxSortBy): void {
  defaultInboxStore.setSortBy(sortBy);
}

export function toggleInboxSortBy(): void {
  defaultInboxStore.toggleSortBy();
}

export function markInboxRead(paneId: number): void {
  defaultInboxStore.markRead(paneId);
}

export function markInboxTabRead(tabId: number): void {
  defaultInboxStore.markTabRead(tabId);
}

export function dismissInboxItem(paneId: number): void {
  defaultInboxStore.dismiss(paneId);
}

export function dismissInboxTab(tabId: number): void {
  defaultInboxStore.dismissTab(tabId);
}

export function clearDoneInbox(): void {
  defaultInboxStore.clearDone();
}

export function jumpToInboxPane(paneId: number): void {
  defaultInboxStore.jumpTo(paneId);
}

export function jumpToInboxTab(tabId: number): void {
  defaultInboxStore.jumpToTab(tabId);
}

/** True when Activity / Inbox (`⌘.` / `[👁]`) belongs inside the Left/Right
 * Sidebar rather than the floating toolbar `ActivityPopover`. */
export function usesSidebarInbox(): boolean {
  const s = settings();
  if (s.toolbarLayout !== "left" && s.toolbarLayout !== "right") return false;
  if (sidebarOpen() || sidebarRoom()) return true;
  return s.paneStyle === "compact" || s.toolbarBehavior === "hidden";
}

/** True when whichever Activity surface applies to the current layout is open. */
export function activityOpen(): boolean {
  return usesSidebarInbox() ? inboxOpen() : overlay()?.kind === "activity";
}

/** Toggles Rex-style Left Sidebar Inbox in sidebar mode, or falls back to
 * the floating toolbar `ActivityPopover` when tabs live above/below panes. */
export function toggleActivity(): void {
  if (usesSidebarInbox()) {
    if (overlay()?.kind === "activity") cancelOverlay();
    else if (overlay() != null) closeOverlay();
    if (!sidebarOpen()) {
      setSidebarVisible(true);
      openInbox();
    } else {
      toggleInbox();
    }
    return;
  }
  if (overlay()?.kind === "activity") cancelOverlay();
  else overlay.set({ kind: "activity" });
}

/** Opens the layout-appropriate Activity / Inbox surface (never closes it). */
export function openActivity(): void {
  if (usesSidebarInbox()) {
    if (overlay() != null) closeOverlay();
    if (!sidebarOpen()) setSidebarVisible(true);
    openInbox();
    return;
  }
  overlay.set({ kind: "activity" });
}
