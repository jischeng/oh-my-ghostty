// The title bar and footer stay put while the sessions and tabs scroll.
// The same rows serve both left and right sidebars.

import { cleanup, computed, effect, LayoutAnimation, platform, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { registerTabTarget, tabDropKey } from "../state/paneDrag";
import { TitleBar } from "nsh/base";
import { Menu, titleBar } from "nsh/desktop";
import * as A from "../nex/actions";
import { bottomPanels, enabled, panePanels, sidebarHeaders, tabMenuItems } from "../extensions/builtins";
import { ExtensionButtons } from "../inspector/Inspector";
import { canMoveToSession, currentSessionId, currentTab, sessions } from "../nex/client";
import { tabPanes, type SessionInfo, type TabInfo } from "../nex/types";
import { requestCloseSession, requestCloseTab } from "../state/closing";
import { bindingsOf, commandsById, openSettings } from "../state/commands";
import { dragTabLeave, dragTabOver, dropTab, grabTab, isDraggedTab, lifted, liftedTab, measureTabsBar, registerTabsBar, sessionShiftStyle, tabGrab, tabShiftStyle, type TabPlace } from "../state/tabDrag";
import { setSetting, settings } from "../state/settings";
import { newTabWithShell, shellChoices } from "../state/shell";
import { mainWindow, openPalette, overlay, ownWindowControls, toggleActivity, windowMaximized } from "../state/ui";
import { color, colorTransition, Count, duration, glassOn, Icon, IconButton, InspectorGrip, motion, selectedGlass, sidebarBevel, tooltip, translucent, WindowControls, shortcutLabel, size, StatusDot, TabIcon, tabIconTooltip } from "../ui";
import { sessionTitle, tabActivity, tabTitle, tabTitleParts, tabPaneSummary, tabTooltip } from "./titles";
import { TitleLabel } from "./TitleLabel";
import { moveToSessionItem, registerActivityTrigger, selectedEdge, selectedFill, subtleHoverFill } from "./tabMove";

/** The sidebar's default width, and how narrow and wide its edge drags it. */
export const SIDEBAR_WIDTH = 260;
const MIN_WIDTH = 180;
const MAX_WIDTH = 420;
const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

/** While the edge is dragged, the width it is at (saved when let go). */
const liveWidth = signal<number | null>(null);
let resizing: { x: number; width: number } | null = null;

/** Which side the sidebar is on (Toolbar layout ▸ Left or Right). */
export const sidebarSide = computed<"left" | "right">(() => (settings().toolbarLayout === "right" ? "right" : "left"));

/** Whether the sidebar is shown: a sidebar layout, and not hidden. */
export const sidebarOpen = computed(() => {
  const l = settings().toolbarLayout;
  return (l === "left" || l === "right") && settings().sidebarVisible;
});

/** The height of the bar at the window's top, the toolbar's and the sidebar's:
 * the traffic lights stay put as one gives way to the other. Lower where the
 * panes' headers are the window's top (Below, and Compact's sidebar). */
export const barHeight = computed(() => {
  const l = settings().toolbarLayout;
  return l === "below" || (settings().paneStyle === "compact" && l !== "above") ? 40 : size.toolbar;
});

/** How the pointer's travel widens the sidebar: rightward on the left,
 * leftward on the right. */
const widening = (dx: number) => (sidebarSide() === "right" ? -dx : dx);

/** Whether the sidebar is drawn open: its width slides to and from 0 around
 * the setting's change (closing slides it out, then the layout switches;
 * opening switches the layout with it closed, then slides it in). */
const expanded = signal(true);

/** Whether the sidebar is sliding: the tab bar it trades places with is
 * there too meanwhile, growing or shrinking with it. */
const sliding = signal(false);
/** Which way it slides (null: it rests), and which slide this is. */
let slidingTo: boolean | null = null;
let slide = 0;
export const sidebarSliding = computed(() => sliding());

/** Whether the panes are being resized by the slide: until a little after
 * it, since its end is told a frame or two before the last is drawn. */
const settling = signal(false);
export const panesSliding = computed(() => settling());

/** Whether a sidebar layout has its sidebar hidden, or sliding: the tab bar
 * in its place has a button to show it again. */
export const sidebarHidden = computed(() => {
  const l = settings().toolbarLayout;
  return (l === "left" || l === "right") && (!settings().sidebarVisible || sliding());
});

/** Whether the sidebar takes its room: false from the moment it starts to
 * slide out, and until it starts to slide in. */
export const sidebarRoom = computed(() => sidebarOpen() && expanded());

/** Runs `then` once what was just changed is on screen: by the second frame
 * from now, for sure. In one frame with it, an animation takes the views it
 * brought for its own and fades them in. (A hidden window draws no frames:
 * a timer too.) */
function onceDrawn(then: () => void): void {
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    then();
  };
  requestAnimationFrame(() => requestAnimationFrame(run));
  setTimeout(run, 100);
}

