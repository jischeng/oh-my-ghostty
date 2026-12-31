// The current tab's panes: each a card (Comfortable: rounded, with a
// header and an 8 pt gutter; Compact: edge to edge, 1 pt separators)
// placed from the server's layout. Dividers between them resize the split
// on the server. The focused pane's terminal has the keyboard.

import { cleanup, Clipboard, computed, effect, keymap, LayoutAnimation, openUrl, signal, Text, untracked, View } from "nsh";
import { Menu } from "nsh/desktop";
import { NexTerminal, type NexTerminalRef } from "nex-native";
import * as A from "../nex/actions";
import { currentSession, currentTab, focusedPaneId, model, paneInfo, status } from "../nex/client";
import { layoutPanes, sshTarget, type TabInfo } from "../nex/types";
import { terminalTheme, appearance } from "../state/appearance";
import { mix, shaded } from "../state/themes";
import { bindingsOf, commandsById, openFind } from "../state/commands";
import { t } from "../state/i18n";
import { measureTabTargets, setPaneDragHandlers, tabDropKey, tabTargetAt } from "../state/paneDrag";
import { requestClosePane } from "../state/closing";
import { BASE_LINE, blinkPeriod, settings } from "../state/settings";
import { showToast } from "../state/toasts";
import { confirmClose, dialogsOpen, workspaceInputCovered, find, openPalette, overlay, paneInputCovered, panesCovered, registerTerminal, selectedPanes, settingsOpen, terminalFocused, terminalRef, unregisterTerminal, windowFocused, hoveredPane } from "../state/ui";
import { color, colorTransition, duration, motion, glassAlpha, glassOn, IconButton, shortcutLabel, terminalFamilies, translucent, AppMark, Button, popTransition, paneGlassEdge, radius, paneGlassOutline, paneGlassGlow, glassGlow, GLOW_DEPTH, ProgramGlyph, shadow, tooltip } from "../ui";
import { WorkspaceButtonsInset } from "../inspector/InspectorButton";
import { acknowledgeSource } from "../nex/activity";
import { visibleView, type PaneAction } from "../extensions/pane";
import { FindBar } from "../overlays/FindBar";
import { computeRects, dragShares, withShares, type DividerRect } from "./layout";
import { panesSliding, sidebarRoom, sidebarRoomTakes } from "./Sidebar";
import { paneTitle, paneTitleParts, paneTooltip } from "./titles";
import { terminalFileLinks } from "./fileLinks";
import { TitleLabel } from "./TitleLabel";

const HEADER = 32;
// Four 24 pt actions, title glyph and readable title room. Below this, use one menu.
const ACTIONS_WIDTH = 180;

/** An edge between panes is being dragged. The pointer then runs ahead of
 * the edge and over the panes beside it, which is no hover: each would put
 * up and take down its header's buttons at every step. */
const dividing = signal(false);

