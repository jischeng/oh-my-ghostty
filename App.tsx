// Nex: a client of the Nex session server, which owns sessions, their tabs,
// split layouts and terminals (`nexd`, or a server inside the app when none
// runs). Closing the window detaches; programs keep running in `nexd`.

import { InspectorHost } from "./src/inspector/Inspector";
import { inPaneView } from "./src/extensions/pane";
import { startBuiltins } from "./src/extensions/builtins";
import { startShellSync } from "./src/state/shell";
import { cleanup, computed, effect, keymap, mount, platform, setFpsEnabled, signal, untracked, View } from "nsh";
import { Nex } from "nex-native";
import { Application, titleBar, Window, type WindowRef } from "nsh/desktop";
import { currentSession, currentSessionId, modelReceived, paneInfo, reconcileSession, serverSessions, sessions, startRex, status, tabOfPane } from "./src/nex/client";
import { tabPanes } from "./src/nex/types";
import * as A from "./src/nex/actions";
import { applyAppearance } from "./src/state/appearance";
import { commands, editsField, keyId, keysOf, pluginCommands, pluginOnlyBinds, setFullScreenToggle, setNoticeDismiss } from "./src/state/commands";
import { clearJumpModifiers, handleJumpKeyDown, handleJumpKeyUp, handleJumpMouseModifiers, startJumpModifierTracking } from "./src/state/keymap";
import { cancelPromptIfLeft, runPluginAction, startPlugins } from "./src/state/plugins";
import { bottomPanelFocused, recordingShortcut, terminalHasKeyboard } from "./src/state/ui";
import { startNotifications } from "./src/state/notify";
import { startInbox } from "./src/state/inbox";
import { loadManagedSSHHosts } from "./src/state/sshHosts";
import { startUpdates } from "./src/state/updates";
import { startAgentIntegration } from "./src/state/agents";
import { startDiskAccessCheck } from "./src/state/diskAccess";
import { loadSettings, settings } from "./src/state/settings";
import { startAppIcon } from "./src/state/appIcon";
import { startAppMenu } from "./src/state/appMenu";
import { startI18n } from "./src/state/i18n";
import { demoMode, startDemo } from "./src/state/demo";
import { toasts } from "./src/state/toasts";
import { mainWindow, overlay, ownWindowControls, windowFocused } from "./src/state/ui";
import { color, duration, glassBackdrop, glassGround, glassOn, motion, size, windowMaterial } from "./src/ui";
import { markDrawerSettingsReady } from "./src/ui/sidebar-drawer";
import { Toolbar } from "./src/workspace/Toolbar";
import { EmptyState, PaneArea } from "./src/workspace/Panes";
import { barHeight, SessionSidebar, SidebarButton, sidebarOpen, sidebarRoom, sidebarSliding, sidebarResizeEnd, sidebarResizeMove, sidebarSide } from "./src/workspace/Sidebar";
import { paneDragEnd, paneDragMove } from "./src/state/paneDrag";
import { dragTabAway, dragTabLeave, dropTabAway, isDraggedTab } from "./src/state/tabDrag";
import { LiftedTab } from "./src/workspace/tabMove";


/** Where the tabs are: the sidebar on the left or right, or the bar above
 * or below the panes (a hidden sidebar's tabs go above). A value of its
 * own: the layout must not follow every setting (`settings()` is a new
 * object each time one changes), or any change would rebuild the
 * workspace, its terminals and the onboarding's step with it. */
const layoutMode = computed<"left" | "right" | "above" | "below">(() => {
  const l = settings().toolbarLayout;
  // Compact keeps a hidden sidebar's layout: the panes take the window, no
  // tab bar comes in its place (the keys switch tabs).
  if (sidebarOpen() || ((l === "left" || l === "right") && settings().paneStyle === "compact")) return sidebarSide();
  return l === "below" ? "below" : "above";
});
/** Rex's Compact panes: edge to edge, hairlines between them. */
const compactPanes = computed(() => settings().paneStyle === "compact");

