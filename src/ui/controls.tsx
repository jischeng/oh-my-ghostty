// Rex's form controls, each on its nsh/base counterpart: Switch (36 × 20
// capsule, accent track), PopupSelect (value on the right with a ⌃⌄ badge,
// opening a menu with the current value checked), Segmented (pill track,
// raised selected segment), Stepper (number field with steppers), Slider
// (accent fill, white pill knob) and TextField (focus ring).

import { cleanup, reduceMotion, signal, Text, View, type InputRef, type JSX } from "nsh";
import { IconButton } from "./button";
import { Input, NumberInput, Select, Slider as BaseSlider, Switch as BaseSwitch, Toggle, ToggleGroup } from "nsh/base";
import { glassOn, translucent } from "./glass";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { color, colorTransition, duration, motion, selectedGlass, shadow } from "./tokens";

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; testID?: string }) {
  return (
    <BaseSwitch
      testID={props.testID}
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.checked)}
      class={props.disabled ? "opacity-45" : ""}
      trackClass={`w-9 h-5 rounded-full justify-center px-0.5 ${props.checked ? "bg-toggle-on" : "bg-toggle-off"}`}
      trackStyle={colorTransition()}
      thumbClass="w-4 h-4 rounded-full bg-icon-glyph"
      thumbStyle={{
        boxShadow: shadow.knob,
        transform: props.checked ? "translateX(16px)" : "translateX(0px)",
        transitionProperty: "transform",
        transitionDuration: 160,
        transitionTimingFunction: "spring(700, 38)",
      }}
    />
  );
}

export interface Option<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
}

/** Rex's borderless pop-up button: the value, then a round ⌃⌄ badge. */
/** A menu's width for these 13 pt titles: the longest, its row's padding and
 * the menu's, 180 pt at least and 420 at most. */
function menuWidth(titles: string[]): number {
  const longest = Math.max(0, ...titles.map((t) => t.length));
  return Math.min(420, Math.max(180, Math.ceil(longest * 7.4) + 28));
}

export function PopupSelect<T extends string>(props: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  label: string;
  maxLabelWidth?: number;
  placement?: "top" | "bottom";
  disabled?: boolean;
  testID?: string;
}) {
  const current = () => props.options.find((o) => o.value === props.value);
  return (
    <Select
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      value={props.value}
      items={props.options.map((o) => ({ value: o.value, title: o.label }))}
      onChange={(e) => e.value && props.onChange(e.value as T)}
      // Align to the trigger's right edge. In Settings the trigger sits
      // at a row's right end, so the list stays inside the settings card.
      // macOS's default covers the trigger with the chosen row, which put
      // this wider list out past the card's right edge.
      cover={false}
      placement={props.placement ?? "bottom"}
      align="end"
      // As wide as its longest item, so each stays on one line (a row is
      // one line tall: a wrapped title ran over the next). The popup takes
      // the trigger's width otherwise, so it is measured from the titles.
      popupClass="rounded-[10px] border border-menu-border bg-menu p-1"
      popupStyle={{ boxShadow: shadow.panel, minWidth: menuWidth(props.options.map((o) => o.label)) }}
      itemClass="flex-row items-center h-6 px-2 rounded-[5px] text-[13px] text-foreground hover:bg-menu-highlight focus:bg-menu-highlight hover:text-selection-row-foreground focus:text-selection-row-foreground"
      trigger={
        <View class={`flex-row items-center gap-2 h-6 ${props.disabled ? "opacity-45" : ""}`}>
          <Text class={props.maxLabelWidth ? "text-[13px] text-foreground shrink min-w-0 line-clamp-1" : "text-[13px] text-foreground"}
            style={props.maxLabelWidth ? { maxWidth: props.maxLabelWidth, textOverflow: "ellipsis-middle" } : undefined}>
            {current()?.label ?? props.value}
          </Text>
          <View class="w-5 h-5 rounded-full bg-popup-badge items-center justify-center">
            <Icon name="chevronUpDown" size={10} tone="foreground" />
          </View>
        </View>
      }
    />
  );
}

/** The same track frames value selectors and the Inspector's native tab list. */
export const segmentTrack = (glass = glassOn()) => `flex-row items-center h-7 rounded-full ${
  glass ? "p-px border border-glass-highlight" : "p-0.5 bg-segment-track"
}`;

