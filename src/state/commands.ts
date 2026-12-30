// Every action Rex offers, by Rex's names and groups (Settings ▸ Shortcuts
// and the Command Palette list them from here). Defaults follow Rex on
// macOS (⌘); elsewhere ⌘ becomes Ctrl+Shift, as terminals do, so Ctrl
// with a letter (Ctrl+K, Ctrl+D, Ctrl+R) always reaches the program.

import { computed, platform, untracked } from "nsh";
import { Clipboard, keymap } from "nsh";
import { inPaneView } from "../extensions/pane";
import { panels, toggleInspectorCommand } from "../extensions/builtins";
import { extensionCommands, reactiveArray, reactiveMap } from "../extensions/registry";
import { focusedWindow, Window } from "nsh/desktop";
import * as A from "../nex/actions";
import { canMoveToSession, currentSession, currentSessionId, currentTab, focusedPaneId, focusedPaneTarget, paneInfo, sessions, tabOfPane } from "../nex/client";
import { layoutPanes } from "../nex/types";
import { closeInbox, inboxOpen, openActivity, toggleActivity } from "./inbox";
import { bottomPanelFocused, closeOverlay, diagnosticsOpen, editorOpen, find, hoveredPane, mainWindow, openPalette, overlay, openSettings, terminalHasKeyboard, terminalRef } from "./ui";
import { DEFAULT_FONT_SIZE, setSetting, settings, type SuperKey } from "./settings";
import { showToast } from "./toasts";
import { appVersion, canInstallUpdate, checkForUpdates, installUpdate } from "./updates";
import { requestClosePane, requestCloseSession, requestCloseTab } from "./closing";
import { shellChoices } from "./shell";
import { goToGroupTab } from "./keymap";
import { setSidebarVisible, sidebarOpen, toggleSidebar } from "../workspace/Sidebar";
import { pluginActions, pluginState, reloadPlugins, runPluginAction } from "./plugins";

export type CommandGroup = "Window" | "App" | "Session" | "Tab" | "Pane" | "Find" | "View" | "Edit" | "Plugins";

export interface Command {
  id: string;
  title: string;
  group: CommandGroup;
  /** Default keystrokes on macOS and elsewhere (several allowed). */
  mac?: string[];
  other?: string[];
  /** Windows' own, in place of `other`'s. */
  windows?: string[];
  /** Number keys for panel commands follow the visible Inspector order. */
  inspectorPanel?: boolean;
  /** Also offered in the focused terminal's menu when there is a selection. */
  terminalSelection?: boolean;
  /** Shown in the Command Palette. */
  palette?: boolean;
  /** Opens a palette page of its own (a chevron in the list). */
  page?: boolean;
  /** Extra words the palette matches. */
  keywords?: string;
  /** A disabled built-in also releases the key for other bindings. */
  available?: () => boolean;
  enabled?: () => boolean;
  /** The edit role its key and menu item perform instead while no terminal
   * has the keyboard, so the focused text field gets them. */
  editRole?: "copy" | "paste" | "selectAll";
  run: () => void;
}

const isMac = () => platform.os === "macos";
const pane = () => focusedPaneId();
/** The pane Split Best Fit splits and Paste pastes into: the one under the
 * pointer (Omarchy's Super+Enter opens where you point), else the focused
 * one. */
const pointedPane = () => {
  const h = hoveredPane();
  return h != null && tabOfPane(h)?.tab.id === currentTab()?.id ? h : pane();
};
const hasPane = () => pane() != null;
const hasTerminal = () => hasPane() && !inPaneView();
/** The app's other window in front (Settings, Diagnostics), if one is:
 * Close and Close Pane close it, as Cmd+W closes the key window, rather
 * than the pane behind it. */
const frontSecondary = () => {
  const front = focusedWindow();
  const main = mainWindow();
  return front != null && main != null && front.id !== main.id ? front : null;
};
const canClose = () => frontSecondary() != null || hasPane();
function closeFront() {
  const win = frontSecondary();
  if (win) win.close();
  else if (pane() != null) requestClosePane(pane()!);
}
/** The focused pane floats above its tab. */
const floating = () => {
  const t = currentTab();
  return !!t && (t.floats ?? []).some((f) => f.pane === t.focused);
};
/** Docks the focused floating pane beside the tab's first tiled pane. */
function dockFront() {
  const t = currentTab();
  if (t && floating()) A.dockPane(t.focused, layoutPanes(t.layout)[0], "Right");
}
const multiPane = () => {
  const t = currentTab();
  return !!t && layoutPanes(t.layout).length > 1;
};

async function copySelection() {
  const t = terminalRef(pane());
  if (!t) return;
  const text = await t.selection();
  if (text) await Clipboard.writeText(text);
}

/** Paste (Nex's key for it): the paths of files copied in Finder or
 * Explorer, else the clipboard's text; with neither (an image), the key a
 * program reads the clipboard itself on: that is how Claude Code and the
 * like paste images. Ctrl+V, but Alt+V on Windows, where Ctrl+V is the
 * terminal's paste and those programs take Alt+V instead. Into the pane
 * under the pointer, else the focused one. */