const tabsBelow = computed(() => layoutMode() === "below");
const inSidebar = computed(() => layoutMode() === "left" || layoutMode() === "right");
/** Whether the tab bar above the panes has its room: not beside a sidebar,
 * and from the moment that one starts to slide out. */
const barRoom = computed(() => !inSidebar() || (!compactPanes() && !sidebarRoom()));

/** macOS: the traffic lights (14 pt buttons, 23 pt apart) centered in the
 * bar's height and as far from the window's left edge as from its top.
 * AppKit's own left inset (9 pt) only matches its 32 pt bar. */
const trafficLightsGap = computed(() => (barHeight() - 14) / 2);

/** macOS: how far the first pane's header keeps clear of the traffic
 * lights when it is the window's top left corner (Right and Below): past the
 * zoom button's right edge (2 × 23 + 14 from the first's left) and a 7 pt gap. */
const trafficLightsInset = computed(() => (platform.os === "macos" ? trafficLightsGap() + 67 : 0));

import { CommandPalette } from "./src/overlays/CommandPalette";
import { SessionSwitcher } from "./src/overlays/SessionSwitcher";
import { ActivityPopover } from "./src/overlays/ActivityPopover";
import { ConfirmClose, DiskAccessRequest, Toasts } from "./src/overlays/Notices";
import { SettingsWindow } from "./src/settings/SettingsWindow";
import { DiagnosticsWindow } from "./src/diagnostics/DiagnosticsWindow";
import { loadCustomThemes } from "./src/state/customThemes";
import { followOmarchyTheme } from "./src/state/omarchyTheme";
import { sessionTitle, tabTitle } from "./src/workspace/titles";
import { Onboarding } from "./src/onboarding/Onboarding";

function showPane(pane: number) {
  const where = tabOfPane(pane);
  if (!where) return;
  currentSessionId.set(where.session.id);
  A.selectTab(where.tab.id);
  A.focusPane(pane);
}

/** Every command's keystrokes, bound app-wide and rebound when Settings
 * changes them. */
function bindShortcuts() {
  effect(() => {
    settings().shortcuts;
    bottomPanelFocused();
    inPaneView();
    // Rex plugins' keys come after Nex's: a key Nex has stays Nex's.
    const fromPlugins = pluginCommands();
    const loose = pluginOnlyBinds();
    // Settings is recording a shortcut: the recorder takes every key.
    if (recordingShortcut() !== null) return;
    untracked(() => {
      const table: Record<string, (e: { keystroke: string }) => void> = {};
      const taken = new Set<string>();
      const edits = new Set<string>();
      for (const c of [...commands, ...fromPlugins]) {
        for (const k of keysOf(c)) {
          // The first command bound to a key performs it (Super+W and Cmd+W
          // are one key on a Mac), as the application menu shows it.
          if (table[k] || taken.has(keyId(k))) continue;
          taken.add(keyId(k));
          table[k] = () => {
            if (editsField(c) || (c.enabled && !c.enabled())) return;
            c.run();
          };
          if (c.editRole) edits.add(k);
        }
      }
      for (const b of loose) {
        if (table[b.key] || taken.has(keyId(b.key))) continue;
        taken.add(keyId(b.key));
        table[b.key] = () => runPluginAction(b.action);
      }
      const bind = (k: string) => {
        try {
          cleanup(keymap.bind(k, table[k], { when: "always", overFocused: true }));
        } catch {
          // A keystroke the platform keeps for itself is left unbound.
        }
      };
      for (const k of Object.keys(table)) if (!edits.has(k)) bind(k);
      // Copy, paste and select all are the terminal's only while one has the
      // keyboard. Otherwise they stay unbound, so the Edit menu's roles pass
      // them to the focused text field (in Settings, the palette).
      effect(() => {
        if (terminalHasKeyboard()) untracked(() => edits.forEach(bind));
      });
      // Windows' shell takes most Win+key combinations before the window
      // sees them: the app takes its Super shortcuts (Omarchy's) with a
      // keyboard hook while one of its windows is in front. Win+Space stays
      // the system's: it switches the input method. On Linux, Omarchy's
      // Hyprland keeps the same Super keys for its windows and workspaces:
      // while the keymap binds Super, the compositor is asked to pass its
      // shortcuts to Nex whenever a Nex window is focused.
      if (platform.os === "windows" || platform.os === "linux") {
        const isSuper = (k: string) => /(^|\+)(super|win|cmd)\+/i.test(k);
        const superKeys = Object.keys(table).filter((k) => isSuper(k) && !/\+space$/i.test(k));
        if (platform.os === "linux") {
          // Follows the keymap: none bound to Super, the system has them.
          Nex.captureSuperKeys(superKeys, () => {});
        } else if (superKeys.length > 0) {
          const stop = Nex.captureSuperKeys(superKeys, (k: string) => table[k]?.({ keystroke: k }));
          cleanup(() => void stop.then((s) => s()));
        }
      }
    });
  });
}