/** Shows or hides the sidebar, sliding. Shown from a bar layout (Above or
 * Below), it comes in on the left. */
export function setSidebarVisible(visible: boolean): void {
  if (visible === (slidingTo ?? sidebarOpen())) return;
  const show = () => {
    const l = settings().toolbarLayout;
    if (l === "above" || l === "below") setSetting("toolbarLayout", "left");
    if (!settings().sidebarVisible) setSetting("sidebarVisible", true);
  };
  const ms = duration(motion.sheet);
  if (ms === 0) {
    if (visible) show();
    else setSetting("sidebarVisible", false);
    return;
  }
  // Asked again as it slides, it turns back from where it is.
  const midway = slidingTo != null;
  const mine = ++slide;
  slidingTo = visible;
  const finish = () => {
    if (mine !== slide || slidingTo == null) return;
    slidingTo = null;
    // The layout first: the tab bar stays as it becomes the only one.
    if (!visible) setSetting("sidebarVisible", false);
    expanded.set(true);
    sliding.set(false);
    setTimeout(() => mine === slide && settling.set(false), 120);
  };
  const start = () => {
    if (mine !== slide) return;
    LayoutAnimation.configureNext(LayoutAnimation.create(ms, "easeInEaseOut", "opacity"), finish);
    expanded.set(visible);
    // The end is not promised: a timer too.
    setTimeout(finish, ms + 40);
  };
  if (midway) return start();
  // First what comes in is there, without room; then both slide.
  sliding.set(true);
  settling.set(true);
  if (visible) {
    expanded.set(false);
    show();
  }
  onceDrawn(start);
}

/** Shows the sidebar when it is hidden or sliding out, else hides it. */
export function toggleSidebar(): void {
  setSidebarVisible(!(slidingTo ?? sidebarOpen()));
}

/** Leave the terminal header and composer enough room at the window's
 * minimum size. Resizing the window never changes the saved preference. */
export const sidebarWidth = computed(() => {
  const preferred = liveWidth() ?? clampWidth(settings().sidebarWidth ?? SIDEBAR_WIDTH);
  const room = mainWindow()?.state()?.bounds.size.width;
  return room ? Math.min(preferred, Math.max(MIN_WIDTH, room - 320 - size.paneInset)) : preferred;
});

/** What the panes lose as the sidebar takes its room: its width, less the
 * margin they had on that side; and what they gain (below 0) in height, the
 * tab bar's less the margin they get. (Compact: no margins, nor tab bar.) */
export function sidebarRoomTakes(): { w: number; h: number } {
  if (settings().paneStyle === "compact") return { w: sidebarWidth(), h: 0 };
  const bar = settings().toolbarBehavior === "hidden" ? 0 : Math.max(size.toolbar, titleBar().height);
  return { w: sidebarWidth() - size.paneInset, h: size.paneInset - bar };
}

/** The pointer moved over the window: follows it while the edge is dragged. */
export function sidebarResizeMove(e: any): void {
  const x = e?.pagePosition?.x;
  if (!resizing || x == null) return;
  liveWidth.set(clampWidth(resizing.width + widening(x - resizing.x)));
}

