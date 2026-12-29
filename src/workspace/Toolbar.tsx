// The toolbar, unified with the title bar (46 pt): the session pill (the
// session's name; opens the Session Switcher), the session's tabs as
// pills, then Show Activity (eye), the Command Palette (⌘) and New Tab
// (+). The window's own controls stay where the platform puts them
// (traffic lights before, Windows' caption buttons after), and the bar
// moves the window.

import { cleanup, computed, platform, signal, Text, untracked, View } from "nsh";
import { registerTabTarget, tabDropKey } from "../state/paneDrag";
import { TitleBar } from "nsh/base";
import { Menu } from "nsh/desktop";
import * as A from "../nex/actions";
import { ExtensionButtons } from "../inspector/Inspector";
import { currentSession, currentTab, paneInfo, sessions } from "../nex/client";
import type { TabInfo } from "../nex/types";
import { layoutPanes } from "../nex/types";
import { bindingsOf, commandsById } from "../state/commands";
import { requestCloseTab } from "../state/closing";
import { setSetting, settings } from "../state/settings";
import { dragTabLeave, dragTabOver, dropTab, grabTab, isDraggedTab, liftedTab, measureTabsBar, registerTabsBar, tabGrab, tabShiftStyle } from "../state/tabDrag";
import { newTabWithShell, shellChoices } from "../state/shell";
import { openPalette, overlay, ownWindowControls, windowMaximized } from "../state/ui";
import { color, colorTransition, glassOn, selectedGlass, translucent, Icon, IconButton, ProgressBar, shortcutLabel, TabIcon, tabIconTooltip, WindowControls } from "../ui";
import { sessionTitle, tabProgress, tabTitle, tabTitleParts, tabPaneSummary, tabTooltip } from "./titles";
import { TitleLabel } from "./TitleLabel";
import { sidebarHidden, sidebarSide, toggleSidebar } from "./Sidebar";
import { moveToSessionItem, selectedEdge, selectedFill } from "./tabMove";

function hint(commandId: string): string {
  const c = commandsById.get(commandId);
  const k = c ? bindingsOf(c)[0] : undefined;
  const s = shortcutLabel(k);
  return c ? (s ? `${c.title.replace("...", "")} (${s})` : c.title) : "";
}

/** The sessions' button: it opens the Session Switcher under it. With more
 * than one session it names the one shown, as Rex does. */
function SessionPill() {
  const open = () => overlay()?.kind === "switcher";
  const named = () => sessions().length > 1;
  return (
    <View
      testID="session-pill"
      role="button"
      accessibilityLabel={`Sessions: ${sessionTitle(currentSession())}`}
      accessibilityState={{ expanded: open() }}
      tooltip={hint("session.change")}
      class={`h-[30px] flex-row items-center justify-center gap-2 rounded-full ${named() ? "px-2.5" : "w-[30px]"} ${
        open() ? "bg-session-pill" : "hover:bg-session-pill"
      }`}
      style={colorTransition()}
      onPress={() => overlay.set(open() ? null : { kind: "switcher" })}
    >
      <Icon name="stack" size={16} tone={open() ? "foreground" : "toolbar-icon"} />
      {named() ? <Text class={`line-clamp-1 text-[13px] font-semibold ${open() ? "text-foreground" : "text-toolbar-icon"}`} style={{ maxWidth: 160 }}>{sessionTitle(currentSession())}</Text> : null}
    </View>
  );
}

/** Lit as a drop target for a dragged pane: the accent's ring and wash. */
function dropLitStyle() {
  return { borderColor: color("ring"), backgroundColor: translucent(color("ring"), 0.18) };
}

/** The narrowest a tab gets; past that, the bar clips the last ones. */
const PILL_MIN_WIDTH = 44;

/** The tab the mouse is over. */
const hoveredTab = signal<number | null>(null);

