// Small marks: keycaps and shortcut chips, status dots and activity words,
// progress bars, the shell tile and badges.

import { Text, View } from "nsh";
import type { Activity } from "../nex/types";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { color, type ColorToken } from "./tokens";

/** One key, as the palette's footer and read-only bindings show it. */
export function Keycap(props: { label: string; muted?: boolean; icon?: IconName }) {
  return (
    <View
      accessibilityLabel={props.label}
      class={`h-4 min-w-4 px-1 items-center justify-center rounded-[4px] ${props.muted ? "bg-key-chip" : "border border-keycap-border bg-keycap"}`}
    >
      {props.icon ? <Icon name={props.icon} size={10} tone="panel-glyph" /> : <Text class="text-[10px] text-panel-glyph">{props.label}</Text>}
    </View>
  );
}

/** A shortcut control (Settings ▸ Shortcuts): 160 × 24, the keys or
 * "Record Shortcut"; recording shows "Type Shortcut…" with a ring. */
export function ShortcutChip(props: { label: string | null; recording?: boolean; onPress?: () => void; testID?: string }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label ?? "Record Shortcut"}
      onPress={props.onPress}
      class={`w-40 h-6 rounded-[5px] items-center justify-center ${
        props.recording ? "bg-field border-2 border-ring" : props.label ? "bg-key-chip hover:opacity-90" : "bg-key-chip-empty hover:bg-tab-hover"
      }`}
    >
      <Text
        class={
          props.recording
            ? "text-[12px] text-fg-placeholder"
            : props.label
              ? props.label.includes("+")
                ? // Spelled-out keys (Ctrl+Shift+W) read as one word.
                  "text-[12px] font-medium text-foreground"
                : // macOS glyphs (⇧⌘W) are spaced as Rex spaces them.
                  "text-[13px] font-semibold text-foreground tracking-[1px]"
              : "text-[12px] text-fg-tertiary"
        }
      >
        {props.recording ? "Type Shortcut…" : (props.label ?? "Record Shortcut")}
      </Text>
    </View>
  );
}

export const ACTIVITY_TONE: Record<Activity, ColorToken> = {
  Working: "status-working",
  Blocked: "status-blocked",
  Error: "status-error",
  Done: "status-done",
  Idle: "fg-muted",
};

/** A compact count next to a section label. */
export function Count(props: { value: number; testID?: string }) {
  return (
    <View testID={props.testID} class="h-[18px] min-w-[18px] px-1 rounded-[5px] bg-toolbar-pressed items-center justify-center">
      <Text class="text-[11px] font-medium text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>
        {String(props.value)}
      </Text>
    </View>
  );
}

/** A status dot; working pulses. */
export function StatusDot(props: { activity: Activity; size?: number }) {
  const s = () => props.size ?? 7;
  return (
    <View
      class="rounded-full"
      style={{
        width: s(),
        height: s(),
        backgroundColor: color(ACTIVITY_TONE[props.activity]),
        animationName: props.activity === "Working" ? "pulse" : undefined,
        animationDuration: 1400,
        animationIterationCount: "infinite",
      }}
    />
  );
}

/** A thin progress bar (OSC 9;4). */
export function ProgressBar(props: { value: number; class?: string }) {
  return (
    <View class={`h-[2px] rounded-full bg-tab-hover overflow-hidden ${props.class ?? ""}`}>
      <View class="h-full bg-status-working" style={{ width: `${Math.max(0, Math.min(100, props.value))}%` }} />
    </View>
  );
}

/** The shell icon: a dark tile holding a green prompt. */
export function ShellTile(props: { size?: number }) {
  const s = () => props.size ?? 20;
  return (
    <View class="rounded-[5px] bg-tab-icon border border-tab-border items-center justify-center" style={{ width: s(), height: s() }}>
      <Icon name="terminal" size={Math.round(s() * 0.6)} tone="shell-icon" />
    </View>
  );
}

/** A small capsule label ("Light Theme", "Installed"). */
export function Badge(props: { label: string; tone?: "neutral" | "success" | "accent" }) {
  const cls = () =>
    props.tone === "success" ? "bg-chart-2/20 text-success" : props.tone === "accent" ? "bg-toolbar-pressed text-link" : "bg-button text-fg-muted";
  return (
    <View class={`h-[22px] px-2.5 rounded-full items-center justify-center ${cls().split(" ")[0]}`}>
      <Text class={`text-[11px] ${cls().split(" ").slice(1).join(" ")}`}>{props.label}</Text>
    </View>
  );
}
