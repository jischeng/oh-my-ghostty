// Active Tab Group jump indexing (⌘1..⌘9 / Ctrl+Alt+1..9) and live hold-⌘
// modifier tracking for Rex-style tab jump keycap badges.

import { computed, effect, lifecycle, platform, signal, type KeyEvent, type Modifiers } from "nsh";
import * as A from "../nex/actions";
import { currentSessionId, model, sessions } from "../nex/client";
import type { PaneInfo, SessionInfo, TabInfo } from "../nex/types";
import type { RemoteHost } from "./remoteHosts";
import { settings } from "./settings";
import { sidebarOpen } from "./sidebar";
import { managedSSHHosts, type ManagedSSHHost } from "./sshHosts";
import { confirmClose, dialogsOpen, overlay, recordingShortcut, windowFocused } from "./ui";
import { partitionSidebarHosts } from "../workspace/SidebarHosts";

export interface GroupTabEntry {
  readonly session: SessionInfo;
  readonly tab: TabInfo;
  /** 0-based index across the entire active Tab Group in display order. */
  readonly index: number;
}

/** Pure ordering matching `<SidebarHostList>` visual order when multi-host
 * sections are shown (`This Mac` local sessions first, then each remote host). */
export function orderGroupTabsForSidebar(
  allSessions: readonly SessionInfo[],
  allPanes: readonly PaneInfo[],
  managedHosts: readonly ManagedSSHHost[],
  httpHosts: readonly RemoteHost[] = [],
): GroupTabEntry[] {
  const partition = partitionSidebarHosts(allSessions, allPanes, managedHosts, httpHosts);
  const orderedSessions = partition.multiHost
    ? [...partition.localSessions, ...partition.remoteSections.flatMap((sec) => sec.sessions)]
    : allSessions;
  const entries: GroupTabEntry[] = [];
  for (const session of orderedSessions) {
    for (const tab of session.tabs) {
      entries.push({ session, tab, index: entries.length });
    }
  }
  return entries;
}

/** All visible tabs in the active Tab Group in display order across sessions.
 * Follows `<SidebarHostList>` visual host order while the sidebar is open. */
export const visibleGroupTabs = computed<GroupTabEntry[]>(() => {
  const all = sessions();
  if (sidebarOpen()) {
    return orderGroupTabsForSidebar(all, model().panes, managedSSHHosts(), settings().remoteHosts);
  }
  const entries: GroupTabEntry[] = [];
  for (const session of all) {
    for (const tab of session.tabs) {
      entries.push({ session, tab, index: entries.length });
    }
  }
  return entries;
});

/** Pure lookup for `⌘1..⌘8` (indices 0..7) and `⌘9` (-1 = last tab) over a list of tabs. */
export function resolveGroupTabIndex<T>(all: readonly T[], index: number): T | undefined {
  if (all.length === 0) return undefined;
  return index < 0 ? all[all.length - 1] : all[index];
}

/** Pure 1-based jump key digit (1..9) for a tab inside an ordered group list:
 * indices 0..7 map to 1..8, and index `length - 1` maps to 9 when `length >= 9`
 * (matching Rex's ⌘1..⌘8 + ⌘9-last convention). */
export function tabJumpDigitForList(all: readonly { tab: { id: number } }[], tabId: number): number | null {
  const idx = all.findIndex((entry) => entry.tab.id === tabId);
  if (idx < 0) return null;
  if (idx < 8) return idx + 1;
  if (all.length >= 9 && idx === all.length - 1) return 9;
  return null;
}

/** 1-based jump key digit (1..9) for `tabId` in the active Tab Group. */
export function tabJumpDigit(tabId: number): number | null {
  return tabJumpDigitForList(visibleGroupTabs(), tabId);
}

/** 1-based ordinal index of `tabId` within the active Tab Group (1..N). */
export function tabGroupOrdinal(tabId: number): number | null {
  const idx = visibleGroupTabs().findIndex((entry) => entry.tab.id === tabId);
  return idx >= 0 ? idx + 1 : null;
}

/** Jump to a tab by its display index in the active Tab Group (-1 = last tab).
 * Switches sessions automatically when the target tab belongs to another
 * session in the same active Tab Group, and never crosses into other groups. */
export async function goToGroupTab(index: number): Promise<void> {
  const entry = resolveGroupTabIndex(visibleGroupTabs(), index);
  if (!entry) return;
  currentSessionId.set(entry.session.id);
  await A.selectTab(entry.tab.id);
}

/** Whether the held modifier set should reveal Rex-style tab jump keycaps:
 * Command alone on macOS, or Ctrl (with optional Alt for Ctrl+Alt+1..9) off macOS. */
export function isJumpModifierHeld(m: Modifiers, os: string = platform.os): boolean {
  if (os === "macos") {
    return m.platform && !m.control && !m.alt && !m.shift;
  }
  return m.control && !m.shift && !m.platform;
}

/** Short keycap label for a jump digit (`⌘1` on macOS, `^1` elsewhere). */
export function tabJumpLabel(digit: number, os: string = platform.os): string {
  return os === "macos" ? `⌘${digit}` : `^${digit}`;
}

const jumpModifierHeld = signal(false);

const jumpSuppressed = computed(
  () =>
    !windowFocused() ||
    lifecycle() !== "active" ||
    overlay() != null ||
    dialogsOpen() > 0 ||
    confirmClose() != null ||
    recordingShortcut() != null,
);

/** Reactive flag: true while the jump modifier (⌘ on macOS / Ctrl elsewhere)
 * is held in the active main window with no modal overlay or shortcut recorder. */
export const tabJumpHintsVisible = computed(() => jumpModifierHeld() && !jumpSuppressed());

export function clearJumpModifiers(): void {
  if (jumpModifierHeld()) jumpModifierHeld.set(false);
}

export function syncJumpModifiers(modifiers: Modifiers | undefined): void {
  if (!modifiers) return;
  const next = !jumpSuppressed() && isJumpModifierHeld(modifiers);
  if (jumpModifierHeld() !== next) jumpModifierHeld.set(next);
}

function isPrimaryJumpKey(e: Pick<KeyEvent, "key" | "code">, os: string = platform.os): boolean {
  const { key, code } = e;
  if (os === "macos") {
    return key === "Meta" || key === "Super" || key === "OS" || key === "Command" || code === "MetaLeft" || code === "MetaRight";
  }
  return key === "Control" || code === "ControlLeft" || code === "ControlRight";
}

function modifiersForKeyEvent(e: KeyEvent, phase: "down" | "up"): Modifiers {
  const m: Modifiers = { ...e.modifiers };
  if (isPrimaryJumpKey(e)) {
    if (platform.os === "macos") m.platform = phase === "down";
    else m.control = phase === "down";
  }
  return m;
}

export function handleJumpKeyDown(e: KeyEvent): void {
  if (e.isComposing) return;
  syncJumpModifiers(modifiersForKeyEvent(e, "down"));
}

export function handleJumpKeyUp(e: KeyEvent): void {
  if (e.cancelled) {
    clearJumpModifiers();
    return;
  }
  syncJumpModifiers(modifiersForKeyEvent(e, "up"));
}

export function handleJumpMouseModifiers(e: { modifiers?: Modifiers } | null | undefined): void {
  if (e?.modifiers) syncJumpModifiers(e.modifiers);
}

/** Clears held modifier badges whenever the main window loses focus, the app
 * becomes inactive, or an overlay / dialog / shortcut recorder takes over. */
export function startJumpModifierTracking(): void {
  effect(() => {
    if (jumpSuppressed()) clearJumpModifiers();
  });
}
