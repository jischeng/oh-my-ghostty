// The application menu (macOS's menu bar): every command with a shortcut,
// under the menus people look in, with the same label, key and enabled
// state as the keymap and the Command Palette, and running the same code.
// Built from the app's state in an effect, so toggles and enabled states
// follow it.

import { effect, openUrl, platform, untracked } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import { builtinCommands, visiblePanel } from "../extensions/builtins";
import { currentTab } from "../nex/client";
import { commands, commandsById, editsField, keyId, keysOf, runCommand } from "./commands";
import { activityOpen, usesSidebarInbox } from "./inbox";
import { mainWindow, recordingShortcut } from "./ui";
import { setSetting, settings, type ColorScheme, type InterfaceStyle } from "./settings";
import { t } from "./i18n";
import { sidebarOpen } from "../workspace/Sidebar";

type Item = MenuItem | null | undefined | false;

/** Keys the menu's own items take on macOS (Quit, Hide, Hide Others,
 * Minimize, Undo, Redo, Cut, Close Window): a command bound to one
 * (Omarchy's Super+Q, as Cmd+Q) does not show it, or two items would claim
 * the key. */
const RESERVED = new Set(["cmd+q", "cmd+h", "cmd+alt+h", "cmd+m", "cmd+z", "cmd+shift+z", "cmd+x", "cmd+shift+w"].map(keyId));

/** The key each command shows: the first of its keys that it owns. A key
 * belongs to the first command bound to it, as the keymap binds them (Cmd+W
 * is Close's, not Close Pane's), compared as the platform names it (Super+W
 * is Cmd+W on a Mac). */
export function menuShortcuts(): Map<string, string> {
  const owner = new Map<string, string>();
  const shown = new Map<string, string>();
  for (const c of commands) {
    for (const k of keysOf(c)) {
      const name = keyId(k);
      if (RESERVED.has(name)) continue;
      if (!owner.has(name)) owner.set(name, c.id);
      if (owner.get(name) === c.id && !shown.has(c.id)) shown.set(c.id, k);
    }
  }
  return shown;
}

