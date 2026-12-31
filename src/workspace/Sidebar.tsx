// The title bar and footer stay put while the sessions and tabs scroll.
// The same rows serve both left and right sidebars.

import { cleanup, computed, effect, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { registerTabTarget, tabDropKey } from "../state/paneDrag";
import { TitleBar } from "nsh/base";
import { Menu, titleBar, type MenuItem } from "nsh/desktop";
import * as A from "../nex/actions";
import { newAgentMenuItems } from "../extensions/agent-sessions/integration";
import { bottomPanels, enabled, panePanels, sidebarFooters, tabMenuItems } from "../extensions/builtins";
import { extensionById } from "../extensions/registry";
import { createTabGroup, GroupFooterControl, tabGroupsRunning } from "../extensions/tab-groups/integration";
import { ExtensionButtons } from "../inspector/Inspector";
import { canMoveToSession, currentSessionId, currentTab, model, sessions } from "../nex/client";
import { tabPanes, type SessionInfo, type TabInfo } from "../nex/types";
import { appearance } from "../state/appearance";
import { requestCloseSession, requestCloseTab } from "../state/closing";
import { bindingsOf, commandsById, openSettings } from "../state/commands";
import { closeInbox, inboxAttentionCount, inboxOpen, toggleActivity } from "../state/inbox";
import { t } from "../state/i18n";
import { tabGroupOrdinal, tabJumpDigit, tabJumpHintsVisible, tabJumpLabel } from "../state/keymap";
import { dragTabLeave, dragTabOver, dropTab, grabTab, isDraggedTab, lifted, liftedTab, measureTabsBar, registerTabsBar, sessionShiftStyle, tabGrab, tabShiftStyle, type TabPlace } from "../state/tabDrag";
import { setSetting, settings } from "../state/settings";
import { newTabWithShell, shellChoices } from "../state/shell";
import { managedSSHHosts, openManagedSSHHostTab } from "../state/sshHosts";
import {
  barHeight,
  panesSliding,
  setSidebarVisible,
  SIDEBAR_WIDTH,
  sidebarDrawerWidth,
  SidebarHeaderRoom,
  sidebarHidden,
  sidebarOpen,
  sidebarResizeEnd,
  sidebarResizeMove,
  sidebarResizePanEnd,
  sidebarResizeStart,
  sidebarRoom,
  sidebarRoomTakes,
  sidebarSide,
  sidebarSliding,
  sidebarTitleRoom,
  sidebarWidth,
  toggleSidebar,
} from "../state/sidebar";
import { openPalette, overlay, ownWindowControls, sidebarFocused, windowMaximized } from "../state/ui";
import { color, colorTransition, SidebarSectionHeader, glassOn, Icon, IconButton, InspectorGrip, sidebarBevel, tooltip, translucent, WindowControls, shortcutLabel, StatusDot, TabIcon, tabIconTooltip } from "../ui";
import { SidebarDrawer } from "../ui/sidebar-drawer";
import { InboxSidebar } from "./InboxSidebar";
import { createSidebarFolds, type SectionSession, HOST_HEADER_HEIGHT, HOST_SECTION_GAP, partitionSidebarHosts, SidebarHostList } from "./SidebarHosts";
import { sessionTitle, tabActivity, tabTitle, tabTitleParts, tabPaneSummary, tabTooltip } from "./titles";
import { TitleLabel } from "./TitleLabel";
import { moveToSessionItem, registerActivityTrigger, selectedGlassSurface, subtleHoverFill } from "./tabMove";

export {
  barHeight,
  panesSliding,
  setSidebarVisible,
  SIDEBAR_WIDTH,
  sidebarHidden,
  sidebarOpen,
  sidebarResizeEnd,
  sidebarResizeMove,
  sidebarRoom,
  sidebarRoomTakes,
  sidebarSide,
  sidebarSliding,
  sidebarWidth,
  toggleSidebar,
};

/** The sidebar's inner edge (toward the panes): drag to resize,
 * double-press for the default. */
function ResizeEdge() {
  return (
    <View
      testID="sidebar-resize"
      class={`group absolute top-0 bottom-0 w-2 items-center justify-center ${sidebarSide() === "right" ? "left-0" : "right-0"}`}
      style={{ cursor: "col-resize" }}
      onPressDown={(e: any) => {
        const x = e?.pagePosition?.x;
        if (x != null) sidebarResizeStart(x);
      }}
      onPress={(e) => {
        if (e.clickCount === 2) setSetting("sidebarWidth", SIDEBAR_WIDTH);
      }}
      onPanEnd={(e) => {
        // A drag made of pan events (no moves reach the window): its end.
        sidebarResizePanEnd(e.translation.x, e.cancelled);
      }}
    >
      <InspectorGrip />
    </View>
  );
}

function hint(id: string, fallback?: string): string {
  const c = commandsById.get(id);
  const k = c ? bindingsOf(c)[0] : undefined;
  const title = (fallback ?? c?.title ?? "").replace("...", "");
  return k ? `${title} (${shortcutLabel(k)})` : title;
}

function jumpBadgeStyle(lit: boolean) {
  if (appearance() === "dark") {
    return {
      backgroundColor: lit ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.065)",
      borderColor: lit ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.09)",
    };
  }
  return {
    backgroundColor: lit ? "rgba(0,0,0,0.08)" : "rgba(0,0,0,0.05)",
    borderColor: lit ? "rgba(0,0,0,0.14)" : "rgba(0,0,0,0.09)",
  };
}

