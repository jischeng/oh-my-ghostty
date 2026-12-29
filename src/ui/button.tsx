// Buttons, on nsh/base's Button (focus, keyboard, accessibility): Rex's
// capsule buttons in their variants, icon buttons for the toolbar, pane
// headers and popovers, and link buttons.

import { Text, type JSX } from "nsh";
import { Button as BaseButton, Tooltip } from "nsh/base";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import { colorTransition } from "./tokens";
import { glassOn } from "./glass";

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

export type ButtonSize = "sm" | "md" | "lg" | "dialog";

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
  testID?: string;
  tooltip?: string;
  grow?: boolean;
  /** After the label: a key hint (a dialog's Esc). */
  trailing?: JSX.Element;
}) {
  const v = () => VARIANT[props.variant ?? "secondary"];
  const s = () => SIZE[props.size ?? "md"];
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      tooltip={props.tooltip}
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
  /** Pane header action: 24 pt, low-contrast until hovered. */
  | "pane"
  /** A tab's own (close, menu): as `pane`, a circle in the round tab. */
  | "tab"
  /** In popovers and fields: 24 pt circle. */
  | "plain"
  /** A filled 24 pt circle: a notice's close button. */
  | "filled"
  /** A filled 36 × 24 capsule (copy buttons in Settings). */
  | "capsule"
  /** A toolbar button's menu (the ⌄ beside +). */
  | "menu";

// `box` is the frame, kept when disabled so rows of buttons keep their
// pitch; `live` is the feedback a disabled button drops.
const ICON_VARIANT: Record<IconButtonVariant, { box: string; live: string; size: number; tone: IconTone; pressedTone: IconTone }> = {
  toolbar: { box: "w-8 h-8 rounded-full", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 16, tone: "toolbar-icon", pressedTone: "foreground" },
  pane: { box: "w-6 h-6 rounded-[6px]", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 14, tone: "pane-icon", pressedTone: "pane-icon-hover" },
  tab: { box: "w-6 h-6 rounded-full", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 14, tone: "pane-icon", pressedTone: "pane-icon-hover" },
  plain: { box: "w-6 h-6 rounded-full", live: "hover:bg-panel-field active:bg-panel-border", size: 14, tone: "fg-muted", pressedTone: "foreground" },
  filled: { box: "w-6 h-6 rounded-full bg-toolbar-pressed", live: "hover:opacity-80", size: 13, tone: "foreground", pressedTone: "foreground" },
  capsule: { box: "w-9 h-6 rounded-full bg-button", live: "hover:bg-segment-selected", size: 13, tone: "foreground", pressedTone: "foreground" },
  /** A toolbar button's menu (the ⌄ beside +): narrow, softly squared. */
  menu: { box: "w-4 h-6 rounded-[5px]", live: "hover:bg-tab-hover active:bg-toolbar-pressed", size: 12, tone: "toolbar-icon", pressedTone: "foreground" },
};

export function IconButton(props: {
  icon: IconName;
  label: string;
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
  const v = () => ICON_VARIANT[props.variant ?? "plain"];
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.disabled ? undefined : props.label}
      disabled={props.disabled}
      selected={props.pressed}
      focusable={props.focusable}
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

/** A compact menu trigger. Keep the glyphs fixed and let only the name
 * truncate. The full name and shortcut remain available on hover. */
export function PickerButton(props: {
  icon: IconName;
  value: string;
  label: string;
  hint: string;
  align: "start" | "end";
  testID?: string;
  onPress: () => void;
}) {
  return (
    <BaseButton testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      tooltip={
        <Tooltip placement="bottom" align={props.align} class="bg-panel border border-panel-border rounded-[8px] px-2 py-1">
          <Text class="text-[12px] font-medium text-foreground max-w-[320px]">{props.value}</Text>
          <Text class="text-[11px] text-fg-secondary">{props.hint}</Text>
        </Tooltip>
      }
      class={liveFills("flex-1 h-[28px] flex-row items-center pl-2 pr-1 gap-1 rounded-[8px] hover:bg-tab-hover active:bg-toolbar-pressed")}
      style={colorTransition()}>
      <Icon name={props.icon} size={14} tone="toolbar-icon" />
      <Text class="flex-1 line-clamp-1 text-[13px] font-semibold text-foreground">{props.value}</Text>
      <Icon name="chevronDown" size={12} tone="toolbar-icon" />
    </BaseButton>
  );
}

/** A capsule that holds other content and presses (pills, chips). */
export function Pressable(props: { children?: JSX.Element; onPress?: () => void; class?: string; label: string; testID?: string; selected?: boolean }) {
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      selected={props.selected}
      onPress={props.onPress}
      class={props.class}
      style={colorTransition()}
    >
      {props.children}
    </BaseButton>
  );
}