function TabPill(props: { tab: TabInfo; index: number; step: number }) {
  const hovered = () => hoveredTab() === props.tab.id && liftedTab() == null;
  cleanup(() => untracked(hoveredTab) === props.tab.id && hoveredTab.set(null));
  // Rex: a hairline between two tabs that are neither selected nor hovered.
  const plain = (id: number) => currentTab()?.id !== id && hoveredTab() !== id;
  const divided = () => {
    const next = currentSession()?.tabs[props.index + 1];
    return !!next && liftedTab() == null && plain(props.tab.id) && plain(next.id);
  };
  // A pane dragged here moves into this tab.
  let el: any;
  const dropKey = `tab-${props.tab.id}`;
  cleanup(registerTabTarget(dropKey, props.tab.id, () => el));
  const dropLit = () => tabDropKey() === dropKey;
  const summary = computed(() => tabPaneSummary(props.tab));
  const tooltip = tabIconTooltip(() => tabTooltip(props.tab), summary, () => settings().toolbarLayout === "below" ? "top" : "bottom");
  const active = () => currentTab()?.id === props.tab.id;
  const fill = () => settings().tabsFill;
  const progress = () => tabProgress(props.tab);
  // At 44 pt the 24 pt map, 16 pt close target, inset and rim fit exactly.
  const tiny = () => props.step < 72;
  // Don't paint a partial letter between the count and Close.
  const hasTitleRoom = () => props.step >= 100;
  const gap = () => tiny() ? 0 : props.step < 120 ? 4 : 10;
  const title = () => tabTitle(props.tab);

  const menu = () =>
    Menu.popup([
      { label: "Rename Tab…", onSelect: () => openPalette({ kind: "renameTab", tab: props.tab.id }) },
      { label: props.tab.muted ? "Unmute Tab" : "Mute Tab", onSelect: () => A.muteTab(props.tab.id, !props.tab.muted) },
      { type: "separator" },
      { label: "Move Tab Left", shortcut: bindingsOf(commandsById.get("tab.moveBackward")!)[0], disabled: props.index === 0, onSelect: () => A.moveTab(props.tab.id, props.index - 1) },
      {
        label: "Move Tab Right",
        shortcut: bindingsOf(commandsById.get("tab.moveForward")!)[0],
        disabled: props.index >= (currentSession()?.tabs.length ?? 1) - 1,
        onSelect: () => A.moveTab(props.tab.id, props.index + 1),
      },
      moveToSessionItem(props.tab.id),
      { type: "separator" },
      { label: "Close Other Tabs", disabled: (currentSession()?.tabs.length ?? 1) < 2, onSelect: () => closeOthers(props.tab.id) },
      { label: "Close Tab", shortcut: bindingsOf(commandsById.get("tab.close")!)[0], onSelect: () => requestCloseTab(props.tab.id) },
    ]);

  return (
    <View
      testID={`tab-${props.index}`}
      ref={(r: any) => (el = r)}
      role="tab"
      accessibilityLabel={title()}
      accessibilityState={{ selected: active() }}
      dragValue={{ tab: props.tab.id }}
      // The bar around it moves the window; a tab moves itself.
      desktop={{ windowDrag: false }}
      class={`h-[30px] flex-row items-center overflow-hidden data-dragging:opacity-0 rounded-full border ${
        active()
          ? glassOn()
            ? ""
            : "bg-tab border-tab-border"
          : "border-transparent"
      } ${fill() ? "flex-1 min-w-[120px] max-w-[320px]" : "w-[240px]"}`}
      style={{
        flexShrink: 1,
        minWidth: PILL_MIN_WIDTH,
        gap: gap(),
        paddingLeft: tiny() ? 2 : 6,
        paddingRight: tiny() ? 0 : 4,
        ...tabShiftStyle(props.tab.id, "X", props.step),
        ...(dropLit() ? dropLitStyle() : active() && glassOn() ? { ...selectedGlass(), backgroundColor: selectedFill(), borderColor: selectedEdge() } : {}),
      }}
      accessibilityDescription={summary()}
      tooltip={tooltip}
      onMouseEnter={() => hoveredTab.set(props.tab.id)}
      onMouseLeave={() => hoveredTab() === props.tab.id && hoveredTab.set(null)}
      // A touch, not a press: its buttons take theirs, but still drag it.
      onTouchStart={(e) => grabTab(e, el, gap())}
      // Rex selects a tab as it is pressed, so a dragged tab is the one shown.
      onPressDown={() => {
        if (!active()) void A.selectTab(props.tab.id);
      }}
      onPress={(e: any) => {
        if (e?.clicks === 2) openPalette({ kind: "renameTab", tab: props.tab.id });
        else if (!active()) void A.selectTab(props.tab.id);
      }}
      onContextMenu={() => menu()}
    >
      <TabIcon tab={props.tab} active={active()} tabWidth={props.step} />
      <View class="flex-1 flex-row items-center overflow-hidden" style={{ gap: gap() }}>
        {settings().showTabNumbers ? <Text class="text-[11px] text-fg-muted">{props.index + 1}</Text> : null}
        {!hasTitleRoom() ? <View class="flex-1" /> : (
          <TitleLabel class="flex-1" parts={tabTitleParts(props.tab)} mainClass={active() || hovered() ? "text-tab-foreground" : "text-tab-foreground-inactive"} />
        )}
        {props.tab.muted ? <Icon name="bellOff" size={12} tone="fg-muted" /> : null}
      </View>
      {/* Rex: only a hovered tab offers Close; its menu is a right click. */}
      {hovered() ? (
        <IconButton testID={`tab-close-${props.index}`} icon="close" variant={tiny() ? "compactTab" : "plain"} label="Close Tab" onPress={() => requestCloseTab(props.tab.id)} />
      ) : (
        <View class={tiny() ? "w-4" : "w-6"} />
      )}
      {divided() ? (
        <View
          testID={`tab-divider-${props.index}`}
          class="absolute right-0 w-px"
          style={{ top: 6, bottom: 6, backgroundColor: translucent(color("foreground"), 0.18), pointerEvents: "none" }}
        />
      ) : null}
      {progress() != null ? <ProgressBar value={progress()!} class="absolute left-4 right-4 bottom-[3px]" /> : null}
    </View>
  );
}