function TabRow(props: { session: SessionInfo; tab: TabInfo; index: number }) {
  const lit = computed(() => currentSessionId() === props.session.id && currentTab()?.id === props.tab.id);
  const hovered = signal(false);
  const hot = () => hovered() && liftedTab() == null;
  // A pane dragged here moves into this tab.
  let el: ViewRef | undefined;
  // Reveal on selection, never on terminal output or a manual scroll.
  effect(() => {
    if (lit() && liftedTab() == null) el?.reveal({ vertical: "nearest", animated: false });
  });
  const dropKey = `sidebar-tab-${props.tab.id}`;
  cleanup(registerTabTarget(dropKey, props.tab.id, () => el, "sidebar-bar"));
  const dropLit = () => tabDropKey() === dropKey;
  const activity = () => tabActivity(props.tab);
  const paneCount = () => tabPanes(props.tab).length;
  const jumpDigit = () => tabJumpDigit(props.tab.id);
  const showJumpBadge = () => tabJumpHintsVisible() && jumpDigit() != null;
  const groupOrdinal = () => tabGroupOrdinal(props.tab.id) ?? (props.index + 1);
  const summary = computed(() => tabPaneSummary(props.tab));
  const hintContent = tabIconTooltip(() => tabTooltip(props.tab), summary, () => sidebarSide() === "left" ? "right" : "left");
  const menu = () =>
    Menu.popup([
      { label: t("workspace.renameTab"), onSelect: () => openPalette({ kind: "renameTab", tab: props.tab.id }) },
      { label: props.tab.muted ? t("workspace.unmuteTab") : t("workspace.muteTab"), onSelect: () => A.muteTab(props.tab.id, !props.tab.muted) },
      { type: "separator" },
      { label: t("workspace.moveTabUp"), shortcut: bindingsOf(commandsById.get("tab.moveBackward")!)[0], disabled: props.index === 0, onSelect: () => A.moveTab(props.tab.id, props.index - 1) },
      {
        label: t("workspace.moveTabDown"),
        shortcut: bindingsOf(commandsById.get("tab.moveForward")!)[0],
        disabled: props.index >= props.session.tabs.length - 1,
        onSelect: () => A.moveTab(props.tab.id, props.index + 1),
      },
      ...tabMenuItems(props.tab.id),
      moveToSessionItem(props.tab.id),
      { type: "separator" },
      { label: t("workspace.closeTab"), onSelect: () => requestCloseTab(props.tab.id) },
    ]);
  const shift = () => tabShiftStyle(props.tab.id, "Y", ROW_STEP);
  const select = () => {
    currentSessionId.set(props.session.id);
    void A.selectTab(props.tab.id);
  };
  const rowStyle = () => {
    if (dropLit()) {
      return { ...shift(), borderColor: color("ring"), backgroundColor: translucent(color("ring"), 0.18) };
    }
    if (lit()) {
      return glassOn()
        ? { ...shift(), ...selectedGlassSurface() }
        : { ...shift(), backgroundColor: color("tab"), borderColor: color("tab-border") };
    }
    return {
      ...shift(),
      borderColor: "transparent",
      backgroundColor: hot() ? subtleHoverFill() : "transparent",
    };
  };
  return (
    <View
      testID={`sidebar-tab-${props.index}`}
      ref={(r) => { el = r; }}
      role="tab"
      accessibilityLabel={tabTitle(props.tab)}
      accessibilityDescription={summary()}
      tooltip={hintContent}
      accessibilityState={{ selected: lit() }}
      class="h-[30px] flex-row items-center gap-2 pl-[3px] pr-1 rounded-(--radius-row) border data-dragging:opacity-0"
      dragValue={{ tab: props.tab.id }}
      style={rowStyle()}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      // A touch, not a press: its buttons take theirs, but still drag it.
      onTouchStart={(e) => grabTab(e, el, 8)}
      // Rex selects a tab as it is pressed, so a dragged tab is the one shown.
      onPressDown={() => {
        if (!lit()) select();
      }}
      onPress={(e) => {
        if (e.clickCount === 2) openPalette({ kind: "renameTab", tab: props.tab.id });
        else if (!lit()) select();
      }}
      onContextMenu={() => void menu()}
    >
      <TabIcon tab={props.tab} active={lit()} />
      <TitleLabel class="flex-1" parts={tabTitleParts(props.tab)} strong={lit()}
        sidebar={lit() || hot() ? "highlighted" : "inactive"} />
      <View class="min-w-6 h-6 items-center justify-center shrink-0">
        {showJumpBadge() ? (
          <View
            testID={`sidebar-tab-jump-${jumpDigit()}`}
            class="h-[18px] min-w-[24px] px-[5px] rounded-[4px] items-center justify-center border"
            style={jumpBadgeStyle(lit())}
          >
            <Text
              class={`text-[10px] font-medium ${lit() ? "text-foreground" : "text-fg-secondary"}`}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {tabJumpLabel(jumpDigit()!)}
            </Text>
          </View>
        ) : hot() ? (
          <IconButton testID={`sidebar-tab-close-${props.index}`} variant="tab" hintAlign={sidebarSide() === "right" ? "end" : "start"} icon="close" label={hint("tab.close", t("workspace.closeTab"))} onPress={() => requestCloseTab(props.tab.id)} />
        ) : !lit() && settings().activityInTabs && activity() !== "Idle" ? (
          <View testID={`sidebar-tab-activity-${props.index}`} accessibilityLabel={activity()}>
            <StatusDot activity={activity()} />
          </View>
        ) : props.tab.muted ? (
          <Icon name="bellOff" size={13} tone="fg-secondary" label={t("workspace.muted")} />
        ) : settings().showTabNumbers ? (
          <Text testID={`sidebar-tab-number-${props.index}`} class="text-[11px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>{groupOrdinal()}</Text>
        ) : paneCount() > 1 ? (
          <Text testID={`sidebar-tab-panes-${props.index}`} class="text-[11px] text-fg-muted" style={{ fontVariant: ["tabular-nums"] }}>{paneCount()}</Text>
        ) : null}
      </View>
    </View>
  );
}