/** The button was let go: the width is kept. */
export function sidebarResizeEnd(): void {
  if (!resizing) return;
  resizing = null;
  const w = liveWidth();
  liveWidth.set(null);
  if (w != null) setSetting("sidebarWidth", w);
}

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
        if (x != null) resizing = { x, width: sidebarWidth() };
      }}
      onPress={(e) => {
        if (e.clickCount === 2) setSetting("sidebarWidth", SIDEBAR_WIDTH);
      }}
      onPanEnd={(e) => {
        // A drag made of pan events (no moves reach the window): its end.
        if (resizing && !e.cancelled) liveWidth.set(clampWidth(resizing.width + widening(e.translation.x)));
        sidebarResizeEnd();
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
  const summary = computed(() => tabPaneSummary(props.tab));
  const hintContent = tabIconTooltip(() => tabTooltip(props.tab), summary, () => sidebarSide() === "left" ? "right" : "left");
  const menu = () =>
    Menu.popup([
      { label: "Rename Tab…", onSelect: () => openPalette({ kind: "renameTab", tab: props.tab.id }) },
      { label: props.tab.muted ? "Unmute Tab" : "Mute Tab", onSelect: () => A.muteTab(props.tab.id, !props.tab.muted) },
      { type: "separator" },
      { label: "Move Tab Up", shortcut: bindingsOf(commandsById.get("tab.moveBackward")!)[0], disabled: props.index === 0, onSelect: () => A.moveTab(props.tab.id, props.index - 1) },
      {
        label: "Move Tab Down",
        shortcut: bindingsOf(commandsById.get("tab.moveForward")!)[0],
        disabled: props.index >= props.session.tabs.length - 1,
        onSelect: () => A.moveTab(props.tab.id, props.index + 1),
      },
      ...tabMenuItems(props.tab.id),
      moveToSessionItem(props.tab.id),
      { type: "separator" },
      { label: "Close Tab", onSelect: () => requestCloseTab(props.tab.id) },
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
        ? { ...shift(), ...selectedGlass(), backgroundColor: selectedFill(), borderColor: selectedEdge() }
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
      <View class="w-6 h-6 items-center justify-center shrink-0">
        {hot() ? (
          <IconButton testID={`sidebar-tab-close-${props.index}`} variant="pane" hintAlign={sidebarSide() === "right" ? "end" : "start"} icon="close" label={hint("tab.close", "Close Tab")} onPress={() => requestCloseTab(props.tab.id)} />
        ) : !lit() && settings().activityInTabs && activity() !== "Idle" ? (
          <View testID={`sidebar-tab-activity-${props.index}`} accessibilityLabel={activity()}>
            <StatusDot activity={activity()} />
          </View>
        ) : props.tab.muted ? (
          <Icon name="bellOff" size={13} tone="fg-secondary" label="Muted" />
        ) : settings().showTabNumbers ? (
          <Text testID={`sidebar-tab-number-${props.index}`} class="text-[11px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>{props.index + 1}</Text>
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
export function nearestPlace(all: Pick<SessionInfo, "id" | "tabs">[], tab: number, y: number, across: boolean): { place: TabPlace; landY: number } | null {
  let best: { place: TabPlace; landY: number } | null = null;
  let distance = Infinity;
  let top = LIST_PADDING;
  for (const s of all) {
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

function SessionGroup(props: { session: SessionInfo; index: number }) {
  const current = computed(() => currentSessionId() === props.session.id);
  const hovered = signal(false);
  const menu = () =>
    Menu.popup([
      { label: "New Tab", onSelect: () => void A.newTab({ session: props.session.id }) },
      { label: "Rename Session…", onSelect: () => openPalette({ kind: "renameSession", session: props.session.id }) },
      { type: "separator" },
      { label: "Close Session", onSelect: () => requestCloseSession(props.session.id) },
    ]);
  return (
    <View class={props.index > 0 ? "mt-4" : ""} style={sessionShiftStyle(props.session.id, ROW_STEP)}>
      <View
        testID={`sidebar-session-${props.index}`}
        role="button"
        accessibilityLabel={`Session ${sessionTitle(props.session)}`}
        accessibilityState={{ selected: current() }}
        class="h-7 flex-row items-center pl-1 gap-1.5 rounded-(--radius-row)"
        style={{ paddingRight: 5, ...colorTransition() }}
        tooltip={tooltip(sessionTitle(props.session), "top", sidebarSide() === "left" ? "start" : "end")}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onPress={() => currentSessionId.set(props.session.id)}
        onContextMenu={() => void menu()}
      >
        <Icon name="stack" size={12} tone={current() ? "fg-muted" : "fg-tertiary"} />
        <Text class={`flex-1 line-clamp-1 text-[12px] font-medium ${hovered() && liftedTab() == null ? "text-foreground" : current() ? "text-fg-secondary" : "text-fg-muted"}`}>{sessionTitle(props.session)}</Text>
        <View class="w-6 h-6 items-center justify-center shrink-0">
          {hovered() && liftedTab() == null ? (
            <IconButton variant="pane" icon="plus" label="New Tab in Session" onPress={() => void A.newTab({ session: props.session.id })} />
          ) : (
            <Count testID={`sidebar-session-count-${props.index}`} value={props.session.tabs.length} />
          )}
        </View>
      </View>
      {/* Without tabs it is as high as with its last tab dragged away. */}
      <View class="gap-0.5" style={{ marginTop: props.session.tabs.length === 0 ? -2 : 0 }}>
        <Each of={props.session.tabs} key={(t) => t.id}>
          {(t, i) => <TabRow session={props.session} tab={t()} index={i()} />}
        </Each>
      </View>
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
  const right = () => sidebarSide() === "right";
  // Hidden, it stays in the layout (Compact) at no width.
  const shown = () => expanded() && settings().sidebarVisible;
  let listEl: any;
  cleanup(registerTabTarget("sidebar-bar", null, () => listEl));
  let tabsEl: any;
  cleanup(registerTabsBar(() => tabsEl));
  let activityBtnEl: ViewRef | undefined;
  cleanup(registerActivityTrigger(() => (shown() && showActivity() ? activityBtnEl : undefined)));
  const listHeight = signal(0);
  // Replaced by the tab bar during a drag, it hears no leave.
  cleanup(dragTabLeave);
  const hasExtensionButtons = () => [...panePanels, ...bottomPanels].some(enabled);
  const shellMenu = () =>
    void Menu.popup(shellChoices().map((c) => ({ label: c.name, onSelect: () => newTabWithShell(c.id) })));
  // Narrowed, the title bar drops secondary buttons (Activity, then Command
  // Palette) instead of clipping + against the sidebar's edge.
  const titleRoom = () =>
    sidebarWidth() - (!right() && platform.os === "macos" ? 80 : 0) - (shellChoices().length > 1 ? 16 : 0);
  const showPalette = () => titleRoom() >= 118;
  const showActivity = () => titleRoom() >= 152;
  return (
    <View
      testID="session-sidebar"
      // Compact panes start at Rex's two-line bevel divider (on the side
      // toward them); comfortable ones float apart.
      class="h-full overflow-hidden"
      style={{ width: shown() ? sidebarWidth() : 0 }}
    >
      {/* Its content keeps its width against the window's edge, so as the
          sidebar narrows it slides out toward that edge rather than
          squeezing. */}
      <View class={`absolute top-0 bottom-0 ${right() ? "left-0" : "right-0"}`} style={{ width: sidebarWidth() }}>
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
      {/* Its title bar: it moves the window, and keeps clear of macOS's
          traffic lights; the controls take their presses. The sidebar
          button sits at the window's edge, on either side. */}
      <TitleBar style={{ height: barHeight() }}>
        <View class={`flex-1 h-full items-center gap-0.5 pl-2 pr-1 ${right() ? "flex-row-reverse" : "flex-row"}`}>
          {right() ? (
            <IconButton variant="toolbar" icon="sidebarRight" hintSide="bottom" hintAlign="end" testID="hide-sidebar" label={hint("view.toggleSidebar")} onPress={toggleSidebar} />
          ) : (
            // `SidebarButton`'s place.
            <View class="w-8 h-8" />
          )}
          <View class="flex-1" />
          <View class="flex-row items-center gap-0.5">
          {showActivity() ? (
            <View ref={(r) => { activityBtnEl = r; }}>
              <IconButton
                variant="toolbar"
                testID="toolbar-activity"
                hintSide="bottom" hintAlign={right() ? "end" : "start"}
                icon="eye"
                label={hint("view.toggleActivity", "Show Activity")}
                pressed={overlay()?.kind === "activity"}
                onPress={toggleActivity}
              />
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
          <View class="flex-row items-center" onContextMenu={shellChoices().length > 0 ? shellMenu : undefined}>
            <IconButton variant="toolbar" hintSide="bottom" hintAlign={right() ? "end" : "start"} testID="toolbar-new-tab" icon="plus" label={hint("tab.new")} onPress={() => void A.newTab()} />
            {shellChoices().length > 1 ? (
              <IconButton variant="menu" testID="toolbar-new-tab-shell" icon="chevronDown" label="New Tab with Shell" onPress={shellMenu} />
            ) : null}
          </View>
          </View>
        </View>
      </TitleBar>
      {sidebarHeaders.map(ext => (
        <If when={enabled(ext)}>{ext.sidebarHeader!(hint)}</If>
      ))}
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
          onDragOver={(e) => isDraggedTab(e.value) && dragTabOver(e.value.tab, nearestPlace(sessions(), e.value.tab, e.y - tabGrab().y, canMoveToSession())?.place ?? null, e)}
          onDragEnter={measureTabsBar}
          onDragLeave={dragTabLeave}
          onDrop={(e) => {
            if (!isDraggedTab(e.value)) return;
            const to = nearestPlace(sessions(), e.value.tab, e.y - tabGrab().y, canMoveToSession());
            if (to) dropTab(e.value.tab, to.place, { x: LIST_PADDING, y: to.landY });
            // The tab closed as it was let go: a drop is told no leave.
            else dragTabLeave();
          }}
        >
          <Each of={sessions()} key={(s) => s.id}>
            {(s, i) => <SessionGroup session={s()} index={i()} />}
          </Each>
        </View>
      </Scroll>
      <View class="h-10 flex-row items-center px-2 gap-0.5">
        <ExtensionButtons hint={hint} right={right()} />
        {hasExtensionButtons() ? <View class="w-px h-3.5 bg-separator mx-1" /> : null}
        <IconButton variant="toolbar" icon="gear" hintAlign={right() ? "end" : "start"} testID="sidebar-settings" label={hint("app.settings")} onPress={() => openSettings()} />
        <View class="flex-1" />
        <IconButton variant="toolbar" icon="stackPlus" hintAlign={right() ? "end" : "start"} testID="sidebar-new-session" label={hint("session.new")} onPress={() => void A.newSession()} />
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
      </View>
    </View>
  );
}