async function closeOthers(keep: number) {
  const s = currentSession();
  if (!s) return;
  for (const t of s.tabs) if (t.id !== keep) await A.closeTab(t.id);
}

/** The bar's space before its tabs (`px-1` and its border). */
const BAR_PADDING = 5;

/** The tab bar: above the panes, or below them (Toolbar layout ▸ Below),
 * where the window's buttons and macOS's traffic lights are not its own. */
export function Toolbar(props: { position?: "above" | "below" }) {
  const below = () => props.position === "below";
  const tabs = computed(() => currentSession()?.tabs ?? []);
  let barEl: any;
  cleanup(registerTabTarget("toolbar-bar", null, () => barEl));
  cleanup(registerTabsBar(() => barEl));
  // Replaced by the sidebar during a drag, it hears no leave.
  cleanup(dragTabLeave);
  // The pills share one width and touch, as Rex's do: a dragged tab goes to the nearest gap between
  // them, past the last one to the end.
  const stripWidth = signal(0);
  const pillStep = () => Math.max(PILL_MIN_WIDTH, stripWidth() / Math.max(1, tabs().length));
  /** The place nearest `tab` dragged with its left edge at `x`. Of another
   * session (the shown one changed under the drag), it has one more. */
  const placeAt = (tab: number, x: number) => {
    const s = currentSession();
    const last = s ? s.tabs.filter((t) => t.id !== tab).length : 0;
    return s && { session: s.id, index: Math.max(0, Math.min(last, Math.round((x - BAR_PADDING) / pillStep()))) };
  };
  const barHeight = signal(0);
  const mac = platform.os === "macos";
  const hidden = () => settings().toolbarBehavior === "hidden";
  return (
    <TitleBar class={`h-[46px] ${hidden() ? "hidden" : ""}`}>
      <View class="flex-1 h-full flex-row items-center gap-2.5" style={{ paddingLeft: below() ? 10 : 8, paddingRight: ownWindowControls && !below() ? 0 : 8 }}>
        <View class="flex-row items-center gap-0.5">
          {!sidebarHidden() ? null : sidebarSide() === "right" ? (
            <IconButton variant="toolbar" icon="sidebarRight" testID="show-sidebar" label={hint("view.toggleSidebar")} onPress={toggleSidebar} />
          ) : (
            // `SidebarButton`'s place.
            <View class="w-8 h-8" />
          )}
          <SessionPill />
        </View>
        {/* Rex's strip behind the tabs, between the bar's colour and the
            selected tab's. Under glass it is a plain fill: the selected tab is
            the one pill of glass, as in the sidebar, or two rims would nest. */}
        {/* The bar's free space: a pane dragged here becomes a tab. */}
        <View
          ref={(r: any) => (barEl = r)}
          class="flex-1 flex-row items-center overflow-hidden px-1 -mx-1 py-1 -my-1 rounded-full border border-transparent"
          style={tabDropKey() === "toolbar-bar" ? { ...colorTransition(), ...dropLitStyle() } : colorTransition()}
          canDrop={isDraggedTab}
          onLayout={(e) => barHeight.set(e.bounds.size.height)}
          onDragOver={(e) => isDraggedTab(e.value) && dragTabOver(e.value.tab, placeAt(e.value.tab, e.x - tabGrab().x), e)}
          onDragEnter={measureTabsBar}
          onDragLeave={dragTabLeave}
          onDrop={(e) => {
            if (!isDraggedTab(e.value)) return;
            const place = placeAt(e.value.tab, e.x - tabGrab().x);
            if (!place) return;
            dropTab(e.value.tab, place, { x: BAR_PADDING + place.index * pillStep(), y: (barHeight() - 30) / 2 });
          }}
        >
          <View
            testID="tab-strip"
            class="flex-row items-center overflow-hidden rounded-full"
            style={{ flexShrink: 1, ...(tabs().length > 1 ? { backgroundColor: translucent(color("foreground"), 0.06) } : {}) }}
            onLayout={(e) => stripWidth.set(e.bounds.size.width)}
          >
            <Each of={tabs()} key={(t) => t.id}>
              {(tab, i) => <TabPill tab={tab()} index={i()} step={pillStep()} />}
            </Each>
          </View>
        </View>
        {/* Rex keeps these plain glyphs; only the pressed one gets its circle. */}
        <View class="flex-row items-center gap-0.5">
          <ExtensionButtons hint={hint} />
          <IconButton
            variant="toolbar"
            testID="toolbar-activity"
            icon="eye"
            label={hint("view.toggleActivity") || "Show Activity"}
            pressed={overlay()?.kind === "activity"}
            onPress={() => overlay.set(overlay()?.kind === "activity" ? null : { kind: "activity" })}
          />
          <IconButton variant="toolbar" testID="toolbar-palette" icon="command" label={hint("app.commandPalette")} pressed={overlay()?.kind === "palette"} onPress={() => openPalette()} />
          <View class="flex-row items-center" onContextMenu={shellChoices().length > 0 ? () => shellMenu() : undefined}>
            {/* Windows: the ⌄ beside + opens a tab with another shell, as
                Windows Terminal's. */}
            <IconButton
              variant="toolbar"
              testID="toolbar-new-tab"
              icon="plus"
              label={hint("tab.new")}
              onPress={() => A.newTab()}
            />
            {shellChoices().length > 1 ? (
              <IconButton variant="menu" testID="toolbar-new-tab-shell" icon="chevronDown" label="New Tab with Shell" onPress={() => shellMenu()} />
            ) : null}
          </View>
        </View>
        {/* Off macOS the window draws its own buttons, at the bar's end. */}
        {ownWindowControls && !below() ? <WindowControls class="self-start" maximized={windowMaximized()} height={40} /> : null}
      </View>
    </TitleBar>
  );
}

/** The shells a new tab can start, the default first-marked, then the
 * default shell's own choice. */
function shellMenu() {
  const current = settings().shell;
  const isDefault = (id: string) => current === id || (current === "auto" && shellChoices()[0]?.id === id);
  void Menu.popup([
    ...shellChoices().map((c) => ({
      label: isDefault(c.id) ? `${c.name} (Default)` : c.name,
      onSelect: () => newTabWithShell(c.id),
    })),
    { type: "separator" as const },
    {
      label: "Default Shell",
      submenu: [
        { label: `Automatic (${shellChoices()[0]?.name ?? "PowerShell"})`, checked: current === "auto", onSelect: () => setSetting("shell", "auto") },
        ...shellChoices().map((c) => ({ label: c.name, checked: current === c.id, onSelect: () => setSetting("shell", c.id) })),
      ],
    },
  ]);
}

export { paneInfo, layoutPanes };
