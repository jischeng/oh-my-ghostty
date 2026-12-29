// Onboarding's pieces: the hero squircle above each step's title, the
// step card (12 pt corners, 18 pt padding), Rex's large capsule buttons
// (Continue →, Start Using Rex) and the round Back button, the small
// caption over a group of tiles, and a keystroke drawn as separate
// keycaps (Finish's "A few keys worth knowing").

import { Text, View, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { shortcutLabel } from "./panel";
import { color, colorTransition } from "./tokens";
import { tooltip } from "./tooltip";

export type HeroTone = "brand" | "appearance" | "keyboard";

const HERO: Record<HeroTone, () => string> = {
  brand: () => `linear-gradient(135deg, ${color("chart-4")}, ${color("chart-5")} 55%, ${color("chart-1")})`,
  appearance: () => `linear-gradient(135deg, ${color("chart-5")}, ${color("chart-1")})`,
  keyboard: () => `linear-gradient(135deg, ${color("chart-1")}, ${color("chart-2")})`,
};

/** A step's hero: a gradient squircle with a white glyph, and an optional
 * green check badge at its bottom right (Finish). */
export function HeroIcon(props: { icon: IconName; tone: HeroTone; size?: number; badge?: boolean }) {
  const s = () => props.size ?? 60;
  return (
    <View style={{ width: s(), height: s() }} accessibilityElementsHidden>
      <View
        class="items-center justify-center bg-tab-icon"
        style={{ width: s(), height: s(), borderRadius: Math.round(s() * 0.235), borderCurve: "continuous", backgroundImage: HERO[props.tone]() }}
      >
        <Icon name={props.icon} size={Math.round(s() * 0.5)} tone="selection-row-foreground" />
      </View>
      {props.badge ? (
        <View
          class="absolute items-center justify-center rounded-full bg-success border-2 border-pane"
          style={{ width: 30, height: 30, right: -6, bottom: -6 }}
        >
          <Icon name="check" size={16} tone="selection-row-foreground" />
        </View>
      ) : null}
    </View>
  );
}

/** A step's card: 12 pt corners, 18 pt padding, no border. */
export function StepCard(props: { children?: JSX.Element; width?: number; class?: string }) {
  return (
    <View class={`rounded-[12px] bg-card p-[18px] ${props.class ?? ""}`} style={{ width: props.width, maxWidth: "100%" }}>
      {props.children}
    </View>
  );
}

/** The 11 pt caption over a group of tiles ("Color scheme"). */
export function TileCaption(props: { text: string }) {
  return <Text class="text-[11px] font-medium text-fg-muted">{props.text}</Text>;
}

/** A 1 pt rule between a card's sections; vertical between groups. */
export function CardRule(props: { vertical?: boolean }) {
  return props.vertical ? <View class="w-px self-stretch bg-separator" /> : <View class="h-px bg-separator" />;
}

/** Rex's onboarding capsule: `md` is Continue (30 tall, 15 pt), `lg` the
 * hero action (35 tall, 17 pt). Neutral, the foreground on the ground: the
 * one strong shape on the page without competing with the hero's colour. */
export function StepButton(props: { label: string; onPress: () => void; size?: "md" | "lg"; arrow?: boolean; testID?: string }) {
  const lg = () => props.size === "lg";
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`flex-row items-center justify-center gap-1.5 rounded-full bg-foreground hover:opacity-90 active:opacity-80 focus-visible:outline-2 focus-visible:outline-ring ${
        lg() ? "h-[35px] px-4" : "h-[30px] px-3.5"
      }`}
      style={colorTransition()}
    >
      <Text class={`${lg() ? "text-[17px]" : "text-[15px]"} font-semibold text-background`}>{props.label}</Text>
      {props.arrow ? <Icon name="arrowRight" size={lg() ? 17 : 15} strokeWidth={2.25} tone="background" /> : null}
    </BaseButton>
  );
}

/** The round Back button beside Continue: a 30 pt circle, a neutral arrow. */
export function BackButton(props: { onPress: () => void; label?: string }) {
  return (
    <BaseButton
      accessibilityLabel={props.label ?? "Back"}
      tooltip={tooltip(props.label ?? "Back")}
      onPress={props.onPress}
      class="w-[30px] h-[30px] rounded-full items-center justify-center bg-toolbar-pressed hover:bg-tab-hover active:bg-segment-track focus-visible:outline-2 focus-visible:outline-ring"
      style={colorTransition()}
    >
      <Icon name="arrowLeft" size={15} strokeWidth={2.25} tone="foreground" />
    </BaseButton>
  );
}

/** A keystroke's keys as this platform names them, one per keycap:
 * "⇧", "⌘", "P" on a Mac; "Ctrl", "Shift", "P" elsewhere. */
export function keyParts(keystroke: string): string[] {
  const label = shortcutLabel(keystroke) ?? keystroke;
  if (label.includes("+") && label.length > 1) {
    const parts = label.split("+");
    // "Ctrl++": the key itself is "+".
    const out = parts.filter((p, i) => p !== "" || i === parts.length - 1);
    if (out[out.length - 1] === "") out[out.length - 1] = "+";
    return out;
  }
  const out: string[] = [];
  let rest = "";
  for (const ch of Array.from(label)) {
    if (rest === "" && "⌃⌥⇧⌘".includes(ch)) out.push(ch);
    else rest += ch;
  }
  if (rest) out.push(rest);
  return out;
}

/** A keystroke as separate keycaps: 20 tall, 5 pt corners, 6 pt apart. */
export function KeyCombo(props: { keystroke: string }) {
  return (
    <View class="flex-row items-center gap-1.5" accessibilityLabel={shortcutLabel(props.keystroke) ?? props.keystroke}>
      {keyParts(props.keystroke).map((k) => (
        <View class="h-5 min-w-6 px-1.5 rounded-[5px] items-center justify-center bg-key-chip">
          <Text class="text-[11px] text-fg-secondary">{k}</Text>
        </View>
      ))}
    </View>
  );
}