/** The list's layout, which a dragged tab's place is read from: its padding,
 * a session's name (`h-7`), its rows (30 pt, 2 apart), and the space before
 * the next session (`mt-4`). */
const LIST_PADDING = 4;
const NAME_HEIGHT = 28;
const ROW_STEP = 32;
const SESSION_GAP = 14;

/** The gap nearest a tab dragged with its top at `y`, and where in the list
 * it is. Only in its own session unless `across`. */
export function nearestPlace(all: Pick<SessionInfo, "id" | "tabs">[], tab: number, y: number, across: boolean, folds?: SectionSession["folds"]): { place: TabPlace; landY: number } | null {
  let best: { place: TabPlace; landY: number } | null = null;
  let distance = Infinity;
  let top = LIST_PADDING;
  for (const s of all) {
    if (folds?.has(undefined, s.id)) {
      top += NAME_HEIGHT + SESSION_GAP;
      continue;
    }
    const others = s.tabs.filter((t) => t.id !== tab).length;
    const open = across || others < s.tabs.length;
    const height = NAME_HEIGHT + others * ROW_STEP + SESSION_GAP;
    for (let index = 0; open && index <= others; index++) {
      const at = top + NAME_HEIGHT + index * ROW_STEP;
      if (Math.abs(at - y) < distance) {
        distance = Math.abs(at - y);
        best = { place: { session: s.id, index }, landY: at };
      }
    }
    top += height;
  }
  return best;
}