async function pasteClipboard() {
  const t = terminalRef(pointedPane());
  if (!t) return;
  const files = await Clipboard.readFiles();
  if (files.length) return t.pasteFiles(files);
  const text = await Clipboard.readText();
  if (text) t.paste(text);
  else t.sendText(platform.os === "windows" ? "\x1bv" : "\x16");
}

function fontSize(delta: number | null) {
  const s = settings().fontSize;
  setSetting("fontSize", delta == null ? DEFAULT_FONT_SIZE : Math.max(6, Math.min(48, s + delta)));
}

const coreCommandsBeforeExtensions: Command[] = [
  // Window
  { id: "window.toggleFullScreen", title: "Toggle Full Screen", group: "Window", mac: ["ctrl+cmd+f"], other: ["f11"], palette: true, run: () => toggleFullScreen() },
  { id: "window.close", title: "Close", group: "Window", mac: ["cmd+w"], other: ["ctrl+shift+w"], palette: false, enabled: canClose, run: closeFront },
  // App
  { id: "app.commandPalette", title: "Command Palette...", group: "App", mac: ["cmd+shift+p"], other: ["ctrl+shift+p"], run: () => openPalette() },
  { id: "app.settings", title: "Settings...", group: "App", mac: ["cmd+,"], other: ["ctrl+,"], palette: true, run: () => openSettings() },
  { id: "app.diagnostics", title: "OMG Diagnostics", group: "App", mac: ["cmd+shift+,"], other: ["ctrl+shift+,"], palette: true, enabled: () => settings().developerMode, run: () => openDiagnostics() },
  { id: "app.onboarding", title: "Open Onboarding Session...", group: "App", palette: true, run: () => setSetting("onboarded", false) },
  { id: "app.copyVersion", title: "Copy Version Info", group: "App", palette: true, run: () => copyVersionInfo() },
  { id: "app.copyDebug", title: "Copy Debug Info", group: "App", palette: true, run: () => copyDebugInfo() },
  { id: "app.checkForUpdates", title: "Check for Updates...", group: "App", palette: true, keywords: "update upgrade version", run: () => void checkForUpdates() },
  { id: "app.installUpdate", title: "Install Update and Relaunch", group: "App", mac: ["cmd+shift+u"], palette: true, enabled: () => canInstallUpdate(), run: () => void installUpdate() },
  { id: "app.dismissNotice", title: "Dismiss Notice", group: "App", mac: ["cmd+shift+."], palette: false, run: () => dismissNotices() },
  { id: "app.defaultShell", title: "Choose Default Shell...", group: "App", palette: true, page: true, keywords: "powershell pwsh nushell nu cmd wsl linux", enabled: () => shellChoices().length > 0, run: () => openPalette({ kind: "defaultShell" }) },
  { id: "app.forwardPort", title: "Forward SSH Port...", group: "App", palette: true, keywords: "ports localhost tunnel manage local",
    enabled: () => { const target = focusedPaneTarget(); return target != null && target.location !== "Local"; },
    run: () => openSettings("remote-hosts") },
  { id: "app.changeShortcut", title: "Change Shortcut...", group: "App", palette: true, run: () => openSettings("shortcuts") },
  { id: "app.reloadPlugins", title: "Reload Plugins", group: "App", palette: true, keywords: "rex lua init.lua", run: () => reloadPlugins() },
  // Session
  { id: "session.new", title: "New Session", group: "Session", mac: ["cmd+shift+n"], other: ["ctrl+shift+n"], palette: true, run: () => { if (inboxOpen()) closeInbox(); return A.newSession(); } },
  { id: "session.change", title: "Change Session...", group: "Session", mac: ["cmd+k"], other: ["ctrl+shift+k"], palette: true, page: true, keywords: "switch", run: () => overlay.set({ kind: "switcher" }) },
  { id: "session.next", title: "Next Session", group: "Session", other: ["ctrl+alt+pagedown"], palette: true, enabled: () => sessions().length > 1, run: () => currentSessionId.set(A.adjacentSession(1)) },
  { id: "session.previous", title: "Previous Session", group: "Session", other: ["ctrl+alt+pageup"], palette: true, enabled: () => sessions().length > 1, run: () => currentSessionId.set(A.adjacentSession(-1)) },
  { id: "session.rename", title: "Rename Session", group: "Session", palette: true, page: true, enabled: () => !!currentSession(), run: () => openPalette({ kind: "renameSession", session: currentSession()!.id }) },
  { id: "session.close", title: "Close Session", group: "Session", palette: true, enabled: () => !!currentSession(), run: () => requestCloseSession(currentSession()!.id) },
  // Tab
  { id: "tab.omgSSH", title: "Connect via OMG SSH...", group: "Tab", palette: true, page: true,
    keywords: "omgd remote host", enabled: () => (platform.os === "macos" || platform.os === "linux") && !!currentSession(),
    run: () => openPalette({ kind: "omgSSH", session: currentSession()!.id }) },
  { id: "tab.new", title: "New Tab", group: "Tab", mac: ["cmd+t"], other: ["ctrl+shift+t"], palette: true, run: () => { if (inboxOpen()) closeInbox(); return A.newTab(); } },
  { id: "tab.close", title: "Close Tab", group: "Tab", mac: ["cmd+alt+w"], other: ["ctrl+alt+shift+w"], palette: true, enabled: () => !!currentTab(), run: () => requestCloseTab(currentTab()!.id) },
  { id: "tab.newWithShell", title: "New Tab with Shell...", group: "Tab", palette: true, page: true, keywords: "powershell pwsh nushell nu cmd wsl linux profile", enabled: () => shellChoices().length > 0, run: () => openPalette({ kind: "newTabShell" }) },
  { id: "tab.closeOthers", title: "Close Other Tabs", group: "Tab", palette: true, enabled: () => (currentSession()?.tabs.length ?? 0) > 1, run: () => closeOtherTabs() },
  { id: "tab.rename", title: "Rename Tab", group: "Tab", palette: true, page: true, enabled: () => !!currentTab(), run: () => openPalette({ kind: "renameTab", tab: currentTab()!.id }) },
  { id: "tab.next", title: "Show Next Tab", group: "Tab", mac: ["cmd+shift+]", "ctrl+tab"], other: ["ctrl+tab", "ctrl+shift+]"], palette: true, run: () => A.adjacentTab(1) },
  { id: "tab.previous", title: "Show Previous Tab", group: "Tab", mac: ["cmd+shift+[", "ctrl+shift+tab"], other: ["ctrl+shift+tab", "ctrl+shift+["], palette: true, run: () => A.adjacentTab(-1) },
  { id: "tab.moveBackward", title: "Move Tab Backward", group: "Tab", mac: ["ctrl+shift+pageup"], other: ["ctrl+shift+pageup"], palette: true, run: () => A.moveCurrentTab(-1) },
  { id: "tab.moveForward", title: "Move Tab Forward", group: "Tab", mac: ["ctrl+shift+pagedown"], other: ["ctrl+shift+pagedown"], palette: true, run: () => A.moveCurrentTab(1) },
  { id: "tab.toSession", title: "Move Tab to Session...", group: "Tab", palette: true, page: true, enabled: () => !!currentTab() && sessions().length > 1 && canMoveToSession(), run: () => openPalette({ kind: "moveToSession", tab: currentTab()!.id }) },
  { id: "tab.toPreviousSession", title: "Move Tab to Previous Session", group: "Tab", palette: true, enabled: () => !!currentTab() && sessions().length > 1 && canMoveToSession(), run: () => A.moveCurrentTabToAdjacentSession(-1) },
  { id: "tab.toNextSession", title: "Move Tab to Next Session", group: "Tab", palette: true, enabled: () => !!currentTab() && sessions().length > 1 && canMoveToSession(), run: () => A.moveCurrentTabToAdjacentSession(1) },
  { id: "tab.mute", title: "Mute Tab", group: "Tab", palette: true, enabled: () => !!currentTab(), run: () => A.muteTab(currentTab()!.id, !currentTab()!.muted) },
  ...Array.from({ length: 9 }, (_, i): Command => ({
    id: `tab.goTo${i + 1}`,
    title: i === 8 ? "Go to Last Tab" : `Go to Tab ${i + 1}`,
    group: "Tab",
    mac: [`cmd+${i + 1}`],
    other: [`ctrl+alt+${i + 1}`],
    palette: false,
    run: () => void goToGroupTab(i === 8 ? -1 : i),
  })),
  // Pane
  { id: "pane.splitLeft", title: "Split Pane Left", group: "Pane", mac: ["cmd+shift+left"], palette: true, enabled: hasPane, keywords: "split left", run: () => A.split(pane()!, "Left") },
  { id: "pane.splitRight", title: "Split Pane Right", group: "Pane", mac: ["cmd+shift+right", "cmd+d"], other: ["ctrl+shift+d"], palette: true, enabled: hasPane, keywords: "split right", run: () => A.split(pane()!, "Right") },
  { id: "pane.splitUp", title: "Split Pane Up", group: "Pane", mac: ["cmd+shift+up"], palette: true, enabled: hasPane, keywords: "split up", run: () => A.split(pane()!, "Up") },
  { id: "pane.splitDown", title: "Split Pane Down", group: "Pane", mac: ["cmd+shift+down", "cmd+shift+d"], other: ["ctrl+shift+e"], palette: true, enabled: hasPane, keywords: "split down", run: () => A.split(pane()!, "Down") },
  { id: "pane.retrySSH", title: "Retry SSH Connection", group: "Pane", palette: true,
    enabled: () => ["Attention", "Reconnecting"].includes(paneInfo(pane())?.context.state ?? ""),
    keywords: "remote reconnect omgd", run: () => A.retrySsh(pane()!) },
  { id: "pane.splitLocal", title: "Split with Local Shell", group: "Pane", palette: true,
    enabled: () => hasPane() && !floating() && paneInfo(pane())?.context.location !== "Local",
    keywords: "ssh remote local pane", run: () => A.splitLocal(pane()!) },
  { id: "pane.splitBestFit", title: "Split Pane Best Fit", group: "Pane", mac: ["cmd+enter"], other: ["ctrl+shift+enter"], palette: true, enabled: hasPane, run: () => A.split(pointedPane()!, "Auto") },
  { id: "pane.focusLeft", title: "Focus Pane Left", group: "Pane", mac: ["cmd+alt+left"], other: ["ctrl+alt+left"], palette: true, enabled: multiPane, run: () => A.focusDirection(pane()!, "Left") },
  { id: "pane.focusRight", title: "Focus Pane Right", group: "Pane", mac: ["cmd+alt+right"], other: ["ctrl+alt+right"], palette: true, enabled: multiPane, run: () => A.focusDirection(pane()!, "Right") },
  { id: "pane.focusUp", title: "Focus Pane Up", group: "Pane", mac: ["cmd+alt+up"], other: ["ctrl+alt+up"], palette: true, enabled: multiPane, run: () => A.focusDirection(pane()!, "Up") },
  { id: "pane.focusDown", title: "Focus Pane Down", group: "Pane", mac: ["cmd+alt+down"], other: ["ctrl+alt+down"], palette: true, enabled: multiPane, run: () => A.focusDirection(pane()!, "Down") },
  { id: "pane.focusNext", title: "Focus Next Pane", group: "Pane", mac: ["cmd+]"], other: ["ctrl+alt+]"], palette: true, enabled: multiPane, run: () => A.cyclePane(1) },
  { id: "pane.focusPrevious", title: "Focus Previous Pane", group: "Pane", mac: ["cmd+["], other: ["ctrl+alt+["], palette: true, enabled: multiPane, run: () => A.cyclePane(-1) },
  { id: "pane.moveLeft", title: "Move Pane Left", group: "Pane", mac: ["cmd+alt+shift+left"], other: ["ctrl+alt+shift+left"], palette: true, enabled: multiPane, run: () => A.swapDirection(pane()!, "Left") },
  { id: "pane.moveRight", title: "Move Pane Right", group: "Pane", mac: ["cmd+alt+shift+right"], other: ["ctrl+alt+shift+right"], palette: true, enabled: multiPane, run: () => A.swapDirection(pane()!, "Right") },
  { id: "pane.moveUp", title: "Move Pane Up", group: "Pane", mac: ["cmd+alt+shift+up"], other: ["ctrl+alt+shift+up"], palette: true, enabled: multiPane, run: () => A.swapDirection(pane()!, "Up") },
  { id: "pane.moveDown", title: "Move Pane Down", group: "Pane", mac: ["cmd+alt+shift+down"], other: ["ctrl+alt+shift+down"], palette: true, enabled: multiPane, run: () => A.swapDirection(pane()!, "Down") },
  { id: "pane.zoom", title: "Zoom Pane", group: "Pane", mac: ["cmd+shift+enter"], other: ["ctrl+shift+z"], palette: true, enabled: multiPane, run: () => A.zoom(pane()!) },
  { id: "pane.float", title: "Float Pane", group: "Pane", palette: true, enabled: () => multiPane() && !floating(), run: () => A.floatPane(pane()!) },
  { id: "pane.dock", title: "Dock Pane", group: "Pane", palette: true, enabled: floating, run: () => dockFront() },
  { id: "pane.close", title: "Close Pane", group: "Pane", mac: ["cmd+w"], other: ["ctrl+shift+w"], palette: true, enabled: canClose, run: closeFront },
  { id: "pane.closeOthers", title: "Close Other Panes", group: "Pane", palette: true, enabled: multiPane, run: () => closeOtherPanes() },
  { id: "pane.shrinkWidth", title: "Shrink Pane Width", group: "Pane", palette: true, enabled: multiPane, run: () => A.resizePane(pane()!, "Right", -0.05) },
  { id: "pane.growWidth", title: "Grow Pane Width", group: "Pane", palette: true, enabled: multiPane, run: () => A.resizePane(pane()!, "Right", 0.05) },
  { id: "pane.shrinkHeight", title: "Shrink Pane Height", group: "Pane", palette: true, enabled: multiPane, run: () => A.resizePane(pane()!, "Down", -0.05) },
  { id: "pane.growHeight", title: "Grow Pane Height", group: "Pane", palette: true, enabled: multiPane, run: () => A.resizePane(pane()!, "Down", 0.05) },
  ...Array.from({ length: 9 }, (_, i): Command => ({
    id: `pane.toTab${i + 1}`,
    title: `Move Pane to Tab ${i + 1}`,
    group: "Pane",
    palette: false,
    enabled: hasPane,
    run: () => {
      const tabs = currentSession()?.tabs ?? [];
      const target = tabs[i];
      if (target && target.id === currentTab()?.id) return;
      A.movePaneToTab(pane()!, target ? target.id : null);
    },
  })),
  { id: "pane.balance", title: "Balance Splits", group: "Pane", palette: true, enabled: multiPane, run: () => A.balance(currentTab()!.id) },
  { id: "pane.toNewTab", title: "Move Pane to New Tab", group: "Pane", palette: true, enabled: multiPane, run: () => A.movePaneToTab(pane()!, null) },
  { id: "pane.toTab", title: "Move Pane to Tab...", group: "Pane", palette: true, page: true, enabled: () => hasPane() && (currentSession()?.tabs.length ?? 0) > 1, run: () => openPalette({ kind: "moveToTab", pane: pane()! }) },
  { id: "pane.goToDirectory", title: "Go to Directory...", group: "Pane", mac: ["cmd+shift+g"], other: ["ctrl+shift+g"], palette: true, page: true, enabled: hasTerminal, run: () => openPalette({ kind: "goToDirectory", pane: pane()!, insert: false }) },
  { id: "pane.insertPath", title: "Insert Path...", group: "Pane", mac: ["ctrl+cmd+i"], other: ["ctrl+shift+i"], palette: true, page: true, enabled: hasTerminal, run: () => openPalette({ kind: "goToDirectory", pane: pane()!, insert: true }) },
  { id: "pane.viewActivity", title: "View Activity...", group: "Pane", palette: true, run: openActivity },
  { id: "pane.copyId", title: "Copy Pane ID", group: "Pane", palette: true, enabled: hasPane, run: () => Clipboard.writeText(String(pane())) },
  { id: "pane.rename", title: "Rename Pane", group: "Pane", palette: true, page: true, enabled: hasPane, run: () => openPalette({ kind: "renamePane", pane: pane()! }) },
  { id: "pane.copy", title: "Copy from Pane", group: "Edit", mac: ["cmd+c"], other: ["ctrl+shift+c"], palette: true, enabled: hasTerminal, editRole: "copy", run: () => copySelection() },
  { id: "pane.paste", title: "Paste into Pane", group: "Edit", mac: ["cmd+v"], other: ["ctrl+shift+v", "shift+insert"], windows: ["ctrl+v", "ctrl+shift+v", "shift+insert"], palette: true, enabled: hasTerminal, editRole: "paste", run: () => pasteClipboard() },
  { id: "pane.selectAll", title: "Select All in Pane", group: "Edit", mac: ["cmd+a"], other: ["ctrl+shift+a"], palette: true, enabled: hasTerminal, editRole: "selectAll", run: () => terminalRef(pane())?.selectAll() },
  { id: "pane.previousPrompt", title: "Jump to Previous Prompt", group: "Pane", mac: ["cmd+up"], other: ["ctrl+shift+up"], palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollToPrompt(true) },
  { id: "pane.nextPrompt", title: "Jump to Next Prompt", group: "Pane", mac: ["cmd+down"], other: ["ctrl+shift+down"], palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollToPrompt(false) },
  { id: "pane.pageUp", title: "Scroll Page Up", group: "Pane", palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollPage(true) },
  { id: "pane.pageDown", title: "Scroll Page Down", group: "Pane", palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollPage(false) },
  { id: "pane.scrollTop", title: "Scroll to Top", group: "Pane", mac: ["cmd+home"], other: ["ctrl+shift+home"], palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollToTop() },
  { id: "pane.scrollBottom", title: "Scroll to Bottom", group: "Pane", mac: ["cmd+end"], other: ["ctrl+shift+end"], palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.scrollToBottom() },
  { id: "pane.clear", title: "Clear Terminal", group: "Pane", palette: true, enabled: hasTerminal, run: () => A.clearScrollback(pane()!, true) },
  { id: "pane.reset", title: "Reset Terminal", group: "Pane", palette: true, enabled: hasTerminal, run: () => terminalRef(pane())?.sendText("\x1bc") },
  // Find
  { id: "find.find", title: "Find...", group: "Find", mac: ["cmd+f"], other: ["ctrl+shift+f"], palette: true, enabled: hasTerminal, run: () => openFind() },
  { id: "find.next", title: "Find Next", group: "Find", mac: ["cmd+g"], other: ["f3"], palette: true, enabled: () => !!find(), run: () => findStep(false) },
  { id: "find.previous", title: "Find Previous", group: "Find", mac: ["cmd+shift+g"], other: ["shift+f3"], palette: true, enabled: () => !!find(), run: () => findStep(true) },
  // View
  { id: "view.fontBigger", title: "Increase Font Size", group: "View", mac: ["cmd+=", "cmd+shift+="], other: ["ctrl+=", "ctrl+shift+="], palette: true, run: () => fontSize(1) },
  { id: "view.fontSmaller", title: "Decrease Font Size", group: "View", mac: ["cmd+-"], other: ["ctrl+-"], palette: true, run: () => fontSize(-1) },
  { id: "view.fontReset", title: "Reset Font Size", group: "View", mac: ["cmd+0"], other: ["ctrl+0"], palette: true, run: () => fontSize(null) },
];

