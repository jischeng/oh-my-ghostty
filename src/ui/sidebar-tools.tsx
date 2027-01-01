// Compact independent filters and a keyboard-accessible single-choice menu.
import { platform, reduceMotion, Text } from "nsh";
import { Button, Menu, MenuItem, Toggle, ToggleGroup, type OpenChangeReason } from "nsh/base";
import { frosted } from "./glass";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { capsuleHoverFill, capsulePressedFill } from "./logo-capsule";
import { color, colorTransition } from "./tokens";
import { tooltip } from "./tooltip";

interface SidebarOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon: IconName;
  readonly accessibilityLabel?: string;
}

/** No shared track: adjacent pressed buttons are independent choices. */
export function SidebarToggles<T extends string>(props: {
  testID: string;
  label: string;
  options: readonly SidebarOption<T>[];
  value: readonly T[];
  iconsOnly: boolean;
  onChange: (value: T[]) => void;
}) {
  return (
    <ToggleGroup testID={props.testID} accessibilityLabel={props.label} axis="horizontal"
      class="flex-row items-center shrink-0 gap-0.5">
      <Each of={props.options} key={o => o.value}>
        {(opt) => {
          const active = () => props.value.includes(opt().value);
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
              class={`h-6 shrink-0 items-center justify-center rounded-[7px] focus-visible:outline-2 focus-visible:outline-ring ${props.iconsOnly ? "w-7" : "px-1.5"}`}
              style={reduceMotion() ? undefined : colorTransition()}
              pressedStyle={{ backgroundColor: capsulePressedFill() }}
              hoverStyle={{ backgroundColor: active() ? capsulePressedFill() : capsuleHoverFill() }}
            >
              {props.iconsOnly
                ? <Icon name={opt().icon} size={14} tone={active() ? "foreground" : "sidebar-control"} />
                : <Text class={`text-[11px] font-medium line-clamp-1 ${active() ? "text-foreground" : "text-sidebar-control"}`}>{opt().label}</Text>}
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
  title: string;
  label: string;
  value: T;
  options: readonly SidebarOption<T>[];
  iconOnly: boolean;
  onChange: (value: T) => void;
  open: boolean;
  onOpenChange: (open: boolean, reason: OpenChangeReason) => void;
}) {
  const current = () => props.options.find(o => o.value === props.value)!;
  return (
    <Menu
      open={props.open}
      onOpenChange={e => props.onOpenChange(e.open, e.reason)}
      placement="bottom" align="end" offset={5} margin={8}
      popupClass="w-[164px] p-1.5 rounded-(--radius-panel) border border-panel-border"
      popupStyle={frosted(color("panel"))}
      popupMacos={platform.os === "macos" ? { backdrop: { material: "menu", blending: "behindWindow" } } : undefined}
      trigger={
        <Button
          testID={`${props.testID}-toggle`}
          accessibilityLabel={props.label}
          tooltip={props.open ? undefined : tooltip(props.label, "bottom", "end")}
          onContextMenu={() => props.onOpenChange(true, "contextMenu")}
          class="h-6 min-w-6 shrink-0 px-1 flex-row items-center justify-center gap-1 rounded-[7px] focus-visible:outline-2 focus-visible:outline-ring"
          style={{ ...(reduceMotion() ? {} : colorTransition()), backgroundColor: props.open ? capsulePressedFill() : "transparent" }}
          hoverStyle={{ backgroundColor: capsuleHoverFill() }}
          activeStyle={{ backgroundColor: capsulePressedFill() }}
        >
          <Icon name="sortDescending" size={14} tone={props.open ? "foreground" : "sidebar-control"} />
          {!props.iconOnly ? (
            <Text testID={`${props.testID}-label`} class="text-[11px] font-medium line-clamp-1 text-sidebar-control">
              {current().label}
            </Text>
          ) : null}
        </Button>
      }
    >
      <Text testID={`${props.testID}-title`} class="px-2 pt-1 pb-1.5 text-[11px] font-medium text-fg-secondary">
        {props.title}
      </Text>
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
              class="h-8 shrink-0 flex-row items-center px-2 gap-2 rounded-(--radius-row) hover:bg-panel-hover focus:bg-panel-hover active:bg-tab-hover"
            >
              <Icon name={opt().icon} size={14} tone={checked() ? "foreground" : "fg-secondary"} />
              <Text class="flex-1 line-clamp-1 text-[12px] font-medium text-foreground">{opt().label}</Text>
              {checked() ? <Icon name="check" size={14} tone="primary" strokeWidth={2.5} /> : null}
            </MenuItem>
          );
        }}
      </Each>
    </Menu>
  );
}