/** The gap nearest a tab dragged with its top at `y`, accounting for multi-host
 * headers when `<SidebarHostList>` is partitioned across local & remote hosts. */
function nearestSidebarPlace(folds: SectionSession["folds"], tab: number, y: number, across: boolean): { place: TabPlace; landY: number } | null {
  const all = sessions();
  const partition = partitionSidebarHosts(all, model().panes, managedSSHHosts(), settings().remoteHosts);
  if (!partition.multiHost) return nearestPlace(all, tab, y, across, folds);

  const fullById = new Map(all.map((s) => [s.id, s]));
  let best: { place: TabPlace; landY: number } | null = null;
  let distance = Infinity;
  let top = LIST_PADDING + HOST_HEADER_HEIGHT;

  const scanGroup = (groupSessions: readonly SessionInfo[], host?: string) => {
    top += 2;
    for (const s of groupSessions) {
      if (folds.has(host, s.id)) {
        top += NAME_HEIGHT + SESSION_GAP;
        continue;
      }
      const full = fullById.get(s.id) ?? s;
      const fullOthers = full.tabs.filter((t) => t.id !== tab);
      const others = s.tabs.filter((t) => t.id !== tab);
      const open = across || fullOthers.length < full.tabs.length;
      const height = NAME_HEIGHT + others.length * ROW_STEP + SESSION_GAP;
      for (let index = 0; open && index <= others.length; index++) {
        const at = top + NAME_HEIGHT + index * ROW_STEP;
        if (Math.abs(at - y) < distance) {
          distance = Math.abs(at - y);
          // Map the slot within this host's slice back to the real session tab index.
          let targetIndex = fullOthers.length;
          if (index === 0 && others.length > 0) {
            const pos = fullOthers.findIndex((t) => t.id === others[0]!.id);
            if (pos >= 0) targetIndex = pos;
          } else if (index > 0) {
            const pos = fullOthers.findIndex((t) => t.id === others[index - 1]!.id);
            if (pos >= 0) targetIndex = pos + 1;
          }
          best = { place: { session: s.id, index: targetIndex }, landY: at };
        }
      }
      top += height;
    }
  };

  if (!folds.has()) scanGroup(partition.localSessions);
  for (const sec of partition.remoteSections) {
    top += HOST_SECTION_GAP + HOST_HEADER_HEIGHT;
    if (folds.has(sec.key)) continue;
    if (sec.sessions.length > 0) {
      scanGroup(sec.sessions, sec.key);
    } else {
      top += 26;
    }
  }
  return best;
}