const coreCommandsAfterExtensions: Command[] = [
  { id: "view.toggleSidebar", title: "Toggle Sidebar", group: "View", mac: ["cmd+/"], other: ["ctrl+shift+/"], palette: true, run: () => toggleSidebar() },
  { id: "view.toggleActivity", title: "Toggle Activity", group: "View", mac: ["cmd+."], other: ["ctrl+shift+."], palette: true, run: toggleActivity },
  { id: "view.toggleToolbarLayout", title: "Toggle Toolbar Layout", group: "View", mac: ["cmd+shift+s"], palette: true, run: () => toggleToolbarLayout() },
  { id: "view.changeTheme", title: "Change Theme...", group: "View", palette: true, page: true, run: () => openPalette({ kind: "theme" }) },
  { id: "view.tabIcons", title: "Tab Icon Settings...", group: "View", palette: true, keywords: "agent logos theme omg classic pane layout stacked split", run: () => openSettings("tabs") },
  { id: "view.toggleInterfaceStyle", title: "Toggle Interface Style", group: "View", palette: true, keywords: "glass classic liquid", run: () => setSetting("interfaceStyle", settings().interfaceStyle === "glass" ? "classic" : "glass") },
  { id: "view.switchAppearance", title: "Switch Appearance Mode", group: "View", palette: true, run: () => setSetting("colorScheme", settings().colorScheme === "dark" ? "light" : settings().colorScheme === "light" ? "auto" : "dark") },
  { id: "view.toggleFps", title: "Toggle FPS Monitor", group: "View", palette: true, keywords: "fps performance frame rate", run: () => setSetting("showFps", !settings().showFps) },
];

