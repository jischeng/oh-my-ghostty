// Colour editing for the theme editor: a swatch (a caption, a colour well
// and its hex in mono below) that opens a colour picker (saturation and
// brightness, hue, and the hex as text), and a capsule badge with a glyph
// ("☀ Light Theme"). The colours shown are data: the theme's own.

import { signal, Text, View } from "nsh";
import { Button as BaseButton, ColorArea, ColorField, ColorPicker, ColorSlider, Popover } from "nsh/base";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { colorTransition, shadow } from "./tokens";
import { tooltip } from "./tooltip";

export function ColorSwatchButton(props: {
  /** What the colour is (Background, Red): the caption and its name for screen readers. */
  label: string;
  /** A group the label belongs to, for screen readers ("ANSI Bright"). */
  group?: string;
  value: string;
  onChange: (hex: string) => void;
  /** 82 (Terminal) or 64 (ANSI). */
  width?: number;
  testID?: string;
}) {
  const open = signal(false);
  const name = () => (props.group ? `${props.group} ${props.label}` : props.label);
  return (
    <View class="gap-1" style={{ width: props.width ?? 64 }}>
      <Text class="text-[11px] text-fg-muted line-clamp-1">{props.label}</Text>
      <Popover
        open={open()}
        onOpenChange={(e) => open.set(e.open)}
        placement="bottom"
        align="start"
        offset={6}
        popupClass="w-[232px] rounded-[12px] border border-menu-border bg-menu p-3 gap-3"
        popupStyle={{ boxShadow: shadow.panel }}
        trigger={
          <BaseButton
            testID={props.testID}
            accessibilityLabel={`${name()} ${props.value.toUpperCase()}`}
            tooltip={tooltip(name())}
            class="h-[42px] rounded-[5px] border border-field-border overflow-hidden focus-visible:outline-2 focus-visible:outline-ring"
            style={colorTransition()}
          >
            <View class="h-[22px]" style={{ backgroundColor: props.value }} />
            <View class="h-5 bg-field border-t border-field-border items-center justify-center">
              <Text class="font-mono text-[11px] text-foreground">{props.value.toUpperCase()}</Text>
            </View>
          </BaseButton>
        }
      >
        <ColorPicker value={props.value} format="hex" onChange={(e) => props.onChange(e.formatted.toLowerCase())} class="gap-3">
          <ColorArea
            accessibilityLabel={`${name()} saturation and brightness`}
            class="w-full h-[150px] rounded-[8px] overflow-hidden"
            panelClass="rounded-[8px]"
            thumbClass="w-4 h-4 rounded-full border-2 border-selection-row-foreground"
            thumbStyle={{ boxShadow: shadow.knob }}
            fillThumb
          />
          <ColorSlider
            accessibilityLabel={`${name()} hue`}
            colorSpace="hsb"
            channel="hue"
            class="h-5 justify-center px-2"
            trackClass="h-3 rounded-full"
            thumbClass="w-4 h-4 rounded-full border-2 border-selection-row-foreground"
            thumbStyle={{ boxShadow: shadow.knob }}
            fillThumb
          />
          <View class="flex-row items-center gap-2">
            <Text class="text-[12px] text-fg-muted">Hex</Text>
            <ColorField
              accessibilityLabel={`${name()} hex`}
              format="hex"
              class="flex-1 h-6 px-2 rounded-[6px] border border-field-border bg-field text-foreground font-mono text-[12px] focus:border-ring"
            />
          </View>
        </ColorPicker>
      </Popover>
    </View>
  );
}

/** A grey capsule with a glyph and a short label ("☀ Light Theme"). */
export function IconBadge(props: { icon: IconName; label: string }) {
  return (
    <View class="flex-row items-center gap-1.5 h-[22px] px-2.5 rounded-full bg-button">
      <Icon name={props.icon} size={11} tone="fg-muted" />
      <Text class="text-[11px] text-fg-muted">{props.label}</Text>
    </View>
  );
}
