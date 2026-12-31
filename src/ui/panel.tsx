// Popover chrome shared by the Session Switcher, Command Palette, Activity
// and Find. Reserve saturated colour for the active edge and status marks.

import { cleanup, computed, context, effect, keymap, reduceMotion, Scroll, signal, Text, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import type { InputRef } from "nsh";
import { Icon, type IconTone } from "./icon";
import { IconButton } from "./button";
import { tooltip } from "./tooltip";
import { color, duration, motion, paneGlassEdge, popTransition, shadow, size } from "./tokens";
import { frosted, glassOn, translucent } from "./glass";
export { Keycap } from "./marks";
import type { IconName } from "./icons";

/** Where a panel comes in from. */
const ENTER_FROM = { zoomIn: "scale(0.9)", fadeInDown: "translateY(-16px)", fadeInUp: "translateY(16px)", none: "none" };

export function PanelFrame(props: {
  width?: number;
  class?: string;
  style?: any;
  children?: JSX.Element;
  testID?: string;
  /** How it appears: a quick zoom by default (Animation style decides how quick). */
  enter?: "zoomIn" | "fadeInDown" | "fadeInUp" | "none";
  /** Its lift: a popover's (default), a dialog's, a little higher, or a
   * notice's, whose glass is clearer and has a pane's lit edge. */
  elevation?: "popover" | "dialog" | "toast";
  /** Corner radius in points; Rex's panel radius when omitted. */
  radius?: number;
}) {
  const enter = props.enter ?? "zoomIn";
  // Drawn unseen, then let in by a transition: a motion can start a frame
  // after the view is drawn, which showed the panel whole for that frame.
  const still = enter === "none" || reduceMotion() || duration(motion.popover) === 0;
  const shown = signal(still);
  if (!still) {
    const timer = setTimeout(() => shown.set(true), 16);
    cleanup(() => clearTimeout(timer));
  }
  return (
    <View
      testID={props.testID}
      class={`rounded-(--radius-panel) ${props.class ?? ""}`}
      style={{
        width: props.width,
        ...(props.radius != null ? { borderRadius: props.radius } : {}),
        boxShadow: glassOn() ? shadow.glass : props.elevation === "dialog" ? shadow.dialog : shadow.panel,
        opacity: shown() ? 1 : 0,
        transform: shown() ? "none" : ENTER_FROM[enter],
        ...(still ? {} : popTransition()),
        ...props.style,
      }}
    >
      {/* Frosted in both styles: what is behind blurs under a wash of the
          panel colour (nearly opaque in Classic, clearer under Glass). One
          edge only: Classic's border; under Glass the material's own rim and
          the shadow's hairline. */}
      <View
        class={`rounded-(--radius-panel) p-1.5 overflow-hidden ${glassOn() ? "" : "border border-panel-border"}`}
        style={{
          ...frosted(color("panel"), props.elevation),
          ...(glassOn() && props.elevation === "toast" ? { boxShadow: paneGlassEdge(true) } : {}),
          ...(props.radius != null ? { borderRadius: props.radius } : {}),
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

export function PanelSearch(props: {
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  onSubmit?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  /** Focus the field when it appears (default); lists that own the keys pass false. */
  autoFocus?: boolean;
  icon?: IconName;
  ref?: (r: InputRef) => void;
  capsule?: boolean;
  alt?: boolean;
  /** The panel's own header (palette, switcher): no field of its own, the
   * full width of the panel, a hairline under it, as the footer has one
   * over it; the glass or panel shows through. */
  header?: boolean;
  testID?: string;
  trailing?: JSX.Element;
}) {
  let field: InputRef | undefined;
  const input = (size: string) => (
    <Input
      ref={r => { field = r; props.ref?.(r); }}
      testID={props.testID}
      accessibilityLabel={props.placeholder}
      class={`flex-1 min-w-0 ${size} text-foreground`}
      style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
      placeholder={props.placeholder}
      value={props.value}
      autoFocus={props.autoFocus ?? true}
      autoCorrect={false}
      autoCapitalize="none"
      submitBehavior="submit"
      onChange={(e) => props.onChange(e.value)}
      onCompositionChange={e => props.onCompositionChange?.(e.composing)}
      onSubmit={() => props.onSubmit?.()}
    />
  );
  const clear = () => props.value ? (
    <IconButton testID={props.testID ? `${props.testID}-clear` : undefined} icon="errorCircle" size={12}
      label="Clear search" focusable={false} hintAlign="end" onPress={() => {
        props.onChange("");
        field?.focus();
      }} />
  ) : null;
  if (props.header) {
    return (
      <View class="-mx-1.5 -mt-1.5 h-[42px] flex-row items-center gap-2 px-4 border-b border-panel-separator">
        <Icon name={props.icon ?? "search"} size={15} tone="panel-glyph" />
        {input("text-[14px]")}
        {props.trailing ?? clear()}
      </View>
    );
  }
  return (
    <View
      class={`h-[30px] flex-row items-center min-w-0 gap-1.5 pl-2.5 pr-0.5 ${glassOn() ? "" : props.alt ? "bg-panel-field-alt" : "bg-panel-field"} ${props.capsule ? "rounded-full" : "rounded-[8px]"}`}
      style={glassOn() ? { backgroundColor: translucent(color(props.alt ? "panel-field-alt" : "panel-field"), 0.55) } : undefined}
    >
      <Icon name={props.icon ?? "search"} size={14} tone="panel-glyph" />
      {input("text-[13px]")}
      {props.trailing ?? <View class="w-6 h-6 shrink-0">{clear()}</View>}
    </View>
  );
}

// Only the results scroll. Leave the filter, panel padding, optional footer
// and an outer margin visible at either edge of the window.
const PanelViewport = context<(() => number) | null>(null);

export function PanelResults(props: {
  testID: string;
  edge: number;
  query: string;
  footer?: number;
  rowHeight?: number;
  children?: JSX.Element;
}) {
  const height = signal(0);
  const room = () => windowSize().height - props.edge - 8
    - 2 * (size.panelPadding + 1) - size.panelField - 6 - (props.footer ?? 0);
  const limit = () => {
    const available = Math.max(size.panelRow, room());
    return props.rowHeight ? Math.floor(available / props.rowHeight) * props.rowHeight : available;
  };
  const watch = () => {
    props.query;
    return height();
  };
  return (
    <Scroll testID={props.testID} style={{ maxHeight: limit() }}
      onLayout={e => height.set(e.bounds.size.height)}>
      <PanelViewport.Provider value={watch}>{props.children}</PanelViewport.Provider>
    </Scroll>
  );
}

/** Common selection and keyboard reveal for menu rows and activity reports.
 * Virtual lists (the palette) own their own scrolling. */
export function PanelItem(props: {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  onHover?: () => void;
  height?: number;
  testID?: string;
  role?: "button" | "menuitem";
  hint?: string;
  children?: JSX.Element;
}) {
  const selected = computed(() => !!props.selected);
  const visibleHeight = PanelViewport();
  let row: ViewRef | undefined;
  if (visibleHeight) effect(() => {
    if (selected() && visibleHeight() > 0) row?.reveal({ vertical: "nearest", animated: false });
  });
  return (
    <View ref={r => { row = r; }} testID={props.testID} role={props.role ?? "menuitem"}
      accessibilityLabel={props.label} accessibilityState={{ selected: selected() }} tooltip={tooltip(props.hint)}
      class={`flex-row items-center rounded-(--radius-row) px-2.5 gap-2 ${selected() ? "bg-selection-row" : "hover:bg-panel-hover"}`}
      style={{ height: props.height ?? size.panelRow }}
      onPress={props.onPress} onMouseEnter={props.onHover}>
      {props.children}
    </View>
  );
}

export function PanelRow(props: {
  selected?: boolean;
  label: string;
  /** Character indices of `label` the filter matched, lit up. */
  matches?: number[];
  detail?: string;
  icon?: IconName;
  iconTone?: IconTone;
  destructive?: boolean;
  check?: boolean;
  checkColumn?: boolean;
  /** The check after the label (before the shortcut), the icon column kept
   * for icons, so labels line up with icon rows (the Session Switcher). */
  trailingCheck?: boolean;
  shortcut?: string | null;
  chevron?: boolean;
  trailingReturn?: boolean;
  onPress?: () => void;
  onHover?: () => void;
  testID?: string;
  height?: number;
  bold?: boolean;
}) {
  const sel = computed(() => !!props.selected);
  // A list hands its rows on to other items: what a row has is asked apart
  // from what it is, so its parts are kept while both items have them.
  const has = {
    column: computed(() => !!(props.checkColumn || props.check)),
    check: computed(() => !!props.check),
    icon: computed(() => !!props.icon),
    trailingCheck: computed(() => !!props.trailingCheck),
    detail: computed(() => !!props.detail),
    shortcut: computed(() => !!props.shortcut),
    chevron: computed(() => !!props.chevron),
    trailingReturn: computed(() => !!props.trailingReturn),
  };
  const iconTone = (): IconTone =>
    sel() ? "selection-row-foreground" : props.destructive ? "destructive" : (props.iconTone ?? "fg-secondary");
  return (
    <PanelItem testID={props.testID} label={props.label} selected={sel()}
      height={props.height} onPress={props.onPress} onHover={props.onHover}>
      {has.column() ? (
        // One leading column: a row's check, or its icon (New Session), so
        // every label starts at the same x.
        <View class="w-[16px] items-center">
          {has.check() ? (
            <Icon name="check" size={14} strokeWidth={2.5} tone={sel() ? "selection-row-foreground" : "foreground"} />
          ) : has.icon() ? (
            <Icon name={props.icon!} size={14} tone={iconTone()} />
          ) : null}
        </View>
      ) : has.icon() ? (
        <Icon name={props.icon!} size={14} tone={iconTone()} />
      ) : null}
      <Highlighted
        text={props.label}
        matches={props.matches}
        selected={sel()}
        class={`flex-1 min-w-0 text-[13px] ${props.bold ? "font-semibold" : "font-medium"} ${
          sel() ? "text-selection-row-foreground" : props.destructive ? "text-destructive" : "text-foreground"
        }`}
      />
      {has.trailingCheck() ? <Icon name="check" size={14} strokeWidth={2.5} tone={sel() ? "selection-row-foreground" : "fg-secondary"} /> : null}
      {has.detail() ? (
        <Text
          class={`line-clamp-1 text-[11px] max-w-[45%] ${sel() ? "text-shortcut-selected" : "text-shortcut"}`}
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.detail}
        </Text>
      ) : null}
      {has.shortcut() ? (
        <Text class={`text-[12px] ${sel() ? "text-shortcut-selected" : "text-shortcut"}`}>{props.shortcut}</Text>
      ) : null}
      {has.chevron() ? <Icon name="chevronRight" size={13} tone={sel() ? "shortcut-selected" : "panel-placeholder"} /> : null}
      {has.trailingReturn() ? <Icon name="returnKey" size={13} tone={sel() ? "selection-row-foreground" : "shortcut"} /> : null}
    </PanelItem>
  );
}

/** Text with the characters at `matches` emphasized (fuzzy filters). */
export function Highlighted(props: { text: string; matches?: number[]; class?: string; selected?: boolean }) {
  const parts = computed(() => {
    const m = new Set(props.matches ?? []);
    if (m.size === 0) return [{ s: props.text, on: false }];
    const out: { s: string; on: boolean }[] = [];
    const chars = Array.from(props.text);
    for (let i = 0; i < chars.length; i++) {
      const on = m.has(i);
      const last = out[out.length - 1];
      if (last && last.on === on) last.s += chars[i];
      else out.push({ s: chars[i], on });
    }
    return out;
  });
  return (
    <Text class={`line-clamp-1 ${props.class ?? ""}`}>
      {parts().map((p) =>
        p.on ? (
          <Text class={props.selected ? "text-selection-row-foreground" : "text-link"}>{p.s}</Text>
        ) : (
          <Text>{p.s}</Text>
        ),
      )}
    </Text>
  );
}

export function PanelSeparator(props: { inset?: boolean }) {
  return <View class={`h-px my-1 bg-panel-separator ${props.inset ? "mx-3" : ""}`} />;
}

/** A group header's height (`h-6`). */
export const PANEL_HEADER = 24;

export function PanelHeader(props: { title: string }) {
  return (
    <View class="h-6 justify-center px-2.5">
      <Text class="text-[11px] font-semibold text-panel-glyph">{props.title}</Text>
    </View>
  );
}

/** A keystroke as this platform shows it ("⇧⌘P", "Ctrl+Shift+P"). */
export function shortcutLabel(keystroke: string | null | undefined): string | null {
  if (!keystroke) return null;
  try {
    return keystroke
      .split(" ")
      .map((k) => keymap.label(k).replace(/\bWin\b/g, "Super"))
      .join(" ");
  } catch {
    return keystroke;
  }
}

export function EmptyRow(props: { text: string }) {
  return (
    <View class="h-[28px] justify-center px-2.5">
      <Text class="text-[13px] text-panel-placeholder">{props.text}</Text>
    </View>
  );
}