/** Reactive command table combining core commands with live extension commands. */
export const allCommands = computed<Command[]>(() => [
  ...coreCommandsBeforeExtensions,
  toggleInspectorCommand,
  ...extensionCommands(),
  ...coreCommandsAfterExtensions,
]);

export const allCommandsById = computed<Map<string, Command>>(
  () => new Map(allCommands().map((c) => [c.id, c])),
);

export function commandById(id: string): Command | undefined {
  return allCommandsById().get(id);
}

export const commands: Command[] = reactiveArray(allCommands);

export { openSettings };

export function openDiagnostics() {
  closeOverlay();
  const win = untracked(() => Window.get("diagnostics"));
  if (win) {
    win.focus();
    return;
  }
  diagnosticsOpen.set(true);
}

export function openFind() {
  // A preview has its own Find. Never start a second hidden terminal search.
  if (editorOpen()) return;
  const p = pane();
  if (p == null) return;
  const f = find();
  find.set(f?.pane === p
    ? { ...f, focusRequest: f.focusRequest + 1 }
    : { pane: p, query: "", regex: false, count: 0, current: -1, focusRequest: 0 });
}

function findStep(backwards: boolean) {
  const f = find();
  if (!f) return;
  terminalRef(f.pane)?.findNext(backwards);
}