function SessionGroup(props: SectionSession) {
  const current = computed(() => currentSessionId() === props.session.id && (!props.session.tabs.length ||
    props.session.tabs.some(tab => tab.id === currentTab()?.id)));
  const folded = () => props.folds.has(props.host?.key, props.session.id);
  const toggle = () => props.folds.toggle(props.host?.key, props.session.id);
  const add = () => {
    if (folded()) toggle();
    const session = props.session.id;
    if (props.host) {
      if (props.host.kind === "ssh") void openManagedSSHHostTab(props.host.host, { sessionId: session });
      return;
    }
    currentSessionId.set(session);
    void A.newTab({ session });
  };
  const select = () => {
    if (folded()) toggle();
    const tab = props.session.tabs.find(t => t.id === props.session.active_tab) ?? props.session.tabs[0];
    currentSessionId.set(props.session.id);
    if (tab && tab.id !== currentTab()?.id) void A.selectTab(tab.id);
  };
  const menu = () =>
    Menu.popup([
      { label: t("palette.newTab"), onSelect: add },
      { label: t("workspace.renameSession"), onSelect: () => openPalette({ kind: "renameSession", session: props.session.id }) },
      { type: "separator" },
      { label: t("workspace.closeSession"), onSelect: () => requestCloseSession(props.session.id) },
    ]);
  return (
    <View class={props.index > 0 ? "mt-4" : ""} style={sessionShiftStyle(props.session.id, ROW_STEP)}>
      <SidebarSectionHeader testID={`sidebar-session-${props.index}`}
        title={sessionTitle(props.session)} label={t("workspace.sessionLabel", { name: sessionTitle(props.session) })}
        selected={current()} collapsed={folded()} dragging={liftedTab() != null}
        count={props.session.tabs.length} countID={`sidebar-session-count-${props.index}`}
        create={{ id: `sidebar-session-new-${props.index}`, icon: "circlePlus", label: t("workspace.newTabInSession"), run: add }}
        onSelect={select} onToggle={toggle} onMenu={() => void menu()} />
      <If when={!folded()}>
      {/* Without tabs it is as high as with its last tab dragged away. */}
      <View class="gap-0.5" style={{ marginTop: props.session.tabs.length === 0 ? -2 : 0 }}>
        <Each of={props.session.tabs} key={(t) => t.id}>
          {(t, i) => <TabRow session={props.session} tab={t()} index={i()} />}
        </Each>
      </View>
      </If>
    </View>
  );
}

/** The left sidebar's button, over the sidebar's title bar or the tab bar
 * in its place: one button, which stays put as they slide under it. */
export function SidebarButton() {
  // No bar to be in: Compact has none, and the toolbar may be set hidden.
  const inBar = () => settings().paneStyle !== "compact" && settings().toolbarBehavior !== "hidden";
  const shown = () => settings().toolbarLayout === "left" && (sidebarOpen() || inBar());
  return (
    <>
      {shown() ? (
        <View class="absolute" style={{ left: titleBar().left + BUTTON_LEFT, top: (Math.max(barHeight(), titleBar().height) - 32) / 2 }}>
          <IconButton
            variant="toolbar"
            icon="sidebar"
            hintSide="bottom"
            testID={sidebarRoom() ? "hide-sidebar" : "show-sidebar"}
            label={hint("view.toggleSidebar")}
            onPress={toggleSidebar}
          />
        </View>
      ) : null}
    </>
  );
}

/** The space before it, in the sidebar (`pl-2`) and the tab bar. */
const BUTTON_LEFT = 8;

