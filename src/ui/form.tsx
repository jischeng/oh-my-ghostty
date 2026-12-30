// Rex's inset-grouped forms (Settings, Diagnostics): a section header, a
// card (#12161a, 10 pt corners), rows of 39 pt (46 with a description)
// separated by inset hairlines, footnotes under cards, and disclosure rows
// that open a sub-page.

import { Image, Text, View, type JSX } from "nsh";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import { SETTINGS_ART } from "./settings-art";
import { color, colorTransition } from "./tokens";

export function Section(props: { title?: string; subtitle?: string; trailing?: JSX.Element; children?: JSX.Element; footnote?: string }) {
  return (
    <View class="gap-2 mb-6">
      {props.title ? (
        <View class="flex-row items-end px-2.5 gap-2">
          <View class="flex-1 gap-0.5">
            <Text role="header" class="text-[13px] font-semibold text-foreground">
              {props.title}
            </Text>
            {props.subtitle ? <Text class="text-[11px] text-fg-muted">{props.subtitle}</Text> : null}
          </View>
          {props.trailing}
        </View>
      ) : null}
      {props.children}
      {props.footnote ? <Footnote text={props.footnote} /> : null}
    </View>
  );
}

export function Card(props: { children?: JSX.Element; class?: string }) {
  return <View class={`rounded-(--radius-card) bg-card px-2.5 ${props.class ?? ""}`}>{props.children}</View>;
}

/** A row: label (and description) on the left, its control on the right. */
export function Row(props: {
  label: string;
  description?: string;
  control?: JSX.Element;
  icon?: JSX.Element;
  first?: boolean;
  onPress?: () => void;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <View>
      {props.first ? null : <View class="h-px bg-separator" />}
      <View
        testID={props.testID}
        class={`flex-row items-center gap-3 py-2 ${props.onPress ? "active:opacity-80" : ""} ${props.disabled ? "opacity-45" : ""}`}
        style={{ minHeight: props.description ? 46 : 39 }}
        onPress={props.onPress}
      >
        {props.icon}
        <View class="flex-1 gap-0.5">
          <Text class="text-[13px] text-foreground">{props.label}</Text>
          {props.description ? <Text class="text-[11px] text-fg-muted">{props.description}</Text> : null}
        </View>
        {props.control}
      </View>
    </View>
  );
}

/** A row that opens a sub-page. */
export function DisclosureRow(props: { label: string; description?: string; value?: string; first?: boolean; onPress: () => void; testID?: string }) {
  return (
    <Row
      testID={props.testID}
      first={props.first}
      label={props.label}
      description={props.description}
      onPress={props.onPress}
      control={
        <View class="flex-row items-center gap-2">
          {props.value ? <Text class="text-[13px] text-fg-muted">{props.value}</Text> : null}
          <Icon name="chevronRight" size={10} tone="fg-placeholder" />
        </View>
      }
    />
  );
}

export function Footnote(props: { text: string }) {
  return <Text class="px-2.5 text-[11px] text-fg-muted">{props.text}</Text>;
}

/** A value shown, not edited: secondary text. */
export function Value(props: { text: string; mono?: boolean; selectable?: boolean }) {
  return (
    <Text style={{ userSelect: props.selectable ? "text" : "auto" }} class={`line-clamp-1 text-[13px] text-fg-muted ${props.mono ? "font-mono text-[12px]" : ""}`}>
      {props.text}
    </Text>
  );
}

type AppIconTone = "general" | "interface" | "themes" | "terminal" | "shortcuts" | "integrations" | "notifications" | "plugins" | "remote" | "developer" | "server";

/** Rex's full-colour tile fills: a top-to-bottom gradient per category
 * (Themes a colour wheel). */