async function closeOtherTabs() {
  const s = currentSession();
  const t = currentTab();
  if (!s || !t) return;
  for (const other of s.tabs) if (other.id !== t.id) await A.closeTab(other.id);
}

async function closeOtherPanes() {
  const t = currentTab();
  if (!t) return;
  for (const p of layoutPanes(t.layout)) if (p !== t.focused) await A.closePane(p);
}

let fullScreenToggle: (() => void) | null = null;
export function setFullScreenToggle(f: () => void) {
  fullScreenToggle = f;
}
function toggleFullScreen() {
  fullScreenToggle?.();
}

let noticeDismiss: (() => void) | null = null;
export function setNoticeDismiss(f: () => void) {
  noticeDismiss = f;
}
function dismissNotices() {
  noticeDismiss?.();
}

import { Nex } from "nex-native";
import { status } from "../nex/client";

export function versionInfo(): string {
  return [`OMG ${appVersion()}`, "libghostty-vt 1.0.1", platform.os].join("\n");
}

async function copyVersionInfo() {
  await Clipboard.writeText(versionInfo());
  showToast({ kind: "success", title: "Version info copied" }, 2500);
}

async function copyDebugInfo() {
  const st = status();
  const info = [
    versionInfo(),
    `connection: ${st.state}${st.origin ? ` (${st.origin})` : ""}`,
    `sessions: ${sessions().length}`,
    `tabs: ${sessions().reduce((n, s) => n + s.tabs.length, 0)}`,
    `font: ${settings().fontFamily || "default"} ${settings().fontSize}pt`,
    `theme: ${settings().darkTheme} / ${settings().lightTheme}`,
  ].join("\n");
  // Names, addresses, ids and paths are left out.
  await Clipboard.writeText(info);
  showToast({ kind: "success", title: "Debug info copied" }, 2500);
}

