// What this window shows besides the server's model: which overlay is
// open, find state, the terminal refs by pane, and focus bookkeeping.

import { computed, platform, signal, untracked } from "nsh";
import { focusedWindow, Window, type WindowRef } from "nsh/desktop";
import type { NexTerminalRef } from "nex-native";
import { settings } from "./settings";
import type { IconName } from "../ui/icons";

/** A built-in can reuse the palette's focus, search field and keyboard
 * handling without adding its page-specific state to the app shell. */
export interface PaletteItem {
  key: string;
  label: string;
  matches?: number[];
  detail?: string;
  icon?: IconName;
  chevron?: boolean;
  check?: boolean;
  trailingReturn?: boolean;
  run: () => void;
}

export type Overlay =
  | { kind: "palette"; page?: PalettePage }
  | { kind: "switcher" }
  | { kind: "activity" }
  | null;

export type PalettePage =
  | { kind: "commands" }
  | { kind: "builtin"; owner: string; placeholder: string; rows: (q: string) => PaletteItem[]; empty?: (q: string) => string }
  | { kind: "renameTab"; tab: number }
  | { kind: "renameSession"; session: number }
  | { kind: "renamePane"; pane: number }
  | { kind: "goToDirectory"; pane: number; insert: boolean }
  | { kind: "theme" }
  | { kind: "moveToTab"; pane: number }
  | { kind: "moveToSession"; tab: number }
  | { kind: "omgSSH"; session: number }
  | { kind: "newTabShell" }
  | { kind: "defaultShell" }
  | { kind: "plugin"; id: number };

export const overlay = signal<Overlay>(null);

export function openPalette(page?: PalettePage) {
  overlay.set({ kind: "palette", page });
}

export function closeOverlay() {
  overlay.set(null);
}

/** Find: open in a pane, with its query and results. */
export interface FindState {
  pane: number;
  query: string;
  regex: boolean;
  count: number;
  current: number;
}

export const find = signal<FindState | null>(null);

/** The onboarding is fading out: the panes behind it are in use again. */
export const onboardingLeaving = signal(false);

/** Built-in content that owns the main window's keyboard. */
export const bottomPanelFocused = signal(false);
export const editorOpen = signal(false);

/** Something over the panes has the keyboard: an overlay, the find bar, or
 * the onboarding covering them. The focused pane's terminal takes it back
 * when none has. */
export const panesCovered = computed(() => bottomPanelFocused() || editorOpen() || overlay() != null || find() != null || (!settings().onboarded && !onboardingLeaving()));

/** The settings window. */
export const settingsOpen = signal(false);
export const settingsPage = signal<string>("general");

export function openSettings(page?: string) {
  closeOverlay();
  const win = untracked(() => Window.get("settings"));
  if (win) {
    if (page) settingsPage.set(page);
    win.focus();
    return;
  }
  settingsPage.set(page ?? "general");
  settingsOpen.set(true);
}

/** The diagnostics window. */
export const diagnosticsOpen = signal(false);

/** Panes awaiting close confirmation. */
/** How many dialogs are open: the terminals fade behind them, so a
 * translucent dialog stays legible over busy output. */
export const dialogsOpen = signal(0);

export const confirmClose = signal<{ title: string; body: string; confirm: string; run: () => void } | null>(null);

/** Terminal refs by pane id, so commands reach the focused terminal. */
const terminals = new Map<number, NexTerminalRef>();

export function registerTerminal(pane: number, ref: NexTerminalRef) {
  terminals.set(pane, ref);
}

export function unregisterTerminal(pane: number, ref: NexTerminalRef) {
  if (terminals.get(pane) === ref) terminals.delete(pane);
}

export function terminalRef(pane: number | null | undefined): NexTerminalRef | undefined {
  return pane == null ? undefined : terminals.get(pane);
}

/** The pane under the pointer, if any: Super+Enter splits it rather than
 * the focused one. */
export const hoveredPane = signal<number | null>(null);

/** Panes with text selected. */
export const selectedPanes = signal<Record<number, boolean>>({});

/** Seen tabs: a tab's activity marks clear when it is shown. */
export const lastSeenActivity = signal<Record<number, number>>({});

/** The main window, once open. */
export const mainWindow = signal<WindowRef | null>(null);

/** Whether the main window is the active one. Read from the window rather
 * than gathered from its focus events: one that opens in the background
 * never had the focus to lose. */
export const windowFocused = computed(() => mainWindow()?.state()?.focused ?? true);

/** The pane whose terminal has the keyboard focus in the main window, or
 * `null` while a text field there (the palette's, the find bar's) has it. */
export const terminalFocused = signal<number | null>(null);

/** Whether keys typed now reach a terminal: the main window is in front and
 * one of its terminals has the focus. Otherwise the edit keys (copy, paste,
 * select all) belong to the focused text field, in Settings or the palette. */
export const terminalHasKeyboard = computed(() => {
  const front = focusedWindow();
  return !bottomPanelFocused() && !editorOpen() && terminalFocused() != null && (front == null || front.id === mainWindow()?.id);
});

/** Whether the main window is maximized (its Maximize button restores). */
export const windowMaximized = computed(() => mainWindow()?.state()?.mode === "maximized");

/** Off macOS the main window is frameless and draws its own minimize,
 * maximize and close buttons, where its layout puts them (the toolbar's
 * end, or the top-right pane's header with the sidebar open). */
export const ownWindowControls = platform.os !== "macos";

/** The command whose shortcut chip in Settings is recording, or `null`.
 * The app's shortcuts are unbound meanwhile: a bound key (every Ctrl
 * shortcut on Linux and Windows) would otherwise run its command instead
 * of reaching the recorder. */
export const recordingShortcut = signal<string | null>(null);
