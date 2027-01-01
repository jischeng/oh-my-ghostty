// A compact multi-select capsule and an icon-only sort and filter menu.
import { platform, reduceMotion, signal, Text } from "nsh";
import { Button, Menu, MenuItem, MenuSeparator, Toggle, ToggleGroup, type OpenChangeReason } from "nsh/base";
import { frosted } from "./glass";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { activeCapsuleSurface, capsuleHoverFill, capsulePressedFill, capsuleTrackFill } from "./logo-capsule";
import { color, colorTransition, duration, motion } from "./tokens";
import { tooltip } from "./tooltip";

interface SidebarOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly accessibilityLabel?: string;
}

/** The compact InspectorPillSwitch surface with independent toggle semantics. */
export function SidebarToggles<T extends string>(props: {
  testID: string;
  label: string;
  options: readonly (SidebarOption<T> & { readonly icon: IconName })[];
  value: readonly T[];
  iconsOnly: boolean;
  onChange: (value: T[]) => void;
}) {
  const animate = () => !reduceMotion() && duration(motion.hover) > 0;
  return (
    <ToggleGroup testID={props.testID} accessibilityLabel={props.label} axis="horizontal"
      class="h-6 p-[2px] flex-row items-center rounded-full shrink-0"
      style={{ gap: 1, backgroundColor: capsuleTrackFill() }}>
      <Each of={props.options} key={o => o.value}>
        {(opt) => {
          const active = () => props.value.includes(opt().value);
          const hovered = signal(false);
          const label = () => opt().accessibilityLabel ?? opt().label;
          return (
            <Toggle
              testID={`${props.testID}-${opt().value}`}
              pressed={active()}
              accessibilityLabel={label()}
              tooltip={tooltip(label(), "bottom", "start")}
              onChange={({ pressed }) => props.onChange(pressed
                ? [...props.value, opt().value]
                : props.value.filter(v => v !== opt().value))}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
              hitSlop={{ top: 2, bottom: 2 }}
              class={`h-5 flex-row shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring ${props.iconsOnly ? "w-6" : "px-1.5"}`}
              style={animate() ? colorTransition() : undefined}
              pressedStyle={activeCapsuleSurface()}
              hoverStyle={active() ? undefined : { backgroundColor: capsuleHoverFill() }}
              activeStyle={active() ? undefined : { backgroundColor: capsulePressedFill() }}
            >
              {props.iconsOnly ? (
                <Icon name={opt().icon} size={13} tone={active() || hovered() ? "foreground" : "sidebar-control"} />
              ) : (
                <Text class={`text-[11px] font-medium line-clamp-1 ${active() || hovered() ? "text-foreground" : "text-sidebar-control"}`}
                  style={{ transform: "translateY(-0.5px)" }}>
                  {opt().label}
                </Text>
              )}
            </Toggle>
          );
        }}
      </Each>
    </ToggleGroup>
  );
}

/** NSH owns focus, checkable menu semantics, keyboard navigation and placement. */
export function SidebarSortMenu<T extends string>(props: {
  testID: string;
  label: string;
  filterLabel: string;
  value: T;
  options: readonly SidebarOption<T>[];
  onFilter: () => void;
  onChange: (value: T) => void;
  open: boolean;
  onOpenChange: (open: boolean, reason: OpenChangeReason) => void;
}) {
  const row = "h-7 shrink-0 flex-row items-center px-2 gap-2 rounded-(--radius-row) hover:bg-panel-hover focus:bg-panel-hover active:bg-tab-hover";
  return (
    <Menu
      open={props.open}
      onOpenChange={e => props.onOpenChange(e.open, e.reason)}
      placement="bottom" align="end" offset={5} margin={8}
      popupClass="w-[148px] p-1 rounded-(--radius-panel) border border-panel-border"
      popupStyle={frosted(color("panel"))}
      popupMacos={platform.os === "macos" ? { backdrop: { material: "menu", blending: "behindWindow" } } : undefined}
      trigger={
        <Button
          testID={`${props.testID}-toggle`}
          accessibilityLabel={props.label}
          tooltip={props.open ? undefined : tooltip(props.label, "bottom", "end")}
          onContextMenu={() => props.onOpenChange(true, "contextMenu")}
          class="h-6 w-6 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring"
          style={{ ...(reduceMotion() ? {} : colorTransition()), backgroundColor: props.open ? capsulePressedFill() : "transparent" }}
          hoverStyle={{ backgroundColor: capsuleHoverFill() }}
          activeStyle={{ backgroundColor: capsulePressedFill() }}
        >
          <Icon name="sortDescending" size={14} tone={props.open ? "foreground" : "sidebar-control"} />
        </Button>
      }
    >
      <Each of={props.options} key={o => o.value}>
        {(opt) => {
          const checked = () => props.value === opt().value;
          return (
            <MenuItem
              testID={`${props.testID}-${opt().value}`}
              role="menuitemradio"
              checked={checked()}
              accessibilityLabel={opt().label}
              onSelect={() => props.onChange(opt().value)}
              class={row}
            >
              <Text class="flex-1 line-clamp-1 text-[12px] font-medium text-foreground">{opt().label}</Text>
              {checked() ? <Icon name="check" size={13} tone="foreground" /> : null}
            </MenuItem>
          );
        }}
      </Each>
      <MenuSeparator class="h-px my-1 mx-1.5 bg-panel-separator" />
      <MenuItem testID={`${props.testID}-filter`} class={row} accessibilityLabel={props.filterLabel} onSelect={props.onFilter}>
        <Text class="flex-1 line-clamp-1 text-[12px] font-medium text-foreground">{props.filterLabel}</Text>
        <Text class="text-[12px] text-fg-secondary">/</Text>
      </MenuItem>
    </Menu>
  );
}