// Saved shortcuts are aliases for named commands. Moving a panel must
// never move a user-recorded shortcut to another command.
function commandKeys(c: Command, display: boolean): string[] {
  const over = settings().shortcuts[c.id];
  if (over === null) return [];
  if (typeof over === "string") return [over];
  return keymapBindings(c, settings().keymap, settings().superKey, display);
}

function resolvedKeys(c: Command, display: boolean): string[] {
  const base = commandKeys(c, display);
  if (!c.inspectorPanel) return base;
  const slot = inspectorNumbers().find(entry => entry.id === c.id);
  if (!slot?.key || slot.conflict) return base;
  return [slot.key, ...base.filter(k => keyId(k) !== keyId(slot.key))];
}

/** Omarchy's display spelling remains Super even with a stand-in. */
export function bindingsOf(c: Command): string[] {
  return resolvedKeys(c, true);
}

export function keysOf(c: Command): string[] {
  if (c.available && !c.available()) return [];
  const keys = resolvedKeys(c, false);
  if (!bottomPanelFocused() && !inPaneView()) return keys;
  const reserved = (bottomPanelFocused() ? ["mod+enter", "mod+alt+enter"] : ["mod+enter"]).map(keyId);
  return keys.filter(key => !reserved.includes(keyId(key)));
}