/** Whether a `#rrggbb` ground is dark (its relative luminance). */
function darkGround(c: string): boolean {
  const m = /^#([0-9a-f]{6})/i.exec(c.trim());
  if (!m) return true;
  const v = parseInt(m[1], 16);
  const [r, g, b] = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

function shortcutOf(id: string): string | undefined {
  const c = commandsById.get(id);
  return c ? bindingsOf(c)[0] : undefined;
}

/** The pane's menu. With nothing selected here while the program takes the
 * mouse (Claude Code's full-screen view), a drag selected in the program:
 * Copy then sends it Ctrl+C, the key that copies there, as Paste sends
 * Ctrl+V for an image. */
function terminalMenu(pane: number, hasSelection: boolean, programSelects: boolean, at?: { x: number; y: number }) {
  const multi = (currentTab() ? layoutPanes(currentTab()!.layout).length : 1) > 1;
  const info = paneInfo(pane);
  const ssh = sshTarget(info);
  const server = status();
  const unavailable = !!ssh && (server.state !== "connected" || info?.context.state !== "Ready");
  const canRetry = ssh && server.state === "connected" && info?.exited == null &&
    (info?.context.state === "Reconnecting" || info?.context.state === "Attention");
  return Menu.popup(
    [
      {
        label: t("menu.copy"),
        shortcut: shortcutOf("pane.copy"),
        disabled: !hasSelection && !programSelects,
        onSelect: () => (hasSelection ? commandsById.get("pane.copy")!.run() : terminalRef(pane)?.sendText("\x03")),
      },
      { label: t("menu.paste"), shortcut: shortcutOf("pane.paste"), onSelect: () => commandsById.get("pane.paste")!.run() },
      { label: t("menu.selectAll"), onSelect: () => terminalRef(pane)?.selectAll() },
      ...(hasSelection && pane === focusedPaneId() ? [...commandsById.values()]
        .filter(c => c.terminalSelection && (!c.enabled || c.enabled()))
        .map(c => ({ label: c.title, shortcut: shortcutOf(c.id), onSelect: () => {
          if (pane === focusedPaneId() && (!c.enabled || c.enabled())) c.run();
        } })) : []),
      { type: "separator" },
      ...(canRetry ? [
        { label: t("workspace.retrySsh"), onSelect: () => {
          if (status().state === "connected" && status().generation === server.generation &&
              paneInfo(pane)?.context.generation === info.context.generation) void A.retrySsh(pane);
        } },
        { type: "separator" as const },
      ] : []),
      { label: t("workspace.paneSplitRight"), disabled: unavailable, shortcut: shortcutOf("pane.splitRight"), onSelect: () => A.split(pane, "Right") },
      { label: t("workspace.paneSplitLeft"), disabled: unavailable, shortcut: shortcutOf("pane.splitLeft"), onSelect: () => A.split(pane, "Left") },
      { label: t("workspace.paneSplitDown"), disabled: unavailable, shortcut: shortcutOf("pane.splitDown"), onSelect: () => A.split(pane, "Down") },
      { label: t("workspace.paneSplitUp"), disabled: unavailable, shortcut: shortcutOf("pane.splitUp"), onSelect: () => A.split(pane, "Up") },
      ...(paneInfo(pane)?.context.location !== "Local"
        ? [{ label: t("workspace.splitLocal"), onSelect: () => A.splitLocal(pane) }]
        : []),
      { label: t("workspace.paneZoom"), shortcut: shortcutOf("pane.zoom"), disabled: !multi, onSelect: () => A.zoom(pane) },
      { type: "separator" },
      { label: t("workspace.paneFind"), shortcut: shortcutOf("find.find"), onSelect: () => openFind() },
      { label: t("workspace.paneGoToDir"), disabled: unavailable, shortcut: shortcutOf("pane.goToDirectory"), onSelect: () => openPalette({ kind: "goToDirectory", pane, insert: false }) },
      { label: t("workspace.paneInsertPath"), disabled: unavailable, shortcut: shortcutOf("pane.insertPath"), onSelect: () => openPalette({ kind: "goToDirectory", pane, insert: true }) },
      { label: t("workspace.paneRename"), onSelect: () => openPalette({ kind: "renamePane", pane }) },
      { type: "separator" },
      { label: t("workspace.paneClose"), shortcut: shortcutOf("pane.close"), onSelect: () => requestClosePane(pane) },
      { label: t("workspace.paneClear"), onSelect: () => A.clearScrollback(pane, true) },
      { label: t("workspace.paneReset"), onSelect: () => terminalRef(pane)?.sendText("\x1bc") },
    ],
    at,
  );
}

/** The pane a press (or a file drop) just went to: its terminal took the
 * keyboard before the server moved the focus there, so it keeps it. */
let pressedPane: number | null = null;

function PaneCard(props: {
  id: number;
  tab: TabInfo;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  /** Space taken by the shared controls at the window's trailing edge. */
  trailingInset?: number;
  /** Points its header keeps clear at the start (macOS's traffic lights
   * over the window's top left pane); it keeps its header then. */
  leadingInset?: number;
  /** Its header is part of the window's top edge (a top row pane, the
   * panes starting at the window's top): its free space drags the window. */
  titleBar?: boolean;
  /** A press on the header that may become a drag (docking the pane), or,
   * `started`, a drag that has begun. */
  onDragStart?: (pane: number, at: { x: number; y: number }, started?: boolean) => void;
  /** The header's drag ended at `at` (page points): drop the pane there. */
  onDragEnd?: (at: { x: number; y: number }) => void;
  /** The pointer moved during a drag the terminal started (page points). */
  onDragMove?: (at: { x: number; y: number }) => void;
  /** Floats above the split layout (Rex's floating layer): raised on a
   * shadow, on its theme's opaque ground. */
  floating?: boolean;
}) {
  let ref: NexTerminalRef | undefined;
  const info = () => paneInfo(props.id);
  const title = computed(() => paneTitleParts(info()));
  const view = computed(() => visibleView(props.id));
  const overTerminal = signal(false);
  const filesOver = signal(false);
  effect(() => {
    if (view()) untracked(() => {
      if (ref) unregisterTerminal(props.id, ref);
      if (terminalFocused() === props.id) terminalFocused.set(null);
      overTerminal.set(false);
      filesOver.set(false);
    });
  });
  const focused = () => props.tab.focused === props.id;
  const multi = () => !!props.floating || layoutPanes(props.tab.layout).length > 1;
  const openFile = terminalFileLinks(() => props.id);
  const zoomed = () => props.tab.zoomed === props.id;
  const compact = () => settings().paneStyle === "compact";
  // Hovered: over its terminal (which says so itself: the pointer over a
  // native view is the view's, and its parent may hear a leave as the
  // pointer goes into it), or over the rest of the pane.
  const overPane = signal(false);
  const hovered = computed(() => !dividing() && (overTerminal() || overPane()));
  effect(() => {
    const h = hovered();
    untracked(() => {
      if (h) hoveredPane.set(props.id);
      else if (hoveredPane() === props.id) hoveredPane.set(null);
    });
  });
  cleanup(() => {
    if (ref) unregisterTerminal(props.id, ref);
    if (hoveredPane() === props.id) hoveredPane.set(null);
    if (terminalFocused() === props.id) terminalFocused.set(null);
  });
  const headerRoom = () => props.w - (props.leadingInset ?? 0) - (props.trailingInset ?? 0);
  const viewActions = computed(() => view()?.actions?.() ?? []);
  // A plugin title also identifies its session. Keep enough space for it
  // before expanding the secondary controls out of the overflow menu.
  const fullWidth = () => ACTIONS_WIDTH + (view() ? 48 : 0) + 24 * viewActions().length;
  const paneMenu = () => {
    const v = view();
    if (!v) return terminalMenu(props.id, !!selectedPanes()[props.id], false);
    const actions: PaneAction[] = [...viewActions()];
    if (v.end) actions.push(v.end);
    return Menu.popup([
      ...actions.map(action => ({ label: action.label, disabled: action.disabled,
        onSelect: () => { if (view() === v) action.run(); } })),
      { type: "separator" },
      { label: t("workspace.paneSplitRight"), onSelect: () => A.split(props.id, "Right") },
      { label: t("workspace.paneSplitDown"), onSelect: () => A.split(props.id, "Down") },
      { label: t(zoomed() ? "workspace.paneUnzoom" : "workspace.paneZoom"), disabled: !multi(), onSelect: () => A.zoom(props.id) },
      { label: t("workspace.paneClose"), onSelect: () => requestClosePane(props.id) },
    ]);
  };
  const headerShown = () => {
    // The pane holding the window's buttons keeps its header.
    if ((props.trailingInset ?? 0) > 0 || (props.leadingInset ?? 0) > 0) return true;
    const b = settings().paneHeaderBehavior;
    if (b === "hidden") return false;
    // Rex: the focused pane keeps its header; the others show it on hover.
    if (b === "showOnHover") return focused() || hovered();
    return true;
  };
  const dim = () => {
    const fade = settings().fadeInactive;
    const content = fade === "content" || fade === "surfaceAndContent";
    let d = 0;
    if (content && multi() && !focused() && !zoomed()) d = 0.15;
    if (settings().fadeForInactiveWindows && !windowFocused()) d = Math.max(d, 0.18);
    if (find()?.pane === props.id) d = Math.max(d, 0.15);
    // Behind a dialog the terminals recede: the dialog is see-through, and
    // their text would otherwise read through it.
    if (dialogsOpen() > 0) d = Math.max(d, 0.7);
    return d;
  };
  // Dim the ground gently so light themes retain their contrast in Find.
  // Rex: the focused pane stands out as a whole on the theme's own ground
  // (the darkest in a dark theme, the lightest in a light one); the others
  // sit a step toward the text colour (with several panes and Fade inactive
  // panes ▸ surface).
  const faded = () => !focused() && multi() && settings().fadeInactive.startsWith("surface");
  const paneTheme = () => {
    const t = terminalTheme();
    if (find()?.pane === props.id) return { ...t, background: shaded(t.background) };
    // In dark themes, lift inactive panes a tiny step lighter so the focused
    // pane stays the deepest ground (Rex: #12151a → #171a1e). In light themes,
    // keep the warm pane ground clean instead of mixing black (which turns
    // light tinted themes like Buttercream Diner muddy grey); inactive panes
    // stay distinguished by their dimmed header/content.
    if (faded() && darkGround(t.background)) return { ...t, background: mix(t.background, "#ffffff", 0.02) };
    return t;
  };
  const paneGround = () => {
    const bg = paneTheme().background;
    const alpha = darkGround(bg) ? glassAlpha.pane : glassAlpha.paneLight;
    return windowFocused() && alpha < 1 ? translucent(bg, alpha) : bg;
  };
  /** Ringed as the active pane (Settings ▸ Interface ▸ Panes). */
  const lit = () => focused() && multi() && settings().highlightActiveEdges;
  const lineHeight = () => BASE_LINE * (1 + settings().lineHeight / 100);

  return (
    <View
      testID={props.floating ? "pane-float" : `pane-${props.id}`}
      class={`absolute overflow-hidden ${
        props.floating ? "rounded-(--radius-pane) border" : compact() ? "" : `rounded-(--radius-pane) ${glassOn() ? "p-px" : "border"}`
      } ${lit() ? "border-ring" : focused() && multi() ? "border-pane-border-active" : "border-pane-border"}`}
      style={{
        left: props.x,
        top: props.y,
        width: props.w,
        height: props.h,
        display: props.visible ? "flex" : "none",
        flexDirection: "column",
        // The pane's own theme ground (header and terminal share one surface).
        // A float covers what is under it: never see-through.
        backgroundColor: glassOn() && !props.floating ? paneGround() : paneTheme().background,
        // Its edge is light and shade, not a border (see `paneGlassEdge`).
        // (Compact: none; the hairlines between panes are the gaps. While
        // the sidebar slides, `SlidingEdges`: resized as it animates, this one
        // shows as a grey line.)
        boxShadow: props.floating
          ? shadow.dialog
          : glassOn() && !compact()
            ? lit()
              ? `inset 0 0 0 1px ${color("ring")}`
              : panesSliding()
                ? paneGlassOutline()
                : focused() && multi()
                  ? `inset 0 0 0 1px ${color("pane-border-active")}, ${paneGlassEdge()}`
                  : paneGlassEdge()
            : undefined,
        backgroundImage: glassOn() && !compact() && !lit() && !props.floating && !panesSliding() ? paneGlassGlow(props.h) : undefined,
      }}
      onMouseEnter={() => {
        overPane.set(true);
        if (settings().focusFollowsMouse && !focused() && !dividing()) A.focusPane(props.id);
      }}
      // Back from the terminal onto the header: no new enter, but moves.
      onMouseMove={() => {
        if (!overPane()) overPane.set(true);
      }}
      onMouseLeave={() => overPane.set(false)}
    >
      {headerShown() ? (
        <View
          class="flex-row items-center pl-3 pr-1.5 gap-1.5 overflow-hidden"
          style={{
            height: HEADER,
            paddingLeft: 12 + (props.leadingInset ?? 0),
            marginRight: props.trailingInset ?? 0,
            opacity: !focused() && multi() && settings().fadeInactive.startsWith("surface") ? 0.75 : 1,
          }}
          testID="pane-header"
          // At the window's top the header is its title bar: the free space
          // around the title and the buttons (the traffic lights' corner
          // too) drags the window, a click there still focuses the pane.
          desktop={{ windowDrag: props.titleBar ? true : undefined }}
          onPress={() => A.focusPane(props.id)}
          onContextMenu={() => void paneMenu()}
        >
          {/* The title: what the pane drags by (elsewhere, Super-drag on the
              terminal), lit on hover (Rex). A lone pane has nowhere to go:
              its title drags the window as the rest of the header does. */}
          <View
            testID="pane-title"
            tooltip={tooltip(paneTooltip(info()), "bottom")}
            class={`flex-row items-center gap-1.5 h-6 px-1.5 -ml-1.5 rounded-[6px] overflow-hidden shrink ${multi() ? (glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover") : ""}`}
            style={colorTransition()}
            desktop={{ windowDrag: multi() ? false : props.titleBar ? true : undefined }}
            onPress={() => A.focusPane(props.id)}
            onPressDown={(e: any) => {
              const p = e?.pagePosition ?? e?.position;
              if (p && multi()) props.onDragStart?.(props.id, { x: p.x, y: p.y });
            }}
            // The drag's own end says where it was released (mouse moves need
            // not reach the area while a button is held).
            onPanStart={(e) => {
              if (multi()) props.onDragStart?.(props.id, e.origin, true);
            }}
            onPanEnd={(e) => {
              if (!e.cancelled) props.onDragEnd?.({ x: e.origin.x + e.translation.x, y: e.origin.y + e.translation.y });
            }}
          >
            <ProgramGlyph pane={info()} kind={view()?.program()} size={13} tone={!focused() && multi() ? "fg-secondary" : "foreground"} />
            <TitleLabel fit strong={focused()} muted={!focused() && multi()} class="shrink" parts={title()} />
          </View>
          <View class="flex-1" />
          {!view() && headerRoom() >= 206 && info()?.progress != null ? <Text class="text-[11px] text-fg-muted">{`${info()!.progress}%`}</Text> : null}
          {/* Rex: the pane's buttons show on the focused pane, and on a hovered one. */}
          {headerRoom() >= fullWidth() && (focused() || hovered()) ? (
            // No gap: the 24 pt buttons are 24 pt apart (Rex).
            <View class="flex-row items-center">
              <Each of={viewActions()} key={a => a.id}>
                {a => <IconButton testID={a().id} variant="pane" hintSide="bottom" hintAlign="end"
                  icon={a().icon} label={a().label} pressed={a().pressed} disabled={a().disabled}
                  onPress={() => a().run()} />}
              </Each>
              <IconButton testID="pane-split-right" variant="pane" hintSide="bottom" hintAlign="end" icon="splitRight" label={labelWith(t("workspace.paneSplitRight"), "pane.splitRight")} onPress={() => A.split(props.id, "Right")} />
              <IconButton testID="pane-split-down" variant="pane" hintSide="bottom" hintAlign="end" icon="splitDown" label={labelWith(t("workspace.paneSplitDown"), "pane.splitDown")} onPress={() => A.split(props.id, "Down")} />
              <IconButton
                variant="pane"
                hintSide="bottom"
                hintAlign="end"
                icon={zoomed() ? "unzoom" : "zoom"}
                size={12.5}
                active={zoomed()}
                label={labelWith(zoomed() ? t("workspace.paneUnzoom") : t("workspace.paneZoom"), "pane.zoom")}
                disabled={!multi()}
                onPress={() => A.zoom(props.id)}
              />
              {/* The close glyph should not replace the editor or terminal as
                  the native alert's return-focus target. */}
              {view()?.end && !view()?.dedicated ? (
                <IconButton testID={view()!.end!.id} focusable={false} variant="pane" hintSide="bottom" hintAlign="end"
                  icon="close" label={view()!.end!.label} onPress={() => view()?.end?.run()} />
              ) : (
                <IconButton testID="pane-close" focusable={false} variant="pane" hintSide="bottom" hintAlign="end"
                  icon="close" label={labelWith(t("workspace.paneClose"), "pane.close")}
                  disabled={!multi() && !view()?.dedicated} onPress={() => requestClosePane(props.id)} />
              )}
            </View>
          ) : null}
          {/* A narrow split can fit a menu but not four pane actions. */}
          {headerRoom() >= 78 && headerRoom() < fullWidth() && (focused() || hovered()) ? (
            <View class="flex-row items-center">
              {view() && headerRoom() >= 126 ? (
                <Each of={viewActions().filter(a => a.compact).slice(0, 1)} key={a => a.id}>
                  {a => <IconButton testID={a().id} variant="pane" hintSide="bottom" icon={a().icon} label={a().label}
                    disabled={a().disabled} pressed={a().pressed} onPress={() => a().run()} />}
                </Each>
              ) : null}
              <IconButton variant="pane" icon="dots" label={t("workspace.paneActions")} testID="pane-actions"
                onPress={() => void paneMenu()} />
            </View>
          ) : null}
        </View>
      ) : null}
      <Each of={view() ? [view()!] : []} key={v => v.key}>
        {v => (
          <View class="flex-1 min-w-0 min-h-0" onPressDown={() => {
            if (!focused()) void A.focusPane(props.id);
            else acknowledgeSource(props.id, "view");
          }}>
            {v().render()}
          </View>
        )}
      </Each>
      <If when={!view()}>{() => (
      <NexTerminal
        ref={(r) => {
          ref = r;
          registerTerminal(props.id, r);
          // A pane focused before its terminal was made (a float just
          // opened, a pane just floated): the area's focus effect found no
          // terminal (or the one it left), so take the keyboard now.
          const free = () => focused() && !dialogsOpen() && !panesCovered();
          if (r && untracked(free)) setTimeout(() => untracked(free) && r.focus(), 0);
        }}
        class="flex-1"
        pane={props.id}
        theme={paneTheme()}
        fontFamily={terminalFamilies(settings().fontFamily, settings().fallbackFonts)}
        fontSize={settings().fontSize}
        lineHeight={lineHeight()}
        letterSpacing={settings().characterSpacing}
        paddingX={settings().paddingX}
        paddingY={settings().paddingY}
        cursorShape={settings().cursorStyle}
        cursorBlink={blinkPeriod(settings().cursorBlink) > 0}
        cursorBlinkMs={blinkPeriod(settings().cursorBlink)}
        cursorThickness={settings().cursorThickness}
        cursorRounded={settings().cursorRounded}
        forceCursorStyle={settings().forceCursorStyle}
        cursorGlide={settings().cursorSmoothMovement ? duration(motion.cursor) : 0}
        optionAsAlt={settings().optionAsAlt}
        smoothScrolling={settings().smoothScrolling}
        active={focused()}
        dim={dim()}
        backgroundOpacity={glassOn() ? 0 : 1}
        search={find()?.pane === props.id ? find()!.query : null}
        searchRegex={find()?.regex ?? false}
        copyOnSelect={settings().copyOnSelect}
        // Omarchy's Super-drag: anywhere on the terminal, Super (or its
        // stand-in) held, the pane moves as its header does.
        paneDragModifier={multi() && settings().superKey !== "shift" ? settings().superKey : null}
        onPaneDrag={(e: { phase: string; x: number; y: number }) => {
          const at = { x: e.x, y: e.y };
          if (e.phase === "start") props.onDragStart?.(props.id, at, true);
          else if (e.phase === "move") props.onDragMove?.(at);
          else props.onDragEnd?.(at);
        }}
        testID="pane-terminal"
        onHover={(e: { hovered: boolean }) => overTerminal.set(e.hovered)}
        accessibilityLabel={t("workspace.terminalLabel", { title: paneTitle(info()) })}
        onPress={() => {
          pressedPane = props.id;
          if (!focused()) A.focusPane(props.id);
          if (overlay()) overlay.set(null);
        }}
        onFocusChange={(e) => {
          if (e.focused) terminalFocused.set(props.id);
          else if (terminalFocused() === props.id) terminalFocused.set(null);
          // The keyboard arrived here, but the tab's focused pane is
          // another: a late focus event from an earlier `focus()`, or a
          // restore after an overlay. The server's focused pane is the
          // truth (a press moves it), so the keyboard goes back there.
          // Moving the server's focus from here instead made a float and
          // the tiled pane under it trade the keyboard back and forth
          // without end (#113).
          if (e.focused && !focused()) {
            setTimeout(() => {
              const p = focusedPaneId();
              if (p == null || p === props.id || pressedPane === props.id) return;
              if (!dialogsOpen() && !panesCovered()) terminalRef(p)?.focus();
            }, 0);
          }
        }}
        onContextMenu={async () => {
          const has = !!(await ref?.hasSelection());
          terminalMenu(props.id, has, !has && !!(await ref?.tracksMouse()));
        }}
        onSelectionChange={(e) => selectedPanes.update((m) => ({ ...m, [props.id]: e.selected }))}
        onCopy={(e) => {
          if (settings().copyOnSelect) Clipboard.writeText(e.text);
        }}
        openLinks={settings().linkHandling !== "neverOpen"}
        onOpenLink={(e) => openLink(e.url)}
        onOpenFile={openFile}
        onFileDrag={(e: { over: boolean }) => {
          filesOver.set(e.over);
          if (e.over) {
            pressedPane = props.id;
            if (!focused()) A.focusPane(props.id);
          }
        }}
        onSearchResults={(e) => find.update((f) => (f && f.pane === props.id ? { ...f, count: e.count, current: e.current } : f))}
      />
      )}</If>
      {/* Where files dragged in will go. */}
      {filesOver() ? <View testID="pane-file-drop" class="pointer-events-none absolute inset-0 rounded-(--radius-pane) border-2 border-ring" /> : null}
      {glassOn() && !compact() && !lit() && !props.floating && panesSliding() ? <SlidingEdges ground={paneTheme().background} /> : null}
    </View>
  );
}

function labelWith(title: string, id: string): string {
  const s = shortcutLabel(shortcutOf(id));
  return s ? `${title} (${s})` : title;
}

function openLink(url: string) {
  const mode = settings().linkHandling;
  if (mode === "neverOpen" || /^file:/i.test(url.trimStart())) return;
  if (mode === "alwaysOpen" || /^https?:/i.test(url)) {
    openUrl(url);
    return;
  }
  showToast({ kind: "info", title: t("workspace.openLinkTitle"), body: url, action: { label: t("common.open"), run: () => openUrl(url) } }, 8000);
}

/** A pane's glass edge (`paneGlassEdge` and its glow) while an animation
 * moves it: that one's inset shadows flash, bright grey, wherever the pane
 * is between two pixels. Lines and curved borders don't. The lines are
 * opaque and lie over the corners' ends, by a pixel: as the pane is resized
 * they overlap by one more now and then, and light added up would show. */
function SlidingEdges(props: { ground: string }) {
  const r = radius.pane;
  const dark = () => appearance() === "dark";
  const light = (alpha: number) => `rgba(255,255,255,${alpha})`;
  // The light over the ground, not their mix: the display converts that to
  // another shade than the one the light at rest has.
  const line = (style: object, alpha: number) => (
    <View class="absolute" style={{ ...style, backgroundColor: props.ground, pointerEvents: "none" }}>
      <View class="absolute inset-0" style={{ backgroundColor: light(alpha) }} />
    </View>
  );
  const glow = (y: "top" | "bottom") => (
    <View class="absolute left-0 right-0" style={{ [y]: 0, height: GLOW_DEPTH, backgroundImage: glassGlow(y === "top" ? "to bottom" : "to top", GLOW_DEPTH), pointerEvents: "none" }} />
  );
  // A corner of a small pane: the edge's light all along the curve, and the
  // top's or bottom's own, which gives out toward the side (as measured
  // beside the edge at rest: within 8 of 255 levels).
  const corner = (x: "left" | "right", y: "top" | "bottom") => {
    // A point past the pane, whose own rounding ends it: ended there itself
    // too, it would be smoothed twice, and darker.
    const arc = (style: object) => <View class="absolute" style={{ [x]: -1, [y]: -1, width: 4 * r, height: 4 * r, borderRadius: r + 1, borderWidth: 2, ...style }} />;
    return (
      <View class="absolute overflow-hidden" style={{ [x]: 0, [y]: 0, width: r, height: r, pointerEvents: "none" }}>
        {arc({ borderColor: light(0.04) })}
        {arc({ borderColor: light(y === "top" ? 0.105 : 0.147), maskImage: `linear-gradient(${y === "top" ? "to bottom" : "to top"}, black 4%, rgba(0,0,0,0.6) 16%, transparent 34%)` })}
      </View>
    );
  };
  return (
    <>
      {dark() ? (
        <>
          {glow("top")}
          {glow("bottom")}
          {corner("left", "top")}
          {corner("right", "top")}
          {corner("left", "bottom")}
          {corner("right", "bottom")}
          {line({ left: 0, width: 1, top: r - 1, bottom: r - 1 }, 0.04)}
          {line({ right: 0, width: 1, top: r - 1, bottom: r - 1 }, 0.04)}
        </>
      ) : null}
      {line({ top: 0, height: 1, left: r - 1, right: r - 1 }, dark() ? 0.165 : 0.45)}
      {line({ bottom: 0, height: 1, left: r - 1, right: r - 1 }, dark() ? 0.22 : 0.45)}
    </>
  );
}

function Divider(props: { d: DividerRect; onDragStart: (d: DividerRect, at: number) => void }) {
  const horizontal = () => props.d.axis === "Horizontal";
  return (
    <View
      testID={`divider-${props.d.path.join(".")}-${props.d.index}`}
      class="absolute"
      style={{ left: props.d.x, top: props.d.y, width: props.d.w, height: props.d.h, cursor: horizontal() ? "col-resize" : "row-resize" }}
      onPressDown={(e: any) => props.onDragStart(props.d, horizontal() ? e.pagePosition?.x ?? e.position.x : e.pagePosition?.y ?? e.position.y)}
      onPress={(e) => {
        // A double press balances the split, as Rex does.
        if (e.clickCount === 2) A.balance(currentTab()!.id);
      }}
    >
      {/* Compact: the 1 pt gap between panes is drawn as a hairline, or
          over the window's material the panes would run into each other. */}
      {settings().paneStyle === "compact" ? (
        <View
          // The sidebar's edge's colour: a quiet line, not the glass's bright rim.
          class="absolute bg-pane-border"
          style={
            horizontal()
              ? { left: props.d.w / 2 - 0.5, top: 0, width: 1, height: props.d.h }
              : { top: props.d.h / 2 - 0.5, left: 0, height: 1, width: props.d.w }
          }
        />
      ) : null}
    </View>
  );
}

/** A session whose tabs were all moved to others (Rex keeps it). Where the
 * panes' headers are the title bar, its top is. */
function EmptySession(props: { titleBar?: boolean }) {
  const hiddenTabs = () => model().sessions.some(s => s.id === currentSession()?.id && s.tabs.length > 0);
  return (
    <View testID="empty-session" class="absolute inset-0">
      <View style={{ height: HEADER }} desktop={{ windowDrag: props.titleBar ? true : undefined }} />
      <View class="flex-1 items-center justify-center gap-3" style={{ paddingBottom: HEADER }}>
        <Text class="text-[13px] text-fg-muted">{hiddenTabs() ? t("workspace.noTabsInGroup") : t("workspace.noTabsInSession")}</Text>
        <Button testID="empty-session-new-tab" label={t("palette.newTab")} onPress={() => void A.newTab()} />
      </View>
    </View>
  );
}

export function PaneArea(props: { leadingInset?: number; titleBar?: boolean }) {
  const measured = signal({ w: 0, h: 0, room: false });
  // The title bar belongs to the window. A thin rightmost split can
  // be narrower than the system buttons, so reserve their overlap in
  // every top-row header, without changing a single terminal's width.
  const buttonsWidth = WorkspaceButtonsInset();
  // As the sidebar starts to slide, the size the area is about to have: told
  // only once laid out, the panes would keep their old one into the slide
  // and run past the window's edge.
  const size = computed(() => {
    const { w, h, room } = measured();
    if (w === 0 || room === sidebarRoom()) return { w, h };
    const by = sidebarRoomTakes();
    return room ? { w: w + by.w, h: h + by.h } : { w: w - by.w, h: h - by.h };
  });
  const drag = signal<{ d: DividerRect; start: number; shares: number[] } | null>(null);
  // Docking: a pane dragged by its header onto another pane's edge (beside
  // it there) or middle (swap). Points are the area's: the page's less the
  // area's place on the page, measured as the drag starts.
  let areaRef: any;
  const origin = { x: 0, y: 0 };
  const dock = signal<{
    pane: number;
    start: { x: number; y: number };
    /** Moving: a pan began, or the press went 6 pt. */
    started: boolean;
    at: { x: number; y: number } | null;
    target: number | null;
    zone: DockZone | null;
  } | null>(null);
  const dragging = computed(() => !!dock()?.started);
  let tabDrop: { key: string; tab: number | null } | null = null;
  // Past the pane area's edge only the window hears the pointer: it hands
  // its moves and the release here.
  cleanup(setPaneDragHandlers((p) => moveDock(p), () => (dock() ? endDock() : undefined)));
  const startDock = (pane: number, at: { x: number; y: number }, started = false) => {
    // A press and its pan both start it: the first one counts; the pan
    // says it moves (the pane lights at once).
    const d = dock();
    if (d?.pane === pane) {
      if (started && !d.started) dock.set({ ...d, started: true });
      return;
    }
    dock.set({ pane, start: at, started, at: null, target: null, zone: null });
    void measureTabTargets();
    void areaRef?.measure?.().then((m: any) => {
      if (m) {
        origin.x = m.pagePosition.x;
        origin.y = m.pagePosition.y;
      }
    });
  };
  const moveDock = (page: { x: number; y: number }) => {
    const d = dock();
    if (!d) return;
    // A press that has not moved 6 pt is a click on the header.
    if (!d.started && Math.hypot(page.x - d.start.x, page.y - d.start.y) < 6) return;
    const at = { x: page.x - origin.x, y: page.y - origin.y };
    const hit = rects().panes.find((r) => r.id !== d.pane && at.x >= r.x && at.x < r.x + r.w && at.y >= r.y && at.y < r.y + r.h);
    const target = hit?.id ?? null;
    const zone = hit ? dockZone(hit, at) : null;
    // Off the panes: a tab (into it), or the tab bar (a tab of its own);
    // never the pane's own tab.
    const tabHit = hit ? null : tabTargetAt(page);
    tabDropKey.set(tabHit && tabHit.tab !== tab()?.id ? tabHit.key : null);
    tabDrop = tabHit && tabHit.tab !== tab()?.id ? tabHit : null;
    // Lit somewhere new (a zone, or the dragged pane again) from somewhere
    // lit: the highlight glides there (its frame is layout, which only a
    // layout animation moves; a style transition can't).
    const lit = (z: DockZone | null, t: number | null, p: { x: number; y: number } | null) =>
      z ? `${t}:${z}` : overOwn({ pane: d.pane, at: p }) ? "own" : null;
    const was = lit(d.zone, d.target, d.at);
    const now = lit(zone, target, at);
    if (was && now && was !== now) {
      LayoutAnimation.configureNext(LayoutAnimation.create(duration(motion.popover), "easeInEaseOut", "opacity"));
    }
    dock.set({ ...d, started: true, at, target, zone });
  };
  // The dragged pane's own frame (all of the area while it is zoomed).
  const ownRect = (pane: number) =>
    tab()?.zoomed === pane ? { x: 0, y: 0, w: size().w, h: size().h } : rects().panes.find((p) => p.id === pane);
  // The pointer is still over the dragged pane (or hasn't moved yet).
  const overOwn = (d: { pane: number; at: { x: number; y: number } | null }) => {
    const r = ownRect(d.pane);
    return !!r && (!d.at || (d.at.x >= r.x && d.at.x < r.x + r.w && d.at.y >= r.y && d.at.y < r.y + r.h));
  };
  const endDock = () => {
    const d = dock();
    dock.set(null);
    const into = tabDrop;
    tabDrop = null;
    tabDropKey.set(null);
    if (d?.started && into) {
      void A.movePaneToTab(d.pane, into.tab);
      return;
    }
    if (!d?.started || d.target == null || !d.zone) return;
    if (d.zone === "Center") void A.swapPanes(d.pane, d.target);
    else void A.dockPane(d.pane, d.target, d.zone);
  };
  const tab = currentTab;
  const gap = () => (settings().paneStyle === "compact" ? 1 : 8);
  const layout = computed(() => {
    const t = tab();
    if (!t) return null;
    const dr = drag();
    return dr ? withShares(t.layout, dr.d.path, dr.shares) : t.layout;
  });
  const rects = computed(() => {
    const l = layout();
    const { w, h } = size();
    if (!l || w === 0) return { panes: [], dividers: [] };
    return computeRects(l, 0, 0, w, h, gap());
  });
  const floats = computed(() => tab()?.floats ?? []);
  const searchPane = computed(() => find()?.pane);
  const searchAnchor = computed(() => {
    const pane = searchPane();
    if (pane == null) return null;
    const b = floats().find(f => f.pane === pane && !f.minimized)?.bounds;
    const { w, h } = size();
    return b ? { x: b[0] * w, y: b[1] * h, w: b[2] * w } : ownRect(pane);
  });
  const paneIds = computed(() => {
    const t = tab();
    return t ? layoutPanes(t.layout) : [];
  });

  // The focused pane's terminal takes the keyboard whenever focus moves
  // and nothing over the panes (an overlay, the onboarding) has it.
  effect(() => {
    const p = focusedPaneId();
    // The server has answered (or moved the focus itself): a press waits
    // no longer.
    pressedPane = null;
    if (p == null || paneInputCovered()) return;
    untracked(() => {
      if (panesCovered()) return;
      setTimeout(() => { if (p === focusedPaneId() && !dialogsOpen() && !panesCovered()) terminalRef(p)?.focus(); }, 0);
    });
  });

  // Keep Escape in the foreground plugin, without stealing it from a
  // terminal, its IME, the Inspector, a file preview or a modal.
  effect(() => {
    const id = focusedPaneId();
    const view = id == null ? undefined : visibleView(id);
    if (!view || view.composing() || !windowFocused() || workspaceInputCovered() || dialogsOpen() || confirmClose()) return;
    cleanup(keymap.bind("escape", () => { view.dismiss("escape"); }, { when: "always", overFocused: true }));
  });

  // Also acknowledge unacknowledged terminal/view reports when the window
  // regains focus or a hidden in-pane view is revealed on the focused pane,
  // without subscribing to `activity()` directly so live reports aren't
  // swallowed before Inbox/Sidebar observe them.
  effect(() => {
    const win = windowFocused();
    const p = focusedPaneId();
    const shown = p != null && !!visibleView(p);
    if (p == null || !win || workspaceInputCovered() || dialogsOpen()) return;
    untracked(() => acknowledgeSource(p, shown ? "view" : "terminal"));
  });

  return (
    <View
      testID="pane-area"
      class="flex-1"
      ref={(r: any) => (areaRef = r)}
      onLayout={(e) => measured.set({ w: e.bounds.size.width, h: e.bounds.size.height, room: untracked(sidebarRoom) })}
      onMouseMove={(e: any) => {
        if (dock()) return moveDock(e.pagePosition ?? e.position);
        const dr = drag();
        if (!dr) return;
        const pos = dr.d.axis === "Horizontal" ? e.pagePosition?.x ?? e.position.x : e.pagePosition?.y ?? e.position.y;
        const shares = dragShares(dr.d.shares, dr.d.index, pos - dr.start, dr.d.length, 60);
        drag.set({ ...dr, shares });
      }}
      onMouseUp={() => {
        if (dock()) return endDock();
        const dr = drag();
        const t = tab();
        if (dr && t) A.setShares(t.id, dr.d.path, dr.shares);
        drag.set(null);
        dividing.set(false);
      }}
    >
      {currentSession() && !tab() ? <EmptySession titleBar={props.titleBar} /> : null}
      <Each of={paneIds()} key={(id) => id}>
        {(id) => {
          const r = () => rects().panes.find((p) => p.id === id());
          const z = () => tab()?.zoomed;
          const visible = () => !z() || z() === id();
          const trailingInset = () => {
            const rect = r();
            if (z()) return buttonsWidth();
            if (!rect || rect.y !== 0) return 0;
            return Math.max(0, buttonsWidth() - (size().w - rect.x - rect.w));
          };
          return (
            <PaneCard
              id={id()}
              tab={tab()!}
              x={z() ? 0 : (r()?.x ?? 0)}
              y={z() ? 0 : (r()?.y ?? 0)}
              w={z() ? size().w : (r()?.w ?? 0)}
              h={z() ? size().h : (r()?.h ?? 0)}
              visible={visible() && !!r()}
              onDragStart={startDock}
              onDragMove={moveDock}
              onDragEnd={(at) => {
                moveDock(at);
                endDock();
              }}
              trailingInset={trailingInset()}
              // The top row's headers are the window's title bar.
              titleBar={!!props.titleBar && (!!z() || (r()?.y ?? 1) === 0)}
              // The pane at the top left keeps clear of macOS's traffic lights.
              leadingInset={(props.leadingInset ?? 0) > 0 && (z() || ((r()?.y ?? 1) === 0 && (r()?.x ?? 1) === 0)) ? props.leadingInset : 0}
            />
          );
        }}
      </Each>
      {tab()?.zoomed == null ? (
        <Each of={rects().dividers} key={(d) => `${d.path.join(".")}:${d.index}`}>
          {(d) => (
            <Divider
              d={d()}
              onDragStart={(dd, at) => {
                dividing.set(true);
                drag.set({ d: dd, start: at, shares: dd.shares });
              }}
            />
          )}
        </Each>
      ) : null}
      {/* Floating panes, above the split and its dividers, last on top. */}
      <Each of={floats()} key={(f) => f.pane}>
        {(f) => {
          const b = () => f().bounds;
          return (
            <PaneCard
              id={f().pane}
              tab={tab()!}
              x={Math.round(b()[0] * size().w)}
              y={Math.round(b()[1] * size().h)}
              w={Math.round(b()[2] * size().w)}
              h={Math.round(b()[3] * size().h)}
              visible={!f().minimized && size().w > 0}
              floating
            />
          );
        }}
      </Each>
      <If when={searchAnchor() != null}>
        <FindBar pane={searchPane()!} anchor={searchAnchor()!} area={size()} />
      </If>
      {/* Made once per drag, then moved: its frame animates between zones.
          The dragged pane lights as the drag starts, and while the pointer
          stays over it. */}
      {dragging() ? (
        <DockHighlight
          rect={() => {
            const d = dock();
            if (!d) return null;
            const r = d.target != null ? rects().panes.find((p) => p.id === d.target) : undefined;
            if (r && d.zone) return zoneRect(r, d.zone);
            return (overOwn(d) && ownRect(d.pane)) || null;
          }}
        />
      ) : null}
    </View>
  );
}

/** While the first session starts: over the whole window, in its middle.
 * Nex's mark breathing, its name, and three dots stepping in turn; it rises
 * in as it comes. */
export function EmptyState() {
  const shown = signal(false);
  setTimeout(() => shown.set(true), 16);
  return (
    <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
      <View
        class="items-center gap-3"
        style={{ ...popTransition(), opacity: shown() ? 1 : 0, transform: shown() ? "scale(1)" : "scale(0.94)" }}
      >
        <View style={{ animationName: "pulse", animationDuration: "2.4s", animationTimingFunction: "ease-in-out", animationIterationCount: "infinite" }}>
          <AppMark size={56} />
        </View>
        <View class="items-center gap-1">
          <Text class="text-[15px] font-bold text-foreground">OMG</Text>
          <Text class="text-[13px] text-fg-muted">Starting a shell…</Text>
        </View>
        <View class="flex-row gap-1.5 mt-1">
          {[0, 1, 2].map((i) => (
            <View
              class="w-1.5 h-1.5 rounded-full bg-fg-muted"
              style={{ animationName: "bounce", animationDuration: "1s", animationDelay: `${i * 160}ms`, animationIterationCount: "infinite" }}
            />
          ))}
        </View>
      </View>
    </View>
  );
}

export { unregisterTerminal, settingsOpen, appearance };

/** Where on a pane a dragged pane goes: beside it on an edge, or in its
 * place (swapped) in the middle. */
type DockZone = "Left" | "Right" | "Up" | "Down" | "Center";

/** The zone of `r` under `at`: its middle third swaps, else the nearest edge. */
function dockZone(r: { x: number; y: number; w: number; h: number }, at: { x: number; y: number }): DockZone {
  const fx = (at.x - r.x) / r.w;
  const fy = (at.y - r.y) / r.h;
  if (fx > 0.3 && fx < 0.7 && fy > 0.3 && fy < 0.7) return "Center";
  const edges: [DockZone, number][] = [
    ["Left", fx],
    ["Right", 1 - fx],
    ["Up", fy],
    ["Down", 1 - fy],
  ];
  return edges.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}

/** The part of `r` a zone covers: its half on that side, or all of it. */
function zoneRect(r: { x: number; y: number; w: number; h: number }, z: DockZone) {
  switch (z) {
    case "Left":
      return { x: r.x, y: r.y, w: r.w / 2, h: r.h };
    case "Right":
      return { x: r.x + r.w / 2, y: r.y, w: r.w / 2, h: r.h };
    case "Up":
      return { x: r.x, y: r.y, w: r.w, h: r.h / 2 };
    case "Down":
      return { x: r.x, y: r.y + r.h / 2, w: r.w, h: r.h / 2 };
    default:
      return r;
  }
}

/** Where the dragged pane would go: the accent over that part of the target.
 * One view for the whole drag: moving between zones animates its frame; with
 * no target it fades where it was. */
function DockHighlight(props: { rect: () => { x: number; y: number; w: number; h: number } | null }) {
  let last = { x: 0, y: 0, w: 0, h: 0 };
  const rect = () => {
    const r = props.rect();
    if (r) last = r;
    return last;
  };
  return (
    <View
      testID="pane-dock-highlight"
      class="absolute rounded-(--radius-pane) border-2 border-ring"
      style={{
        pointerEvents: "none",
        left: rect().x + 3,
        top: rect().y + 3,
        width: Math.max(0, rect().w - 6),
        height: Math.max(0, rect().h - 6),
        opacity: props.rect() ? 1 : 0,
        backgroundColor: translucent(color("ring"), 0.22),
        transitionProperty: "opacity",
        transitionDuration: duration(motion.popover),
        transitionTimingFunction: motion.easeOut,
      }}
    />
  );
}
