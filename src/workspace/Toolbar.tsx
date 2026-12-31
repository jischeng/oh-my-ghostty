// The toolbar, unified with the title bar (46 pt): the session pill (the
// session's name; opens the Session Switcher), the session's tabs as
// pills, then Show Activity (eye), the Command Palette (⌘) and New Tab
// (+). The window's own controls stay where the platform puts them
// (traffic lights before, Windows' caption buttons after), and the bar
// moves the window.

import { cleanup, computed, effect, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { registerTabTarget, tabDropKey } from "../state/paneDrag";
import { TitleBar } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import * as A from "../nex/actions";
import { newAgentMenuItems } from "../extensions/agent-sessions/integration";
import { InspectorButton } from "../inspector/InspectorButton";
import { enabled, tabMenuItems } from "../extensions/builtins";
import { extensionById } from "../extensions/registry";
import { ExtensionButtons } from "../inspector/Inspector";
import { currentSession, currentTab, paneInfo, sessions } from "../nex/client";
import type { TabInfo } from "../nex/types";
import { layoutPanes } from "../nex/types";
import { bindingsOf, commandsById } from "../state/commands";
import { appearance } from "../state/appearance";
import { tabGroupOrdinal, tabJumpDigit, tabJumpHintsVisible, tabJumpLabel } from "../state/keymap";
import { requestCloseTab } from "../state/closing";
import { setSetting, settings } from "../state/settings";
import { dragTabLeave, dragTabOver, dropTab, grabTab, isDraggedTab, liftedTab, measureTabsBar, registerTabsBar, tabGrab, tabShiftStyle } from "../state/tabDrag";
import { newTabWithShell, shellChoices } from "../state/shell";
import { toggleActivity } from "../state/inbox";
import { t } from "../state/i18n";
import { mainWindow, openPalette, overlay, ownWindowControls, windowMaximized } from "../state/ui";
import { color, colorTransition, glassOn, selectedGlass, tooltip, translucent, Icon, IconButton, ProgressBar, shortcutLabel, TabIcon, tabIconTooltip, WindowControls } from "../ui";
import { sessionTitle, tabProgress, tabTitle, tabTitleParts, tabPaneSummary, tabTooltip } from "./titles";
import { TitleLabel } from "./TitleLabel";
import { sidebarHidden, sidebarSide, toggleSidebar } from "./Sidebar";
import { moveToSessionItem, registerActivityTrigger, registerSessionTrigger, selectedEdge, selectedFill, subtleHoverFill } from "./tabMove";

function hint(commandId: string): string {
  const c = commandsById.get(commandId);
  const k = c ? bindingsOf(c)[0] : undefined;
  const s = shortcutLabel(k);
  return c ? (s ? `${c.title.replace("...", "")} (${s})` : c.title) : "";
}

/** The sessions' button: it opens the Session Switcher under it. With more
 * than one session it names the one shown, as Rex does. */
function SessionPill(props: { below: boolean }) {
  let pillEl: ViewRef | undefined;
  cleanup(registerSessionTrigger(() => pillEl));
  const open = () => overlay()?.kind === "switcher";
  const named = () => sessions().length > 1 && (mainWindow()?.state()?.bounds.size.width ?? 0) >= 720;
  return (
    <View
      ref={(r) => { pillEl = r; }}
      testID="session-pill"
      role="button"
      accessibilityLabel={t("workspace.sessionsLabel", { name: sessionTitle(currentSession()) })}
      accessibilityState={{ expanded: open() }}
      tooltip={tooltip(hint("session.change"), props.below ? "top" : "bottom")}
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

/** At this width the strip scrolls instead of clipping the active tab. */
const PILL_MIN_WIDTH = 44;

/** The tab the mouse is over. */
const hoveredTab = signal<number | null>(null);

function TabPill(props: { tab: TabInfo; index: number; step: number; viewport: number; below: boolean }) {
  const hovered = () => hoveredTab() === props.tab.id && liftedTab() == null;
  cleanup(() => untracked(hoveredTab) === props.tab.id && hoveredTab.set(null));
  // Rex: a hairline between two tabs that are neither selected nor hovered.
  const plain = (id: number) => currentTab()?.id !== id && hoveredTab() !== id;
  const divided = () => {
    const next = currentSession()?.tabs[props.index + 1];
    return !!next && liftedTab() == null && plain(props.tab.id) && plain(next.id);
  };
  // A pane dragged here moves into this tab.
  let el: ViewRef | undefined;
  const dropKey = `tab-${props.tab.id}`;
  cleanup(registerTabTarget(dropKey, props.tab.id, () => el, "toolbar-bar"));
  const dropLit = () => tabDropKey() === dropKey;
  const active = computed(() => currentTab()?.id === props.tab.id);
  const summary = computed(() => tabPaneSummary(props.tab));
  const hintContent = tabIconTooltip(() => tabTooltip(props.tab), summary, () => props.below ? "top" : "bottom");
  const tiny = () => props.step < 80;
  const gap = () => tiny() ? 0 : props.step < 120 ? 4 : 8;
  const hasTitle = () => props.step >= (settings().showTabNumbers ? 136 : 110);
  const numberOnly = () => settings().showTabNumbers && props.step < 70;
  effect(() => {
    if (!active() || liftedTab() != null) return;
    // Selection and a shrinking viewport can both move a tab out of view.
    void props.viewport;
    void props.step;
    el?.reveal({ horizontal: "nearest", vertical: "nearest", animated: false });
  });
  const progress = () => tabProgress(props.tab);
  const title = () => tabTitle(props.tab);
  const jumpDigit = () => tabJumpDigit(props.tab.id);
  const showJumpBadge = () => tabJumpHintsVisible() && jumpDigit() != null;
  const groupOrdinal = () => tabGroupOrdinal(props.tab.id) ?? (props.index + 1);
  const jumpPillStyle = () =>
    appearance() === "dark"
      ? {
          backgroundColor: active() ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.065)",
          borderColor: active() ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.09)",
        }
      : {
          backgroundColor: active() ? "rgba(0,0,0,0.08)" : "rgba(0,0,0,0.05)",
          borderColor: active() ? "rgba(0,0,0,0.14)" : "rgba(0,0,0,0.09)",
        };

  const menu = () =>
    Menu.popup([
      { label: t("workspace.renameTab"), onSelect: () => openPalette({ kind: "renameTab", tab: props.tab.id }) },
      { label: props.tab.muted ? t("workspace.unmuteTab") : t("workspace.muteTab"), onSelect: () => A.muteTab(props.tab.id, !props.tab.muted) },
      { type: "separator" },
      { label: t("workspace.moveTabLeft"), shortcut: bindingsOf(commandsById.get("tab.moveBackward")!)[0], disabled: props.index === 0, onSelect: () => A.moveTab(props.tab.id, props.index - 1) },
      {
        label: t("workspace.moveTabRight"),
        shortcut: bindingsOf(commandsById.get("tab.moveForward")!)[0],
        disabled: props.index >= (currentSession()?.tabs.length ?? 1) - 1,
        onSelect: () => A.moveTab(props.tab.id, props.index + 1),
      },
      ...tabMenuItems(props.tab.id),
      moveToSessionItem(props.tab.id),
      { type: "separator" },
      { label: t("workspace.closeOtherTabs"), disabled: (currentSession()?.tabs.length ?? 1) < 2, onSelect: () => closeOthers(props.tab.id) },
      { label: t("workspace.closeTab"), shortcut: bindingsOf(commandsById.get("tab.close")!)[0], onSelect: () => requestCloseTab(props.tab.id) },
    ]);

  const pillStyle = () => {
    const base = {
      width: props.step,
      gap: gap(),
      // At 44pt the icon uses 22pt, Close 16pt, the inset and rim 6pt.
      paddingLeft: tiny() ? 2 : 6,
      paddingRight: tiny() ? 0 : 4,
      ...tabShiftStyle(props.tab.id, "X", props.step),
    };
    if (dropLit()) return { ...base, ...dropLitStyle() };
    if (active()) {
      return glassOn()
        ? { ...base, ...selectedGlass(), backgroundColor: selectedFill(), borderColor: selectedEdge() }
        : { ...base, backgroundColor: color("tab"), borderColor: color("tab-border") };
    }
    return { ...base, borderColor: "transparent", backgroundColor: hovered() ? subtleHoverFill() : "transparent" };
  };

  return (
    <View
      testID={`tab-${props.index}`}
      ref={(r) => { el = r; }}
      role="tab"
      accessibilityLabel={title()}
      accessibilityState={{ selected: active() }}
      dragValue={{ tab: props.tab.id }}
      // The bar around it moves the window; a tab moves itself.
      desktop={{ windowDrag: false }}
      class="h-[30px] flex-row items-center overflow-hidden data-dragging:opacity-0 rounded-full border"
      style={pillStyle()}
      accessibilityDescription={summary()}
      tooltip={hintContent}
      onMouseEnter={() => hoveredTab.set(props.tab.id)}
      onMouseLeave={() => hoveredTab() === props.tab.id && hoveredTab.set(null)}
      // A touch, not a press: its buttons take theirs, but still drag it.
      onTouchStart={(e) => grabTab(e, el, gap())}
      // Rex selects a tab as it is pressed, so a dragged tab is the one shown.
      onPressDown={() => {
        if (!active()) void A.selectTab(props.tab.id);
      }}
      onPress={(e) => {
        if (e.clickCount === 2) openPalette({ kind: "renameTab", tab: props.tab.id });
        else if (!active()) void A.selectTab(props.tab.id);
      }}
      onContextMenu={() => menu()}
    >
      {!numberOnly() ? <TabIcon tab={props.tab} active={active()} tabWidth={props.step} /> : null}
      {settings().showTabNumbers && !showJumpBadge() ? (
        <Text testID={`tab-number-${props.index}`} class={`line-clamp-1 text-[12px] ${active() ? "font-semibold text-foreground" : "text-fg-secondary"}`}
          style={{ fontVariant: ["tabular-nums"] }}>{groupOrdinal()}</Text>
      ) : null}
      {hasTitle() ? <TitleLabel class="flex-1" parts={tabTitleParts(props.tab)} strong={active()} /> : <View class="flex-1" />}
      <View class={`${showJumpBadge() ? "min-w-6" : tiny() ? "w-4" : "w-6"} h-6 items-center justify-center shrink-0`}>
        {showJumpBadge() ? (
          <View
            testID={`tab-jump-${jumpDigit()}`}
            class="h-[18px] min-w-[22px] px-[4px] rounded-[4px] items-center justify-center border"
            style={jumpPillStyle()}
          >
            <Text
              class={`text-[10px] font-medium ${active() ? "text-foreground" : "text-fg-secondary"}`}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {tabJumpLabel(jumpDigit()!)}
            </Text>
          </View>
        ) : hovered() ? (
          <IconButton testID={`tab-close-${props.index}`} hintSide={props.below ? "top" : "bottom"}
            variant={tiny() ? "compactTab" : "tab"} icon="close" label={t("workspace.closeTab")} onPress={() => requestCloseTab(props.tab.id)} />
        ) : props.tab.muted ? <Icon name="bellOff" size={12} tone="fg-secondary" label={t("workspace.muted")} /> : null}
      </View>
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
  let barEl: ViewRef | undefined;
  let viewport: ViewRef | undefined;
  let activityBtnEl: ViewRef | undefined;
  cleanup(registerTabTarget("toolbar-bar", null, () => viewport));
  cleanup(registerTabsBar(() => barEl));
  cleanup(registerActivityTrigger(() => (hidden() ? undefined : activityBtnEl)));
  // Replaced by the sidebar during a drag, it hears no leave.
  cleanup(dragTabLeave);
  // All tabs use the same step for layout, scrolling and drop targets.
  const stripWidth = signal(0);
  const pillStep = computed(() => Math.max(PILL_MIN_WIDTH, Math.min(settings().tabsFill ? 320 : 240,
    stripWidth() / Math.max(1, tabs().length))));
  /** The place nearest `tab` dragged with its left edge at `x`. Of another
   * session (the shown one changed under the drag), it has one more. */
  const placeAt = (tab: number, x: number) => {
    const s = currentSession();
    const last = s ? s.tabs.filter((t) => t.id !== tab).length : 0;
    return s && { session: s.id, index: Math.max(0, Math.min(last, Math.round((x - BAR_PADDING) / pillStep()))) };
  };
  const barHeight = signal(0);
  const side = () => below() ? "top" : "bottom";
  const hidden = () => settings().toolbarBehavior === "hidden";
  const agentsEnabled = () => {
    const ext = extensionById("agent-sessions");
    return !!ext && enabled(ext);
  };
  return (
    <TitleBar class={`h-[46px] ${hidden() ? "hidden" : ""}`}>
      <View class="flex-1 h-full flex-row items-center gap-2.5" style={{ paddingLeft: below() ? 10 : 8, paddingRight: ownWindowControls && !below() ? 0 : 8 }}>
        <View class="flex-row items-center gap-0.5">
          {!sidebarHidden() ? null : sidebarSide() === "right" ? (
            <IconButton variant="toolbar" icon="sidebarRight" hintSide={side()} testID="show-sidebar" label={hint("view.toggleSidebar")} onPress={toggleSidebar} />
          ) : (
            // `SidebarButton`'s place.
            <View class="w-8 h-8" />
          )}
          <SessionPill below={below()} />
        </View>
        {/* A pane dropped in the free space becomes a tab. Measure the
            content inside the scroller so drag offsets include the scroll. */}
        <Scroll horizontal scrollbar={false} class="flex-1 h-10 -mx-1"
          testID="tab-scroll"
          ref={r => { viewport = r; }}
          onLayout={(e) => stripWidth.set(Math.max(0, e.bounds.size.width - 2 * BAR_PADDING))}
          onScroll={() => liftedTab() != null && measureTabsBar()}
        >
          <View
            ref={(r) => { barEl = r; }}
            class="h-10 flex-row items-center px-1 py-1 rounded-(--radius-row) border border-transparent"
            style={{ minWidth: stripWidth() + 2 * BAR_PADDING, ...colorTransition(), ...(tabDropKey() === "toolbar-bar" ? dropLitStyle() : {}) }}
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
              class="flex-row items-center rounded-full"
              style={tabs().length > 1 ? { backgroundColor: translucent(color("foreground"), 0.05) } : undefined}
            >
              <Each of={tabs()} key={(t) => t.id}>
                {(tab, i) => <TabPill tab={tab()} index={i()} step={pillStep()} viewport={stripWidth()} below={below()} />}
              </Each>
            </View>
          </View>
        </Scroll>
        {/* Rex keeps these plain glyphs; only the pressed one gets its circle. */}
        <View class="flex-row items-center gap-0.5">
          <ExtensionButtons hint={hint} above={!below()} right />
          <View ref={(r) => { activityBtnEl = r; }}>
            <IconButton
              variant="toolbar"
              hintSide={side()} hintAlign="end"
              testID="toolbar-activity"
              icon="eye"
              label={hint("view.toggleActivity") || t("workspace.showActivity")}
              pressed={overlay()?.kind === "activity"}
              onPress={toggleActivity}
            />
          </View>
          <IconButton variant="toolbar" hintSide={side()} hintAlign="end" testID="toolbar-palette" icon="command" label={hint("app.commandPalette")} pressed={overlay()?.kind === "palette"} onPress={() => openPalette()} />
          <View class="flex-row items-center" onContextMenu={agentsEnabled() || shellChoices().length > 0 ? () => newTabMenu(agentsEnabled()) : undefined}>
            {/* The ⌄ beside + opens a tab with an ACP Agent or another shell. */}
            <IconButton
              variant="toolbar"
              hintSide={side()} hintAlign="end"
              testID="toolbar-new-tab"
              icon="plus"
              label={hint("tab.new")}
              onPress={() => A.newTab()}
            />
            {agentsEnabled() || shellChoices().length > 1 ? (
              <IconButton
                variant="menu"
                hintSide={side()} hintAlign="end"
                testID="toolbar-new-tab-shell"
                icon="chevronDown"
                label={agentsEnabled() ? t("workspace.newAgentOrShellTab") : t("workspace.newTabWithShell")}
                onPress={() => newTabMenu(agentsEnabled())}
              />
            ) : null}
          </View>
          {!below() && !hidden() ? <InspectorButton toolbar /> : null}
        </View>
        {/* Off macOS the window draws its own buttons, at the bar's end. */}
        {ownWindowControls && !below() ? <WindowControls class="self-start" maximized={windowMaximized()} height={40} /> : null}
      </View>
    </TitleBar>
  );
}

/** Creation menu for the toolbar `+` / `⌄` control: ACP Agents (when
 * enabled) plus the available shells and Default Shell selector. */
function newTabMenu(includeAgents: boolean) {
  const items: MenuItem[] = [];
  if (includeAgents) {
    items.push(
      {
        label: t("palette.newTab"),
        shortcut: bindingsOf(commandsById.get("tab.new")!)[0],
        onSelect: () => void A.newTab(),
      },
      ...newAgentMenuItems(),
    );
  }
  const shells = shellChoices();
  if (shells.length > 0) {
    if (items.length > 0) items.push({ type: "separator" });
    const current = settings().shell;
    const isDefault = (id: string) => current === id || (current === "auto" && shells[0]?.id === id);
    items.push(
      ...shells.map((c) => ({
        label: isDefault(c.id) ? t("workspace.shellWithDefault", { name: c.name }) : c.name,
        onSelect: () => newTabWithShell(c.id),
      })),
      { type: "separator" },
      {
        label: t("workspace.defaultShellMenu"),
        submenu: [
          { label: t("workspace.automaticShell", { name: shells[0]?.name ?? "PowerShell" }), checked: current === "auto", onSelect: () => setSetting("shell", "auto") },
          ...shells.map((c) => ({ label: c.name, checked: current === c.id, onSelect: () => setSetting("shell", c.id) })),
        ],
      },
    );
  }
  if (items.length > 0) void Menu.popup(items);
}

export { paneInfo, layoutPanes };