/** A command's keystrokes in a keymap: Default is Rex's; Omarchy adds
 * Omarchy's keys for what it covers (windows → panes, workspaces → tabs)
 * in front of Default's, which keep working (a Super key the desktop keeps
 * for itself never reaches the app). */
/** Between the tabs above the panes and the sidebar on its side (Left
 * unless it was Right). */
function toggleToolbarLayout() {
  if (sidebarOpen()) setSetting("toolbarLayout", "above");
  else setSidebarVisible(true);
}

/** Commands whose Omarchy keys replace the defaults rather than add to them. */
const OMARCHY_ONLY = new Set(["pane.splitBestFit", "pane.splitLeft", "pane.splitRight", "pane.splitUp", "pane.splitDown"]);

export function keymapBindings(c: Command, keymap: Keymap, superKey: SuperKey = settings().superKey, display = false): string[] {
  const base = (isMac() ? c.mac : (platform.os === "windows" && c.windows) || c.other) ?? [];
  if (keymap === "omarchy" && OMARCHY[c.id]) {
    const bound = OMARCHY[c.id].map((k) => [k, withSuper(k, superKey)] as const).filter(([, b]) => b != null);
    const keys = bound.map(([, b]) => b!);
    // Shown, they say Super (the key the setting picks stands in for it).
    const shown = display ? bound.map(([k]) => k) : keys;
    // The splits take Omarchy's keys only, not the default ones as well.
    if (OMARCHY_ONLY.has(c.id)) return shown;
    return [...shown, ...base.filter((k) => !keys.includes(k))];
  }
  return base;
}

/** `keystroke` with Omarchy's Super as `superKey` says: the Super key itself,
 * or its stand-in, one modifier or two (in keymap order). `null` when the
 * stand-in swallows a modifier the keystroke already has (Super+Alt+F with
 * Super as Alt would be Super+F's Alt+F): that key is left unbound. */
export function withSuper(keystroke: string, superKey: SuperKey): string | null {
  if (superKey === "super" || !/(^|\+)super\+/.test(keystroke)) return keystroke;
  const parts = keystroke.split("+");
  const key = parts.pop()!;
  const standIn = superKey.split("+");
  if (parts.some((m) => standIn.includes(m))) return null;
  const mods = new Set(parts.flatMap((m) => (m === "super" ? standIn : [m])));
  const order = ["ctrl", "alt", "shift", "super"];
  return [...order.filter((m) => mods.has(m)), key].join("+");
}

export type Keymap = "default" | "omarchy";

export const KEYMAPS: { id: Keymap; name: string }[] = [
  { id: "default", name: "Default" },
  { id: "omarchy", name: "Omarchy" },
];

/** What Omarchy's Super can be, as this platform names its keys. */
export const SUPER_KEYS: { value: SuperKey; label: string }[] = [
  { value: "super", label: isMac() ? "Command" : platform.os === "windows" ? "Windows key" : "Super" },
  { value: "alt", label: isMac() ? "Option" : "Alt" },
  { value: "ctrl", label: isMac() ? "Control" : "Ctrl" },
  { value: "shift", label: "Shift" },
  { value: "ctrl+shift", label: isMac() ? "Control+Shift" : "Ctrl+Shift" },
];

/** Omarchy's keys mapped to panes and tabs: a pane is a window, a tab a
 * workspace (omacom/omarchy: default/hypr/bindings/tiling-v2.conf,
 * clipboard.conf, utilities.conf; config/hypr/bindings.conf). A split
 * starts in the focused pane's directory, as Omarchy's Super+Enter opens a
 * terminal in the focused one's. */