/** The application menu's items for the app's state now. */
export function appMenuItems(): Item[] {
  // Settings is recording a shortcut: the recorder takes every key, so the
  // menu's items keep none of their own (the keymap is unbound meanwhile).
  const keys = recordingShortcut() !== null ? new Map<string, string>() : menuShortcuts();

  /** A command's item: its title (or `label`), key and enabled state. */
  const cmd = (id: string, extra: { label?: string; checked?: boolean } = {}): MenuItem => {
    const c = commandsById.get(id);
    if (!c) throw new Error(`no command ${id}`);
    // A text field has the keyboard: Copy, Paste and Select All are its own.
    if (editsField(c)) return { role: c.editRole, label: extra.label ?? c.title, shortcut: keys.get(id) };
    return {
      label: extra.label ?? c.title,
      shortcut: keys.get(id),
      disabled: c.enabled ? !c.enabled() : false,
      checked: extra.checked,
      onSelect: () => runCommand(id),
    };
  };
  const sep = { type: "separator" } as const;
  const s = settings();
  const tab = currentTab();
  const tabCommands = builtinCommands.filter(c => c.group === "Tab" && c.available?.());
  const fullScreen = mainWindow()?.state()?.mode === "fullScreen";
  const choice = <T,>(value: T, current: T, label: string, set: (v: T) => void): MenuItem => ({
    label,
    checked: value === current,
    onSelect: () => set(value),
  });

  return [
    {
      label: t("menu.app"),
      submenu: [
        { role: "about", label: t("menu.about") },
        cmd("app.checkForUpdates"),
        cmd("app.installUpdate"),
        sep,
        cmd("app.settings"),
        cmd("app.defaultShell"),
        sep,
        { role: "hide", label: t("menu.hide") },
        { role: "hideOthers" },
        { role: "showAll" },
        sep,
        { role: "quit", label: t("menu.quit") },
      ],
    },
    {
      label: t("menu.file"),
      submenu: [
        cmd("session.new"),
        cmd("tab.new"),
        cmd("tab.newWithShell"),
        sep,
        cmd("pane.splitRight"),
        cmd("pane.splitDown"),
        cmd("pane.splitLeft"),
        cmd("pane.splitUp"),
        cmd("pane.splitBestFit"),
        cmd("pane.splitLocal"),
        sep,
        cmd("window.close"),
        cmd("tab.close"),
        cmd("session.close"),
      ],
    },
    {
      label: t("menu.edit"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        sep,
        { role: "cut" },
        cmd("pane.copy", { label: t("menu.copy") }),
        cmd("pane.paste", { label: t("menu.paste") }),
        cmd("pane.selectAll", { label: t("menu.selectAll") }),
        sep,
        {
          label: t("menu.find"),
          submenu: [cmd("find.find"), cmd("find.next"), cmd("find.previous")],
        },
        sep,
        cmd("pane.insertPath"),
        cmd("pane.copyId"),
      ],
    },
    {
      label: t("menu.view"),
      submenu: [
        cmd("app.commandPalette"),
        sep,
        ...builtinCommands.filter(c => c.available?.() && c.group === "View").map(c =>
          cmd(c.id, c.id === "view.toggleInspector" ? { label: visiblePanel() ? t("menu.hideRightSidebar") : t("menu.showRightSidebar") }
            : c.id === "view.toggleGit" ? { label: visiblePanel()?.id === "git" ? t("menu.hideGitInspector") : t("menu.showGitInspector") } : {})),

        cmd("view.toggleSidebar", { label: sidebarOpen() ? t("menu.hideSidebar") : t("menu.showSidebar") }),
        cmd("view.toggleToolbarLayout", { label: sidebarOpen() ? t("menu.moveTabsAbove") : t("menu.moveTabsSidebar") }),
        cmd("view.toggleActivity", {
          label: usesSidebarInbox()
            ? (activityOpen() ? t("menu.hideInbox") : t("menu.showInbox"))
            : (activityOpen() ? t("menu.hideActivity") : t("menu.showActivity")),
        }),
        sep,
        cmd("view.fontBigger"),
        cmd("view.fontSmaller"),
        cmd("view.fontReset"),
        sep,
        {
          label: t("menu.appearance"),
          submenu: (
            [
              ["auto", t("menu.appearanceSystem")],
              ["light", t("menu.appearanceLight")],
              ["dark", t("menu.appearanceDark")],
            ] as [ColorScheme, string][]
          ).map(([v, l]) => choice(v, s.colorScheme, l, (x) => setSetting("colorScheme", x))),
        },
        {
          label: t("menu.interfaceStyle"),
          submenu: (
            [
              ["glass", t("menu.styleGlass")],
              ["classic", t("menu.styleClassic")],
            ] as [InterfaceStyle, string][]
          ).map(([v, l]) => choice(v, s.interfaceStyle, l, (x) => setSetting("interfaceStyle", x))),
        },
        cmd("view.changeTheme"),
        cmd("view.changeLanguage"),
        sep,
        cmd("window.toggleFullScreen", { label: fullScreen ? t("menu.exitFullScreen") : t("menu.enterFullScreen") }),
      ],
    },
    {
      label: t("menu.session"),
      submenu: [
        cmd("session.change"),
        cmd("session.next"),
        cmd("session.previous"),
        sep,
        cmd("session.rename"),
      ],
    },
    {
      label: t("menu.tab"),
      submenu: [
        cmd("tab.next"),
        cmd("tab.previous"),
        {
          label: t("menu.goToTab"),
          submenu: Array.from({ length: 9 }, (_, i) => cmd(`tab.goTo${i + 1}`)),
        },
        sep,
        cmd("tab.moveBackward"),
        cmd("tab.moveForward"),
        ...(tabCommands.length ? [sep, ...tabCommands.map(c => cmd(c.id))] : []),
        sep,
        cmd("tab.rename"),
        cmd("tab.mute", { checked: !!tab?.muted }),
        sep,
        cmd("tab.closeOthers"),
      ],
    },
    {
      label: t("menu.pane"),
      submenu: [
        ...builtinCommands.filter(c => c.available?.() && c.group === "Pane").map(c => cmd(c.id)),
        cmd("pane.zoom", { checked: tab?.zoomed != null }),
        {
          label: t("menu.focus"),
          submenu: [
            cmd("pane.focusNext"),
            cmd("pane.focusPrevious"),
            sep,
            cmd("pane.focusLeft"),
            cmd("pane.focusRight"),
            cmd("pane.focusUp"),
            cmd("pane.focusDown"),
          ],
        },
        {
          label: t("menu.move"),
          submenu: [
            cmd("pane.moveLeft"),
            cmd("pane.moveRight"),
            cmd("pane.moveUp"),
            cmd("pane.moveDown"),
            sep,
            cmd("pane.toNewTab"),
            cmd("pane.toTab"),
            ...Array.from({ length: 9 }, (_, i) => cmd(`pane.toTab${i + 1}`)),
          ],
        },
        {
          label: t("menu.resize"),
          submenu: [
            cmd("pane.growWidth"),
            cmd("pane.shrinkWidth"),
            cmd("pane.growHeight"),
            cmd("pane.shrinkHeight"),
            sep,
            cmd("pane.balance"),
          ],
        },
        sep,
        cmd("pane.goToDirectory"),
        cmd("pane.previousPrompt"),
        cmd("pane.nextPrompt"),
        {
          label: t("menu.scroll"),
          submenu: [cmd("pane.pageUp"), cmd("pane.pageDown"), sep, cmd("pane.scrollTop"), cmd("pane.scrollBottom")],
        },
        sep,
        cmd("pane.rename"),
        cmd("pane.viewActivity"),
        sep,
        cmd("pane.clear"),
        cmd("pane.reset"),
        sep,
        cmd("pane.close"),
        cmd("pane.closeOthers"),
      ],
    },
    {
      label: t("menu.window"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        sep,
        cmd("app.dismissNotice", { label: t("menu.dismissNotices") }),
        sep,
        // Cmd+W closes the pane, as in other terminals; the window closes
        // with Cmd+Shift+W.
        { label: t("menu.closeWindow"), shortcut: keys.size ? "cmd+shift+w" : undefined, onSelect: () => Menu.perform("close") },
      ],
    },
    {
      label: t("menu.help"),
      submenu: [
        cmd("app.changeShortcut", { label: t("menu.keyboardShortcuts") }),
        cmd("app.onboarding", { label: t("menu.openOnboarding") }),
        sep,
        { label: t("menu.onGitHub"), onSelect: () => openUrl("https://github.com/jischeng/oh-my-ghostty") },
        { label: t("menu.reportIssue"), onSelect: () => openUrl("https://github.com/jischeng/oh-my-ghostty/issues/new") },
        sep,
        cmd("app.copyVersion"),
        cmd("app.copyDebug"),
        cmd("app.diagnostics"),
      ],
    },
  ];
}

/** The menu's shape, its functions left out: rebuilt only when it changes
 * (a title the program sets changes the session model, not the menu). */
const shape = (items: Item[]) => JSON.stringify(items);

/** Sets the application menu on macOS and keeps it following the app's
 * state. Elsewhere the window is frameless and shows no menu bar: the
 * commands are the keymap's, the palette's and the window's own controls. */
export function startAppMenu(): void {
  if (platform.os !== "macos") return;
  let last = "";
  effect(() => {
    const items = appMenuItems();
    const now = shape(items);
    if (now === last) return;
    last = now;
    untracked(() => {
      try {
        Menu.setApplicationMenu(items);
      } catch (e) {
        // A shortcut the menu cannot take (a hand-set one in Settings): the
        // menu still shows, without shortcuts; the keymap keeps them.
        console.warn("application menu:", e);
        Menu.setApplicationMenu(stripShortcuts(items));
      }
    });
  });
}

function stripShortcuts(items: Item[]): Item[] {
  return items.map((i) => {
    if (!i || "type" in i) return i;
    const { shortcut: _, ...rest } = i;
    return rest.submenu ? { ...rest, submenu: stripShortcuts([...rest.submenu]) } : rest;
  });
}