// Run as the system's terminal (`nex -e btop`, `--working-directory=DIR`):
// the window opens a session of its own for that, and when the session
// ends (the program exited) a window opened for a program closes with it.
const launch = Nex.launch() as { command: string[] | null; cwd: string | null; title: string | null } | null;

function Workspace() {
  // The window shows a session: the most recently active, or a new one
  // once connected to a server that has none.
  let creating = false;
  let launchState: "pending" | "starting" | number | "done" = launch ? "pending" : "done";
  let launchSeen = false;
  const launchPanes = new Set<number>();
  effect(() => {
    const st = status();
    const all = serverSessions();
    sessions(); // Reconcile the visible selection, but only launch against the full model.
    const received = modelReceived();
    untracked(() => {
      // Only a model the server sent says it has no session: before it
      // arrives the model is empty, and a new server starts one of its own.
      if (st.state !== "connected" || !received) return;
      if (launch && launchState === "pending") {
        launchState = "starting";
        A.newSession(launch.title ?? undefined, launch.cwd, launch.command).then(
          (id) => (launchState = id ?? "done"),
          () => (launchState = "done"),
        );
        return;
      }
      if (launchState === "starting") return;
      if (typeof launchState === "number") {
        // The reply comes before the model shows the session: wait for it,
        // then close the window once it is gone (only for a program).
        const id = launchState;
        const own = all.find((s) => s.id === id);
        if (own) {
          launchSeen = true;
          for (const p of own.tabs.flatMap(tabPanes)) launchPanes.add(p);
        } else if (!launchSeen) return; // Not shown yet: keep it chosen rather than pick another.
        else {
          launchState = "done";
          // Tabs moved to another session run on there: the window stays.
          if (launch?.command && ![...launchPanes].some((p) => paneInfo(p))) {
            Nex.quit();
            return;
          }
        }
      }
      if (all.length === 0) {
        // Demo mode lays out sessions of its own.
        if (demoMode) return;
        // One at a time: the request answers before the model shows the new
        // session, so `creating` holds until a session is there (or the
        // request failed), or a second one would start.
        if (!creating) {
          creating = true;
          A.newSession().then((id) => {
            if (id == null) creating = false;
          }, () => (creating = false));
        }
        return;
      }
      creating = false;
      reconcileSession();
    });
  });

  return (
    <View
      class={`flex-1 ${glassOn() ? "" : "bg-chrome"}`}
      // Glass: the whole window is one sheet of glass (what is behind the
      // window shows through, blurred), lightly tinted with the chrome.
      style={glassOn() ? glassGround(color("chrome"), windowFocused()) : undefined}
      macos={{ backdrop: glassOn() ? glassBackdrop() : undefined }}
      testID="workspace"
      // Hold ⌘ (or Ctrl off macOS) to reveal Rex-style tab jump keycaps.
      onKeyDown={handleJumpKeyDown}
      onKeyUp={handleJumpKeyUp}
      // A pane dragged past the pane area: its moves and release (and live modifier sync).
      onMouseMove={(e) => {
        handleJumpMouseModifiers(e);
        paneDragMove(e);
      }}
      onMouseUp={(e) => {
        handleJumpMouseModifiers(e);
        paneDragEnd();
      }}
      // A tab dragged off the tabs: it follows the pointer, and goes back.
      canDrop={isDraggedTab}
      onDragOver={(e) => dragTabAway(e.value, e)}
      onDragLeave={dragTabLeave}
      onDrop={dropTabAway}
    >
      {tabsBelow() ? (
        // The tab bar under the panes: the panes start at the window's top
        // (its buttons in the top right pane's header), the bar at its foot.
        <>
          <View
            class={`flex-1 flex-row ${compactPanes() ? "border-b border-pane-border" : ""}`}
            style={compactPanes() ? undefined : { paddingLeft: 8, paddingRight: 8, paddingTop: 8 }}
          >
            <InspectorHost titleBar windowControls={ownWindowControls} leadingInset={trafficLightsInset()}>
              <PaneArea leadingInset={trafficLightsInset()} titleBar />
              <Onboarding />
            </InspectorHost>
          </View>
          <Toolbar position="below" />
        </>
      ) : (
        // The sidebar the window's full height on its side, or the tab bar
        // above the panes. One tree for both: the panes stay as one slides
        // away and the other comes in.
        <View
          class={`flex-1 ${layoutMode() === "right" ? "flex-row-reverse" : "flex-row"}`}
          onMouseMove={sidebarResizeMove}
          onMouseUp={sidebarResizeEnd}
        >
          {inSidebar() ? <SessionSidebar /> : null}
          <View class="flex-1">
            {!inSidebar() || (sidebarSliding() && !compactPanes()) ? (
              <View
                class="overflow-hidden"
                // It fades as it goes: the panes slide over it.
                style={{
                  height: barRoom() ? (settings().toolbarBehavior === "hidden" ? 0 : Math.max(size.toolbar, titleBar().height)) : 0,
                  opacity: barRoom() ? 1 : 0,
                  transitionProperty: "opacity",
                  transitionDuration: duration(barRoom() ? motion.sheet : motion.hover),
                }}
              >
                <Toolbar />
              </View>
            ) : null}
            {/* Compact: the panes run to the window's edges, hairlines between. */}
            <View
              class={`flex-1 ${compactPanes() && !inSidebar() ? "border-t border-pane-border" : ""}`}
              style={
                compactPanes()
                  ? undefined
                  : {
                      paddingTop: barRoom() ? 0 : 8,
                      paddingBottom: 8,
                      paddingLeft: barRoom() || layoutMode() === "right" ? 8 : 0,
                      paddingRight: barRoom() || layoutMode() === "left" ? 8 : 0,
                    }
              }
            >
              <InspectorHost titleBar={inSidebar()}
                leadingInset={(inSidebar() && (layoutMode() === "right" || !sidebarOpen())) ||
                  (!inSidebar() && settings().toolbarBehavior === "hidden") ? trafficLightsInset() : 0}
                windowControls={(inSidebar() ? (layoutMode() === "left" || !sidebarOpen()) : settings().toolbarBehavior === "hidden") && ownWindowControls}>
                {/* Beside the sidebar the panes' headers are the title bar. On
                    the right, the window's buttons are the sidebar's, and on
                    macOS the traffic lights sit over the first pane's header;
                    with the sidebar hidden (Compact), both are the panes'. */}
                <PaneArea
                  // Not `barRoom`, which changes as the slide starts: becoming the
                  // title bar makes a header's views anew, and in the slide's
                  // animation the old ones would fade out and the new ones in.
                  titleBar={inSidebar()}
                  leadingInset={inSidebar() && (layoutMode() === "right" || !sidebarOpen()) ? trafficLightsInset() : 0}
                />
                <Onboarding />
              </InspectorHost>
            </View>
          </View>
        </View>
      )}
      <SidebarButton />
      {currentSession() == null ? <EmptyState /> : null}
      <If when={overlay()?.kind === "palette"}>
        <CommandPalette />
      </If>
      <If when={overlay()?.kind === "switcher"}>
        <SessionSwitcher />
      </If>
      <If when={overlay()?.kind === "activity"}>
        <ActivityPopover />
      </If>
      <LiftedTab />
      <Toasts onShowPane={showPane} />
      <ConfirmClose />
      <DiskAccessRequest />
    </View>
  );
}