export const OMARCHY: Record<string, string[]> = {
  // Windows → panes.
  // Splitting is Super+Enter alone (it alternates with the parent split):
  // the directional splits keep no keys, and Best Fit none of its own.
  "pane.splitBestFit": ["super+enter"],
  "pane.splitLeft": [],
  "pane.splitRight": [],
  "pane.splitUp": [],
  "pane.splitDown": [],
  // New session and new tab; Settings.
  "session.new": ["super+n"],
  "tab.new": ["super+t"],
  "app.settings": ["super+,"],
  "pane.close": ["super+w", "super+q"],
  "pane.focusLeft": ["super+left"],
  "pane.focusRight": ["super+right"],
  "pane.focusUp": ["super+up"],
  "pane.focusDown": ["super+down"],
  "pane.moveLeft": ["super+shift+left"],
  "pane.moveRight": ["super+shift+right"],
  "pane.moveUp": ["super+shift+up"],
  "pane.moveDown": ["super+shift+down"],
  // Super+Alt+F, full width in the workspace → the pane zoomed in its tab.
  // Omarchy's pop-out: the pane floats over the tab, focused; again, it's back.
  "pane.zoom": ["super+o", "super+alt+f"],
  "pane.shrinkWidth": ["super+-"],
  "pane.growWidth": ["super+="],
  "pane.shrinkHeight": ["super+shift+-"],
  "pane.growHeight": ["super+shift+="],
  // Cycle the workspace's layout (Super+L) → balance the splits.
  "pane.balance": ["super+l"],
  // Super+F is Omarchy's full screen, which Hyprland keeps for itself; in
  // the app it's Find, as Cmd+F is everywhere on macOS. Full screen keeps
  // its Default keys.
  "find.find": ["super+f"],
  // Workspaces → tabs: 1–9, and 0 (workspace 10) for the last.
  "tab.next": ["super+tab"],
  "tab.previous": ["super+shift+tab"],
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`tab.goTo${i + 1}`, i === 8 ? ["super+9", "super+0"] : [`super+${i + 1}`]])),
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`pane.toTab${i + 1}`, [`super+shift+${i + 1}`]])),
  // Universal clipboard.
  "pane.copy": ["super+c"],
  "pane.paste": ["super+v"],
  "pane.selectAll": ["super+a"],
  // The keybindings list → Settings ▸ Shortcuts. The Command Palette keeps
  // its Default key.
  "app.changeShortcut": ["super+k"],
  // A terminal attached to tmux (Super+Alt+Enter) → change session.
  "session.change": ["super+alt+enter"],
  // The next window of the workspace → the next pane of the tab.
  "pane.focusNext": ["alt+tab"],
  "pane.focusPrevious": ["alt+shift+tab"],
};

/** Numbering is positional. Do not claim a key already owned by another
 * command (including Tab shortcuts and Omarchy's remapped Super key).
 * Skipping a busy key leaves the other panel numbers stable. */
export const inspectorNumbers = computed(() => {
  const modifier = settings().inspectorModifier;
  const entries = panels().slice(0, 9).map((ext, index) => ({
    id: ext.inspector!.command, label: ext.inspector!.label,
    key: modifier === "off" ? "" : `${modifier}+${index + 1}`,
    conflict: "",
  }));
  if (modifier === "off" || !entries.length) return entries;
  const numbered = new Map(entries.map(entry => [keyId(entry.key), entry]));
  for (const command of allCommands()) {
    if (command.available && !command.available()) continue;
    for (const key of commandKeys(command, false)) {
      if (!/\+[1-9]$/.test(key)) continue;
      const entry = numbered.get(keyId(key));
      if (!entry || command.id === entry.id || entry.conflict) continue;
      entry.conflict = command.title;
    }
  }
  return entries;
});

export const commandsById: Map<string, Command> = reactiveMap(allCommandsById);

/** Whether a command's key and menu item belong to the focused text field
 * rather than the command: an edit command while no terminal has the
 * keyboard (Cmd+V in a Settings field pastes there, not into the pane). */
export const editsField = (c: Command) => c.editRole != null && !terminalHasKeyboard();

export function runCommand(id: string) {
  const c = allCommandsById().get(id);
  if (!c) return;
  if (c.enabled && !c.enabled()) return;
  c.run();
}

/** The palette's commands, enabled ones, in Rex's palette order first. */
export const paletteOrder = [
  "session.change",
  "session.rename",
  "tab.rename",
  "session.new",
  "tab.new",
  "pane.goToDirectory",
  "tab.close",
  "session.previous",
  "session.next",
    "session.close",
];

/** Rex plugins' actions as commands: listed in the palette (under their
 * own titles, "Linear: Start an Issue"), with the keys the plugin bound. */
export const pluginCommands = computed((): Command[] => {
  const binds = pluginState()?.binds ?? [];
  return pluginActions().map((a) => {
    const keys = binds.filter((b) => b.action === a.name).map((b) => b.key);
    return {
      id: `plugin.${a.name}`,
      title: a.title,
      group: "Plugins",
      mac: keys,
      other: keys,
      palette: true,
      keywords: [a.keywords, a.category, a.plugin, a.description].filter(Boolean).join(" "),
      run: () => runPluginAction(a.name),
    };
  });
});

/** Keys plugins bound to functions or hidden actions, which no command
 * lists. */
export const pluginOnlyBinds = computed(() => {
  const listed = new Set(pluginActions().map((a) => a.name));
  return (pluginState()?.binds ?? []).filter((b) => !listed.has(b.action));
});

export const paletteCommands = computed(() => {
  const byId = allCommandsById();
  const list = allCommands();
  const first = paletteOrder.map((id) => byId.get(id)!).filter(Boolean);
  const rest = list.filter((c) => c.palette !== false && !paletteOrder.includes(c.id) && c.id !== "app.commandPalette");
  return [...first, ...rest, ...pluginCommands()].filter((c) => (!c.available || c.available()) && (!c.enabled || c.enabled()));
});

export function label(keystroke: string): string {
  try {
    // Omarchy's key is Super, whatever the keyboard prints on it.
    return keymap.label(keystroke).replace(/\bWin\b/g, "Super");
  } catch {
    return keystroke;
  }
}

/** A keystroke's identity, as the platform names it: Super+W and Cmd+W are
 * one key on a Mac. The keymap binds a key once, and the menu shows it
 * once, for the first command bound to it. */
export function keyId(keystroke: string): string {
  return label(keystroke);
}

export { paneInfo };
