// Buttons, on nsh/base's Button (focus, keyboard, accessibility): Rex's
// capsule buttons in their variants, icon buttons for the toolbar, pane
// headers and popovers, and link buttons.

import { context, signal, Text, type JSX } from "nsh";
import { Button as BaseButton, Tooltip, type Align, type Placement } from "nsh/base";
import { appearance } from "../state/appearance";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import { color, colorTransition, rowFill } from "./tokens";
import { glassOn, translucent } from "./glass";
import { tooltip } from "./tooltip";

/** Pointer actions in an editor's accessory panels must leave typed keys
 * in the active input. Provide the accessor itself so changing focus never
 * remounts the input, a live plugin or a row under the pointer. */
export const PreserveInputFocus = context<() => boolean>(() => false);

/** Hover and press fills: the solid tokens in Classic; under Glass a
 * see-through wash of the foreground, so the glass shows through them. */
export function liveFills(classes: string): string {
  if (!glassOn()) return classes;
  return classes
    .replace("hover:bg-tab-hover", "hover:bg-glass-hover")
    .replace("active:bg-toolbar-pressed", "active:bg-glass-pressed")
    .replace(/(^| )bg-toolbar-pressed/, "$1bg-glass-pressed");
}

export type ButtonVariant =
  /** Grey capsule: Choose…, Import, Add… */
  | "secondary"
  /** Accent capsule with a white label: Pair, Save & Apply. */
  | "primary"
  /** Red on dark red: Stop Server…, Close Tab. */
  | "destructive"
  /** Accent text on a tinted capsule: Cancel in sheets, Follow. */
  | "tinted"
  /** Accent text only: + New, Show Details. */
  | "link"
  /** A quiet neutral button: a faint fill and a hairline (Cancel in dialogs). */
  | "quiet"
  /** Solid red, white label: the action that ends something, in dialogs. */
  | "danger"
  /** Green on a green tint: the update notice's Relaunch Now. */
  | "success";

export type ButtonSize = "sm" | "md" | "lg" | "dialog" | "inline";

const VARIANT: Record<ButtonVariant, { box: string; text: string; icon: IconTone }> = {
  secondary: { box: "bg-button hover:bg-segment-selected active:bg-segment-track", text: "text-foreground", icon: "foreground" },
  primary: { box: "bg-primary hover:opacity-90 active:opacity-80", text: "text-primary-foreground font-semibold", icon: "primary-foreground" },
  destructive: { box: "bg-destructive-bg hover:opacity-90 active:opacity-80", text: "text-destructive", icon: "destructive" },
  tinted: { box: "bg-button-tinted hover:bg-button-tinted-hover active:opacity-85", text: "text-link font-medium", icon: "link" },
  link: { box: "", text: "text-link hover:opacity-80", icon: "link" },
  quiet: { box: "bg-button-quiet border border-button-quiet-border hover:bg-button-quiet-hover active:opacity-85", text: "text-foreground font-medium", icon: "foreground" },
  danger: { box: "bg-danger hover:bg-danger-hover active:opacity-90", text: "text-danger-foreground font-medium", icon: "danger-foreground" },
  success: { box: "bg-success-tint hover:opacity-85 active:opacity-70", text: "text-success font-medium", icon: "success" },
};

const SIZE: Record<ButtonSize, { h: string; px: string; text: string; shape: string }> = {
  sm: { h: "h-[22px]", px: "px-2.5", text: "text-[12px]", shape: "rounded-full" },
  inline: { h: "h-6", px: "px-2", text: "text-[12px]", shape: "rounded-(--radius-field)" },
  md: { h: "h-6", px: "px-3", text: "text-[13px]", shape: "rounded-full" },
  lg: { h: "h-[30px] min-w-[84px]", px: "px-4", text: "text-[13px] font-medium", shape: "rounded-full" },
  /** Dialog footers: 28 pt, softly squared, as the dialog's own corners. */
  dialog: { h: "h-[28px] min-w-[76px]", px: "px-3", text: "text-[13px]", shape: "rounded-[7px]" },
};

export function Button(props: {
  label: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  disabled?: boolean;
  focusable?: boolean;
  testID?: string;
  tooltip?: string;
  hintAlign?: Align;
  grow?: boolean;
  /** After the label: a key hint (a dialog's Esc). */
  trailing?: JSX.Element;
}) {
  const preserve = PreserveInputFocus();
  const v = () => VARIANT[props.variant ?? "secondary"];
  const s = () => SIZE[props.size ?? "md"];
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      focusable={props.focusable ?? (preserve() ? false : undefined)}
      onPress={props.onPress}
      tooltip={tooltip(props.tooltip, "top", props.hintAlign)}
      class={`flex-row items-center justify-center gap-1.5 ${s().shape} ${s().h} ${props.variant === "link" ? "" : s().px} ${v().box} ${
        props.disabled ? "opacity-45" : ""
      } ${props.grow ? "flex-1" : ""} focus-visible:outline-2 focus-visible:outline-ring`}
      style={colorTransition()}
    >
      {props.icon ? <Icon name={props.icon} size={13} tone={v().icon} /> : null}
      <Text class={`${s().text} ${v().text}`}>{props.label}</Text>
      {props.trailing}
    </BaseButton>
  );
}