/** A pill-shaped segmented control (Toolbar layout, Pane style, Animation). */
export function Segmented<T extends string>(props: { value: T; options: Option<T>[]; onChange: (v: T) => void; label: string; testID?: string; fullWidth?: boolean; compact?: boolean; disabled?: boolean }) {
  return (
    <ToggleGroup
      disabled={props.disabled}
      accessibilityLabel={props.label}
      testID={props.testID}
      class={`${segmentTrack()} gap-0.5 ${props.fullWidth ? "w-full" : ""}`}
      style={glassOn() ? { backgroundColor: translucent(color("segment-track"), 0.5) } : undefined}
    >
      {props.options.map((o, i) => {
        const active = () => o.value === props.value;
        return (
          <Toggle
            testID={props.testID ? props.testID + "-" + i : undefined}
            accessibilityLabel={o.label}
            pressed={active()}
            onChange={() => props.onChange(o.value)}
            class={`flex-row items-center justify-center gap-1.5 h-6 ${props.compact ? "px-2" : "px-3"} rounded-full ${props.fullWidth ? "flex-1" : ""} ${
              active() ? (glassOn() ? "" : "bg-segment-selected") : glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"
            }`}
            style={active() && glassOn() ? { ...colorTransition(), ...selectedGlass() } : colorTransition()}
          >
            {o.icon ? <Icon name={o.icon} size={12} tone="foreground" /> : null}
            {/* Half a point up: the labels are mostly lowercase, so centred
                by their capitals their body reads low in the pill. */}
            <Text class={props.compact ? `text-[12px] line-clamp-1 ${active() ? "font-medium text-foreground" : "text-sidebar-control"}` : "text-[13px] text-foreground"} style={{ transform: "translateY(-0.5px)" }}>
              {o.label}
            </Text>
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}

/** A number field with steppers and an optional unit. */
export function Stepper(props: {
  disabled?: boolean;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  label: string;
  width?: number;
  testID?: string;
}) {
  return (
    <View class="flex-row items-center gap-1.5">
      <NumberInput
        disabled={props.disabled}
        testID={props.testID}
        accessibilityLabel={props.label}
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        controlsRight
        onChange={(e: any) => e.value != null && props.onChange(e.value)}
        class="flex-row items-center h-6 rounded-[5px] border border-field-border bg-field overflow-hidden"
        style={{ width: props.width ?? 72 }}
        inputClass="flex-1 px-2 text-[13px] text-foreground text-right"
        controlsClass="w-[14px] h-full border-l border-field-border"
        // A step lighter on hover, two when pressed (the field's own ground
        // is the tab-hover one, so that would not show).
        incrementButtonClass="flex-1 items-center justify-center hover:bg-panel-hover active:bg-panel-field"
        decrementButtonClass="flex-1 items-center justify-center hover:bg-panel-hover active:bg-panel-field"
        incrementButtonStyle={colorTransition()}
        decrementButtonStyle={colorTransition()}
        incrementButton={<Icon name="chevronUp" size={8} tone="fg-secondary" />}
        decrementButton={<Icon name="chevronDown" size={8} tone="fg-secondary" />}
      />
      {props.unit ? <Text class="text-[12px] text-fg-muted">{props.unit}</Text> : null}
    </View>
  );
}

export function Slider(props: {
  value: number;
  onChange: (v: number) => void;
  onChangeEnd?: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  label: string;
  width?: number;
  testID?: string;
  disabled?: boolean;
  round?: boolean;
}) {
  return (
    <BaseSlider
      testID={props.testID}
      accessibilityLabel={props.label}
      value={props.value}
      min={props.min}
      max={props.max}
      step={props.step}
      disabled={props.disabled}
      onChange={(e) => typeof e.value === "number" && props.onChange(e.value)}
      onChangeEnd={e => typeof e.value === "number" && props.onChangeEnd?.(e.value)}
      class="h-5 justify-center"
      style={{ width: props.width ?? 200 }}
      trackClass="h-1 rounded-full bg-fg-placeholder"
      // The thumb centres on the indicator, which is 0px tall unless sized:
      // fill the track so the knob sits on the rail's middle (nsh #6438).
      indicatorClass="w-full h-full"
      rangeClass="h-1 rounded-full bg-toggle-on"
      thumbClass={`${props.round ? "w-3.5 h-3.5" : "w-2.5 h-[18px]"} rounded-full border border-field-border bg-icon-glyph`}
      thumbStyle={{ boxShadow: shadow.knob }}
    />
  );
}

export function TextField(props: {
  value: string;
  onChange: (v: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  label: string;
  width?: number;
  mono?: boolean;
  large?: boolean;
  testID?: string;
  autoFocus?: boolean;
  /** Hides what is typed (an API key). */
  masked?: boolean;
  /** Selects the whole value when the field takes the focus. */
  selectTextOnFocus?: boolean;
  inputRef?: (r: InputRef) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  return (
    <Input
      ref={props.inputRef} onFocus={props.onFocus} onBlur={props.onBlur}
      testID={props.testID}
      accessibilityLabel={props.label}
      value={props.value}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      masked={props.masked}
      selectTextOnFocus={props.selectTextOnFocus}
      autoCorrect={false}
      onChange={(e) => props.onChange(e.value)}
      onSubmit={() => props.onSubmit?.()}
      class={`${props.large ? "h-8 text-[17px] font-semibold" : "h-6 text-[13px]"} px-2 rounded-[6px] border border-field-border bg-field text-foreground placeholder:text-fg-placeholder focus:border-ring ${
        props.mono ? "font-mono" : ""
      }`}
      style={{ width: props.width, ...colorTransition() }}
    />
  );
}

/** A selectable tile with Rex's accent ring (appearance, themes, icons).
 * `edge` draws a hairline around art on a light or dark ground. */
export function Tile(props: {
  selected: boolean;
  label: string;
  onPress: () => void;
  children?: JSX.Element;
  width?: number;
  height?: number;
  detail?: string;
  edge?: "light" | "dark";
  testID?: string;
}) {
  const edge = () => (props.edge === "light" ? "border border-art-edge-light" : props.edge === "dark" ? "border border-art-edge-dark" : "");
  return (
    <View class="items-center gap-1" testID={props.testID}>
      <View
        role="radio"
        accessibilityLabel={props.label}
        accessibilityState={{ checked: props.selected }}
        onPress={props.onPress}
        class={`rounded-[14px] p-[2px] border-2 ${props.selected ? "border-ring" : "border-transparent"}`}
        style={colorTransition()}
      >
        <View class={`rounded-(--radius-card) overflow-hidden ${edge()}`} style={{ width: props.width ?? 92, height: props.height ?? 72 }}>
          {props.children}
        </View>
      </View>
      <Text class={`text-[11px] ${props.selected ? "font-semibold text-foreground" : "text-fg-muted"}`}>
        {props.label}
        {props.detail ? <Text class="font-normal text-fg-muted">{` — ${props.detail}`}</Text> : null}
      </Text>
    </View>
  );
}

/** A toolbar search keeps a fixed clear slot so the insertion point and the
 * surrounding buttons don't shift as the query changes. */
export function SearchField(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  label?: string;
  testID?: string;
  variant?: "default" | "sidebar" | "toolbar";
  inputRef?: (r: InputRef) => void;
  autoFocus?: boolean;
  invalid?: boolean;
  onSubmit?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onClear?: () => void;
  clearTestID?: string;
  clearLabel?: string;
  /** An inline search can give its toolbar back when the query is empty. */
  onDismiss?: () => void;
  dismissTestID?: string;
}) {
  // An inline field replaces its toolbar without moving any neighbours.
  // Reveal its final bounds from the trailing search button. The input
  // is live on the first frame, including for the keyboard shortcut.
  const reveal = props.onDismiss && !reduceMotion() && duration(motion.hover) > 0;
  const open = signal(!reveal);
  if (reveal) {
    const timer = setTimeout(() => open.set(true), 16);
    cleanup(() => clearTimeout(timer));
  }
  const toolbar = () => props.variant === "toolbar";
  const frame = () => {
    if (toolbar()) return `pl-2 pr-0.5 gap-1 rounded-(--radius-field) bg-field border ${
      props.invalid ? "border-destructive" : "border-field-border focus-within:border-ring"
    }`;
    return `gap-1.5 px-2.5 rounded-full ${props.variant === "sidebar"
      ? "bg-search-field border border-transparent" : "bg-field border border-field-border"}`;
  };
  return (
    <View class={`h-7 flex-row items-center min-w-0 ${frame()}`}
      style={reveal ? {
        clipPath: open() ? "inset(0 0 0 0 round 6px)" : "inset(0 0 0 calc(100% - 28px) round 6px)",
        transitionProperty: "clip-path", transitionTimingFunction: motion.easeOut, transitionDuration: duration(motion.hover),
      } : undefined}>
      <Icon name="search" size={13} tone="fg-placeholder" />
      <Input
        ref={props.inputRef}
        testID={props.testID}
        accessibilityLabel={props.label ?? props.placeholder}
        class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-fg-placeholder"
        style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
        placeholder={props.placeholder}
        value={props.value}
        autoFocus={props.autoFocus}
        autoCorrect={false}
        autoCapitalize="none"
        submitBehavior={props.onSubmit ? "submit" : undefined}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
      />
      {props.onClear ? (
        <View class="w-6 h-6 shrink-0">
          {props.value ? <IconButton testID={props.clearTestID} icon="errorCircle" size={12} focusable={false}
            label={props.clearLabel ?? "Clear search"} hintAlign="end" hintSide="bottom" onPress={props.onClear} />
            : props.onDismiss ? <IconButton testID={props.dismissTestID} icon="close" size={13} variant="pane" focusable={false}
              label="Close Search" tooltip="Close Search (Esc)" hintAlign="end" hintSide="bottom" onPress={props.onDismiss} /> : null}
        </View>
      ) : null}
    </View>
  );
}