const APP_ICON_FILL: Partial<Record<AppIconTone, () => string>> = {
  interface: () => `linear-gradient(180deg, ${color("icon-interface-hi")}, ${color("icon-interface-lo")})`,
  themes: () =>
    `conic-gradient(from 200deg, ${color("chart-1")}, ${color("chart-5")}, ${color("chart-4")}, ${color("chart-3")}, ${color("chart-2")}, ${color("chart-1")})`,
  terminal: () => `linear-gradient(180deg, ${color("icon-terminal-hi")}, ${color("icon-terminal-lo")})`,
  shortcuts: () => `linear-gradient(180deg, ${color("icon-shortcuts-hi")}, ${color("icon-shortcuts-lo")})`,
  notifications: () => `linear-gradient(180deg, ${color("icon-notifications-hi")}, ${color("icon-notifications-lo")})`,
  general: () => `linear-gradient(180deg, ${color("icon-general-hi")}, ${color("icon-general-lo")})`,
};

const APP_ICON_FLAT: Record<AppIconTone, string> = {
  general: "bg-fg-placeholder",
  interface: "bg-segment-selected",
  themes: "bg-chart-5",
  terminal: "bg-tab-icon",
  shortcuts: "bg-fg-placeholder",
  integrations: "bg-chart-1",
  notifications: "bg-status-error",
  plugins: "bg-chart-5",
  remote: "bg-chart-5",
  developer: "bg-fg-tertiary",
  server: "bg-chart-2",
};

/** Interface's glyph: a dark window with traffic lights and two panes. */
function WindowGlyph() {
  return (
    <View class="w-full h-full p-[3px] gap-[2px]">
      <View class="flex-row gap-[1.5px] pl-px">
        <View class="w-[3px] h-[3px] rounded-full bg-status-error" />
        <View class="w-[3px] h-[3px] rounded-full bg-status-blocked" />
        <View class="w-[3px] h-[3px] rounded-full bg-chart-2" />
      </View>
      <View class="flex-1 flex-row gap-[2px]">
        <View class="flex-1 rounded-[2px] border border-art-pane-dark-border" />
        <View class="flex-1 rounded-[2px] border border-art-pane-dark-border" />
      </View>
    </View>
  );
}

/** Settings' sidebar icon: a 20 pt rounded square in its category's
 * colours with a glyph. */
export function AppIcon(props: { icon: IconName; tone: AppIconTone }) {
  const art = SETTINGS_ART[props.tone as keyof typeof SETTINGS_ART];
  if (art) return <Image src={art} style={{ width: 20, height: 20 }} />;
  const fill = () => APP_ICON_FILL[props.tone];
  // On General's silver tile a dark glyph: a light one was lost on it.
  const glyph = (): IconTone =>
    props.tone === "terminal"
      ? "icon-terminal-glyph"
      : props.tone === "general"
        ? "icon-silver-glyph"
        : props.tone === "shortcuts"
          ? "icon-shortcuts-glyph"
          : "icon-glyph";
  return (
    <View
      class={`w-5 h-5 rounded-[5px] items-center justify-center overflow-hidden ${fill() ? "" : APP_ICON_FLAT[props.tone]}`}
      style={fill() ? { backgroundImage: fill()!() } : colorTransition()}
    >
      {props.tone === "interface" ? <WindowGlyph /> : <Icon name={props.icon} size={12} tone={glyph()} />}
    </View>
  );
}

/** A muted caption over a group of controls in a card ("Color scheme",
 * "Font size"). */
export function Caption(props: { text: string }) {
  return <Text class="text-[12px] text-fg-muted">{props.text}</Text>;
}

/** Rex's strip of captioned controls in one card row (Terminal ▸
 * Typography: Font size, Line height), split by 1 pt rules. */
export function ControlStrip(props: { children?: JSX.Element }) {
  return (
    <View>
      <View class="h-px bg-separator" />
      <View class="flex-row items-stretch py-2.5">{props.children}</View>
    </View>
  );
}

/** One cell of a `ControlStrip`: its caption over its control. */
export function StripCell(props: { caption: string; first?: boolean; width?: number; children?: JSX.Element }) {
  return (
    <>
      {props.first ? null : <View class="w-px bg-separator mx-3" />}
      <View class="gap-1.5 justify-between" style={{ width: props.width }}>
        <Caption text={props.caption} />
        {props.children}
      </View>
    </>
  );
}