export function SessionSidebar() {
  const folds = createSidebarFolds();
  const right = () => sidebarSide() === "right";
  // Hidden, it stays in the layout (Compact) at no width.
  const shown = () => sidebarRoom();
  let listEl: any;
  cleanup(registerTabTarget("sidebar-bar", null, () => (inboxOpen() ? undefined : listEl)));
  let tabsEl: any;
  cleanup(registerTabsBar(() => (inboxOpen() ? undefined : tabsEl)));
  let activityBtnEl: ViewRef | undefined;
  cleanup(registerActivityTrigger(() => (shown() && showActivity() ? activityBtnEl : undefined)));
  let newBtnEl: ViewRef | undefined;
  let newBtnAnchor: { x: number; y: number } | undefined;
  const createMenuOpen = signal(false);
  const measureNewBtn = () => {
    const el = newBtnEl;
    if (!el) return;
    void el.measure().then((m) => {
      if (el !== newBtnEl || !m || m.bounds.size.width <= 0 || m.bounds.size.height <= 0) return;
      newBtnAnchor = {
        x: Math.round(m.pagePosition.x),
        y: Math.round(m.pagePosition.y + m.bounds.size.height + 4),
      };
    }).catch(() => {});
  };
  effect(() => {
    sidebarWidth();
    sidebarSide();
    barHeight();
    if (shown()) measureNewBtn();
  });
  cleanup(() => sidebarFocused.set(false));
  const listHeight = signal(0);
  // Replaced by the tab bar during a drag, it hears no leave.
  cleanup(dragTabLeave);
  const extCount = () => [...panePanels, ...bottomPanels].filter(enabled).length;
  const hasExtensionButtons = () => extCount() > 0;
  const tabGroupsEnabled = () => {
    const ext = extensionById("tab-groups");
    return !!ext && enabled(ext);
  };
  const agentsEnabled = () => {
    const ext = extensionById("agent-sessions");
    return !!ext && enabled(ext);
  };
  const newTab = () => {
    if (inboxOpen()) closeInbox();
    void A.newTab();
  };
  const newSession = () => {
    if (inboxOpen()) closeInbox();
    void A.newSession();
  };
  const createMenu = () => {
    if (createMenuOpen()) return;
    const items: MenuItem[] = [
      {
        label: t("palette.newTab"),
        shortcut: bindingsOf(commandsById.get("tab.new")!)[0],
        onSelect: newTab,
      },
    ];
    if (agentsEnabled()) {
      items.push(...newAgentMenuItems(() => {
        if (inboxOpen()) closeInbox();
      }));
      items.push({ type: "separator" });
    }
    items.push({
      label: t("switcher.newSession"),
      shortcut: bindingsOf(commandsById.get("session.new")!)[0],
      onSelect: newSession,
    });
    if (tabGroupsEnabled() && tabGroupsRunning()) {
      const groupNewCmd = commandsById.get("tabGroups.new");
      items.push({
        label: t("workspace.newTabGroup"),
        shortcut: groupNewCmd ? bindingsOf(groupNewCmd)[0] : undefined,
        onSelect: () => {
          if (inboxOpen()) closeInbox();
          createTabGroup();
        },
      });
    }
    const shells = shellChoices();
    if (shells.length > 1) {
      items.push(
        { type: "separator" },
        {
          label: t("workspace.newTabWithShell"),
          submenu: shells.map((c) => ({
            label: c.name,
            onSelect: () => {
              if (inboxOpen()) closeInbox();
              newTabWithShell(c.id);
            },
          })),
        },
      );
    }
    const openAt = (at?: { x: number; y: number }) => {
      createMenuOpen.set(true);
      void Menu.popup(items, at).finally(() => createMenuOpen.set(false));
    };
    if (newBtnAnchor) {
      openAt(newBtnAnchor);
      measureNewBtn();
    } else if (newBtnEl) {
      const el = newBtnEl;
      void el.measure().then((m) => {
        const at =
          m && m.bounds.size.width > 0 && m.bounds.size.height > 0
            ? { x: Math.round(m.pagePosition.x), y: Math.round(m.pagePosition.y + m.bounds.size.height + 4) }
            : undefined;
        if (at) newBtnAnchor = at;
        openAt(at);
      }).catch(() => openAt());
    } else {
      openAt();
    }
  };
  // Pure Rex top bar thresholds: hide secondary buttons (Activity first, then
  // Command Palette) when narrowed so `[+]` never clips against the sidebar edge.
  const showPalette = () => sidebarTitleRoom() >= 118;
  const showActivity = () => sidebarTitleRoom() >= 152;
  // Remaining horizontal room in the sidebar footer for the bottom-right Tab
  // Group icon capsule, accounting for extension buttons and Settings.
  const footerRoom = computed(() => {
    const count = extCount();
    // px-1.5 (12) + ext buttons (count * 32 + sep 5) + gear (26) + gap (8)
    const extW = count > 0 ? count * 32 + 5 : 0;
    return Math.max(0, sidebarWidth() - 12 - extW - 26 - 8);
  });
  return (
    <SidebarDrawer
      edge={sidebarSide()}
      testID="session-sidebar"
      width={sidebarDrawerWidth()}
      contentWidth={sidebarWidth()}
    >
      {/* On the right off macOS, the window's own buttons sit above it, at
          the window's top right corner. */}
      {right() && ownWindowControls ? (
        <TitleBar class="h-[32px]">
          <View class="flex-1 h-full flex-row">
            <View class="flex-1" />
            <WindowControls class="self-start" maximized={windowMaximized()} height={32} />
          </View>
        </TitleBar>
      ) : null}
      {/* Pure Rex title bar: moves the window and keeps clear of macOS traffic
          lights; sidebar toggle on its edge, Activity / Palette / New Tab on the other. */}
      <TitleBar style={{ height: barHeight() }}>
        <View class={`flex-1 h-full items-center gap-0.5 pl-2 pr-1 ${right() ? "flex-row-reverse" : "flex-row"}`}>
          {right() ? (
            <IconButton variant="toolbar" icon="sidebarRight" hintSide="bottom" hintAlign="end" testID="hide-sidebar" label={hint("view.toggleSidebar")} onPress={toggleSidebar} />
          ) : (
            // `SidebarButton`'s place.
            <View class="w-8 h-8 shrink-0" />
          )}
          <View class="flex-1" />
          <View class="flex-row items-center gap-0.5 shrink-0">
          {showActivity() ? (
            <View ref={(r) => { activityBtnEl = r; }} class="relative">
              <IconButton
                variant="toolbar"
                testID="toolbar-activity"
                hintSide="bottom" hintAlign={right() ? "end" : "start"}
                icon="eye"
                label={hint("view.toggleActivity", inboxOpen() ? t("workspace.showSessions") : t("workspace.showInbox"))}
                pressed={inboxOpen()}
                onPress={toggleActivity}
              />
              {!inboxOpen() && inboxAttentionCount() > 0 ? (
                <View
                  testID="toolbar-activity-dot"
                  class="absolute top-[5px] right-[5px] w-[5px] h-[5px] rounded-full bg-status-blocked"
                  style={{ pointerEvents: "none" }}
                />
              ) : null}
            </View>
          ) : null}
          {showPalette() ? (
            <IconButton
              variant="toolbar"
              testID="toolbar-palette"
              hintSide="bottom" hintAlign={right() ? "end" : "start"}
              icon="command"
              label={hint("app.commandPalette")}
              pressed={overlay()?.kind === "palette"}
              onPress={() => openPalette()}
            />
          ) : null}
          <View
            ref={(r) => {
              newBtnEl = r;
              measureNewBtn();
            }}
            onLayout={measureNewBtn}
            onContextMenu={createMenu}
          >
            <IconButton
              variant="toolbar"
              hintSide="bottom"
              hintAlign={right() ? "end" : "start"}
              testID="toolbar-new-tab"
              icon="plus"
              label={
                agentsEnabled()
                  ? tabGroupsEnabled()
                    ? t("workspace.newCreateAll")
                    : t("workspace.newCreateAgentSession")
                  : tabGroupsEnabled()
                    ? t("workspace.newCreateSessionGroup")
                    : t("workspace.newCreateTabSession")
              }
              pressed={createMenuOpen()}
              onPress={createMenu}
            />
          </View>
          </View>
        </View>
      </TitleBar>
      <If
        when={inboxOpen()}
        else={
          <>
            {/* The list's free space: a pane dragged here becomes a tab. */}
            <Scroll
              testID="sidebar-list"
              ref={(r: any) => (listEl = r)}
              class="flex-1 mx-1 rounded-[12px] border border-transparent"
              onLayout={(e) => listHeight.set(Math.max(0, e.bounds.size.height - 2))}
              // A tab held near its edge scrolls it.
              onScroll={() => lifted() && measureTabsBar()}
              style={tabDropKey() === "sidebar-bar" ? { ...colorTransition(), borderColor: color("ring"), backgroundColor: translucent(color("ring"), 0.1) } : colorTransition()}
            >
              <View
                ref={(r: any) => (tabsEl = r)}
                class="px-[3px] pt-1 pb-2"
                // Under the last tab too: there a tab goes to the end.
                style={{ minHeight: listHeight() }}
                canDrop={isDraggedTab}
                onDragOver={(e) => isDraggedTab(e.value) && dragTabOver(e.value.tab, nearestSidebarPlace(folds, e.value.tab, e.y - tabGrab().y, canMoveToSession())?.place ?? null, e)}
                onDragEnter={measureTabsBar}
                onDragLeave={dragTabLeave}
                onDrop={(e) => {
                  if (!isDraggedTab(e.value)) return;
                  const to = nearestSidebarPlace(folds, e.value.tab, e.y - tabGrab().y, canMoveToSession());
                  if (to) dropTab(e.value.tab, to.place, { x: LIST_PADDING, y: to.landY });
                  // The tab closed as it was let go: a drop is told no leave.
                  else dragTabLeave();
                }}
              >
                <SidebarHostList folds={folds} sessions={sessions()} sessionComponent={SessionGroup} />
              </View>
            </Scroll>
          </>
        }
      >
        <InboxSidebar autoFocus onFocusChange={sidebarFocused.set} />
      </If>
      <View testID="sidebar-footer" class="h-10 flex-row items-center px-1.5 gap-0.5">
        <View class="flex-row items-center shrink-0">
          <ExtensionButtons hint={hint} right={right()} />
          {hasExtensionButtons() ? <View class="w-px h-3.5 bg-separator mx-0.5" /> : null}
          <IconButton variant="sidebar" size={16} icon="gear" hintAlign={right() ? "end" : "start"} testID="sidebar-settings" label={hint("app.settings")} onPress={() => openSettings()} />
        </View>
        <View class="flex-1 min-w-0" />
        <SidebarHeaderRoom.Provider value={footerRoom}>
          <View class="min-w-0 shrink flex-row items-center gap-0.5">
            {sidebarFooters.length > 0 ? (
              <View class="min-w-0 shrink flex-row items-center">
                {sidebarFooters.map(ext => (
                  <If when={enabled(ext)}>{ext.sidebarFooter!(hint)}</If>
                ))}
              </View>
            ) : null}
            <If when={tabGroupsEnabled()}>
              <GroupFooterControl hint={hint} />
            </If>
          </View>
        </SidebarHeaderRoom.Provider>
      </View>
      {settings().paneStyle === "compact" && shown() ? (
        <View
          class={`absolute top-0 bottom-0 w-[2px] ${right() ? "left-0 flex-row-reverse" : "right-0 flex-row"}`}
          style={{ pointerEvents: "none" }}
        >
          <View class="w-px h-full" style={{ backgroundColor: sidebarBevel().inner }} />
          <View class="w-px h-full" style={{ backgroundColor: sidebarBevel().outer }} />
        </View>
      ) : null}
      <ResizeEdge />
    </SidebarDrawer>
  );
}