export type IconButtonVariant =
  /** Toolbar glyph: 32 pt circle on hover, pressed fill while its popover is open. */
  | "toolbar"
  /** Compact sidebar titlebar glyph: 26 pt circle matching Rex pills without crowding Row 1. */
  | "sidebar"
  /** Pane header action: 24 pt, low-contrast until hovered. */
  | "pane"
  /** A tab's own (close, menu): as `pane`, a circle in the round tab. */
  | "tab"
  /** The close button in a tab compressed to its icon and a cross. */
  | "compactTab"
  /** In popovers and fields: 24 pt circle. */
  | "plain"
  /** A filled 24 pt circle: a notice's close button. */
  | "filled"
  /** A filled 36 × 24 capsule (copy buttons in Settings). */
  | "capsule"
  /** A toolbar button's menu (the ⌄ beside +). */
  | "menu";

// Share the circle and interaction colours across sidebar glyphs at all
// three densities. Changing the hit area never changes the hover shape.
const roundIcon = (box: string, size: number, tone: IconTone = "toolbar-icon", pressedTone: IconTone = "foreground") =>
  ({ box: box + " rounded-full", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size, tone, pressedTone });

// `box` is the frame, kept when disabled so rows of buttons keep their
// pitch; `live` is the feedback a disabled button drops.
const ICON_VARIANT: Record<IconButtonVariant, { box: string; live: string; size: number; tone: IconTone; pressedTone: IconTone }> = {
  toolbar: roundIcon("w-8 h-8", 16),
  sidebar: roundIcon("w-[26px] h-[26px]", 15),
  pane: { box: "w-6 h-6 rounded-[6px]", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 14, tone: "pane-icon", pressedTone: "pane-icon-hover" },
  tab: roundIcon("w-6 h-6", 14, "pane-icon", "pane-icon-hover"),
  compactTab: { box: "w-4 h-5 rounded-[5px]", live: "hover:bg-panel-field active:bg-toolbar-pressed", size: 12, tone: "pane-icon", pressedTone: "pane-icon-hover" },
  plain: { box: "w-6 h-6 rounded-full", live: "hover:bg-panel-field active:bg-panel-border", size: 14, tone: "fg-muted", pressedTone: "foreground" },
  filled: { box: "w-6 h-6 rounded-full bg-toolbar-pressed", live: "hover:opacity-80", size: 13, tone: "foreground", pressedTone: "foreground" },
  capsule: { box: "w-9 h-6 rounded-full bg-button", live: "hover:bg-segment-selected", size: 13, tone: "foreground", pressedTone: "foreground" },
  /** A toolbar button's menu (the ⌄ beside +): compact 16×28 pill-aligned chevron. */
  menu: { box: "w-4 h-7 rounded-[6px]", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 11, tone: "toolbar-icon", pressedTone: "foreground" },
};

export function IconButton(props: {
  icon: IconName;
  label: string;
  tooltip?: string;
  hintSide?: Placement;
  hintAlign?: Align;
  onPress?: () => void;
  variant?: IconButtonVariant;
  /** A pointer-only control can preserve the current text insertion point. */
  focusable?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  /** A dim glyph that brightens when active (Find's arrows). */
  dim?: boolean;
  /** A state that is on (a zoomed pane): the glyph in the primary color. */
  active?: boolean;
  /** The glyph's size, where the variant's draws it too large or small. */
  size?: number;
  testID?: string;
}) {
  const preserve = PreserveInputFocus();
  const v = () => ICON_VARIANT[props.variant ?? "plain"];
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.disabled ? undefined : tooltip(props.tooltip ?? props.label, props.hintSide, props.hintAlign)}
      disabled={props.disabled}
      selected={props.pressed}
      focusable={props.focusable ?? (preserve() ? false : undefined)}
      onPress={props.onPress}
      class={liveFills(`items-center justify-center ${v().box} ${props.disabled ? "" : v().live} ${props.pressed ? "bg-toolbar-pressed" : ""}`)}
      style={colorTransition()}
    >
      <Icon
        name={props.icon}
        size={props.size ?? v().size}
        tone={props.disabled ? "pane-icon-disabled" : props.active ? "primary" : props.dim ? "fg-placeholder" : props.pressed ? v().pressedTone : v().tone}
      />
    </BaseButton>
  );
}