function App() {
  let win: WindowRef | undefined;
  // Closed on macOS, the app stays in the Dock. A press on its icon (or a
  // second launch elsewhere) brings the window back: opened again, out of
  // the Dock if minimized, and in front of the app's other windows.
  const open = signal(true);
  Application.on("reopen", () => {
    if (untracked(open)) win?.focus();
    else open.set(true);
  });
  const settingsLoaded = loadSettings();
  startI18n();
  markDrawerSettingsReady(settingsLoaded);
  startBuiltins(settingsLoaded);
  void loadManagedSSHHosts();
  void loadCustomThemes();
  followOmarchyTheme();
  applyAppearance();
  effect(() => setFpsEnabled(settings().showFps));
  bindShortcuts();
  startJumpModifierTracking();
  startInbox();
  startNotifications(showPane);
  startRex();
  startPlugins();
  // A plugin's picker closed without a choice: the plugin hears "cancelled".
  effect(() => {
    overlay();
    untracked(cancelPromptIfLeft);
  });
  startDemo();
  startShellSync();
  startUpdates();
  startDiskAccessCheck();
  startAgentIntegration(settingsLoaded);
  startAppIcon();
  startAppMenu();
  // Full screen and back to the mode it had (maximized or not).
  let beforeFullScreen: "normal" | "maximized" = "normal";
  setFullScreenToggle(() => {
    const mode = win?.state()?.mode;
    if (!win || !mode) return;
    if (mode === "fullScreen") win.setMode(beforeFullScreen);
    else {
      beforeFullScreen = mode;
      win.setMode("fullScreen");
    }
  });
  setNoticeDismiss(() => toasts.set([]));

  const title = () => {
    const s = currentSession();
    const t = s?.tabs.find((x) => x.id === s.active_tab);
    if (!s || !t) return "OMG";
    const tab = tabTitle(t);
    const session = sessionTitle(s);
    return session === tab ? tab : `${tab} - ${session}`;
  };

  return (
    <>
      <Window
        id="main"
        open={open()}
        onOpenChange={(e) => open.set(e.open)}
        onFocusChange={(e) => {
          if (!e.focused) clearJumpModifiers();
        }}
        ref={(r) => {
          win = r;
          mainWindow.set(r);
        }}
        title={title()}
        // macOS keeps its traffic lights in a hidden title bar (with the
        // sidebar, the panes' headers are the top edge: 8 + 32 pt);
        // elsewhere the window is frameless and draws its own buttons.
        titleBar={
          ownWindowControls
            ? undefined
            : {
                style: "hidden",
                height: barHeight(),
                controlsOffset: { x: trafficLightsGap(), y: trafficLightsGap() },
              }
        }
        frame={ownWindowControls ? "none" : undefined}
        minSize={{ width: 520, height: 320 }}
        // Where the user left it: its place, size and mode, kept under its id.
        restoreBounds
        transparent={windowMaterial().transparent}
        backdrop={windowMaterial().backdrop}
      >
        <Workspace />
      </Window>
      <SettingsWindow />
      <DiagnosticsWindow />
    </>
  );
}

mount(App);