/** A compact, borderless tonal capsule menu trigger. Uses `chevronUpDown` when
 * opening upward from a bottom edge, keeps the chevron beside the label, lets
 * only the name truncate when narrowed, and collapses to a circular icon pill
 * in ultra-narrow space. */
export function PickerButton(props: {
  icon?: IconName;
  chevron?: IconName;
  value: string;
  label: string;
  hint: string;
  align: "start" | "end";
  placement?: Placement;
  expanded?: boolean;
  iconOnly?: boolean;
  tonal?: boolean;
  testID?: string;
  onPress?: () => void;
}) {
  const hovered = signal(false);
  const tonal = () => props.tonal ?? true;
  const chevron = () => props.chevron ?? (props.placement === "top" ? "chevronUpDown" : "chevronDown");
  const restFill = () => {
    const dark = appearance() === "dark";
    if (props.expanded) return translucent(color("foreground"), dark ? 0.11 : 0.09);
    if (!tonal()) return undefined;
    return translucent(color("foreground"), dark ? 0.06 : 0.05);
  };
  const hoverFill = () => translucent(color("foreground"), appearance() === "dark" ? 0.11 : 0.09);
  const activeFill = () => translucent(color("foreground"), appearance() === "dark" ? 0.14 : 0.12);
  const lit = () => !!props.expanded || hovered();
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      selected={props.expanded}
      onPress={props.onPress}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      tooltip={
        props.expanded
          ? undefined
          : (
            <Tooltip placement={props.placement ?? "bottom"} align={props.align} class="bg-panel border border-panel-border rounded-[8px] px-2 py-1">
              <Text class="text-[12px] font-medium text-foreground max-w-[320px]">{props.value}</Text>
              <Text class="text-[11px] text-fg-secondary">{props.hint}</Text>
            </Tooltip>
          )
      }
      class={liveFills(
        `h-7 max-w-full min-w-0 shrink flex-row items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring ${
          props.iconOnly ? "w-7 px-0" : props.icon ? "pl-2 pr-2 gap-1.5" : "pl-2.5 pr-2 gap-1"
        }`,
      )}
      style={{
        ...colorTransition(),
        ...(restFill() ? { backgroundColor: restFill() } : {}),
      }}
      hoverStyle={{ backgroundColor: hoverFill() }}
      activeStyle={{ backgroundColor: activeFill() }}
    >
      {props.icon ? <Icon name={props.icon} size={12} tone={lit() ? "foreground" : "fg-secondary"} /> : null}
      {!props.iconOnly ? (
        <>
          <Text class="shrink line-clamp-1 text-[12px] font-medium text-foreground">{props.value}</Text>
          <Icon name={chevron()} size={11} tone={lit() ? "foreground" : "fg-muted"} />
        </>
      ) : null}
    </BaseButton>
  );
}

/** A capsule that holds other content and presses (pills, chips). */
export function Pressable(props: { children?: JSX.Element; onPress?: () => void; class?: string; label: string; tooltip?: string; hintAlign?: Align; testID?: string; selected?: boolean; disabled?: boolean }) {
  const preserve = PreserveInputFocus();
  return (
    <BaseButton
      testID={props.testID}
      focusable={preserve() ? false : undefined}
      accessibilityLabel={props.label}
      tooltip={tooltip(props.tooltip, "top", props.hintAlign)}
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class={props.class}
      style={colorTransition()}
    >
      {props.children}
    </BaseButton>
  );
}


/** A toolbar action with a persistent hit area, including toggles with a
 * label or a keyboard hint. Selection never adds a border to the layout. */
export function ToolbarToggle(props: {
  testID?: string;
  label: string;
  icon?: IconName;
  selected?: boolean;
  disabled?: boolean;
  width?: number;
  children?: JSX.Element;
  onPress?: () => void;
}) {
  const preserve = PreserveInputFocus();
  return (
    <BaseButton
      testID={props.testID}
      focusable={preserve() ? false : undefined}
      accessibilityLabel={props.label}
      tooltip={props.disabled ? undefined : tooltip(props.label, "bottom", "end")}
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class={liveFills(`h-6 min-w-6 px-1 flex-row items-center justify-center gap-1 rounded-(--radius-field) focus-visible:outline-2 focus-visible:outline-ring ${
        props.disabled ? "opacity-45" : "hover:bg-tab-hover active:bg-toolbar-pressed"
      }`)}
      style={{ ...colorTransition(), width: props.width, backgroundColor: props.selected ? rowFill(true) : undefined }}
    >
      {props.icon ? <Icon name={props.icon} size={14} tone={props.selected ? "foreground" : "fg-secondary"} /> : null}
      {props.children}
    </BaseButton>
  );
}
